"""The split plan: the images to place, the attempts (whole or cut videos), the gap, warnings, statistics."""

from __future__ import annotations

import random
from collections import Counter
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from activelabel.core.constants import ACTIVE
from activelabel.core.errors import CodedError
from activelabel.core.storage import read_json
from activelabel.datasets.groups import Group, build_groups, group_bonds, map_groups
from activelabel.datasets.inherit import Base, cut_slots, inherit_report, load_base, pin_groups
from activelabel.datasets.leaks import find_leaks
from activelabel.datasets.named_groups import group_leaks, named_bonds
from activelabel.datasets.options import MAX_KFOLD, PARTS, DatasetOptions
from activelabel.datasets.pixel_stats import pixel_stats, pixel_warnings, slots_of
from activelabel.datasets.placement import assign, flatten_groups, missing_pairs
from activelabel.datasets.plan import Plan, part_stats, regression_strata, slot_warnings, usable_labels
from activelabel.datasets.target_stats import target_stats, target_warnings
from activelabel.datasets.video_gaps import (
    chunks,
    find_video_gaps,
    fit_gaps,
    gap_ids,
    seconds_in_video,
    segments_per_video,
    video_meta,
    video_report,
)
from activelabel.images.curation_record import curation_path, load_duplicate_of
from activelabel.images.manifest import ImageRecord, Manifest, frame_order
from activelabel.labels.in_progress import in_progress_ids
from activelabel.labels.model import Label, load_annotations_readonly, reviewed_images
from activelabel.labels.provenance import person_boxes_win, teaches
from activelabel.labels.tasks import Task
from activelabel.workspace.projects import Project
from activelabel.workspace.tasks_store import ImageTask, TaskStore

MIN_SPLIT_FRAMES = 4  # a video with fewer frames always stays whole


class SplitStopped(Exception):
    """The split was stopped on the way: nobody waits for it (a preview the screen gave up, #1951)."""


def _never() -> bool:
    """The default of ``plan_split``'s ``stop``: a split that is never stopped.

    Returns:
        False.
    """
    return False


def _go_on(stop: Callable[[], bool]) -> None:
    """Stop the split here when ``stop`` says so.

    Args:
        stop: tells whether the split is still wanted.

    Raises:
        SplitStopped: it is not.
    """
    if stop():
        raise SplitStopped


def _too_few(slots: list[tuple[dict[str, Any], list[str], float]], total: int) -> bool:
    """True when a requested part is empty or has less than half of its share.

    Args:
        slots: ``(part key, image ids, requested share)`` of every part.
        total: number of images split.

    Returns:
        Whether some part with a share above 0 is too small.
    """
    return any(share > 0 and len(ids) / total < share / 2 for _, ids, share in slots)


def _quality(attempt: _Attempt, classes_of: dict[str, set[str]], total: int) -> tuple[bool, int]:
    """How bad a way of splitting is (lower is better): a part too small, then (part, class) pairs missing.

    Args:
        attempt: the way of splitting.
        classes_of: image id -> its classes.
        total: number of images split.

    Returns:
        ``(some requested part is too small, missing (part, class) pairs)``.
    """
    return _too_few(attempt.slots, total), missing_pairs(attempt.slots, classes_of)


def _unmeasured(
    pinned: dict[str, list[Group]], free: list[Group], unchecked: set[str]
) -> tuple[dict[str, list[Group]], list[Group], list[Group]]:
    """Take out of the draw for the measured parts the groups with a label accepted in a batch, not checked.

    Such a label is a model's own guess (``accepted_batch``, #4162): it may teach when the project allows it,
    but a model is never measured against it, so its group never goes to the test part (nor, without K-fold,
    to validation: it goes to training). A group a previous version put in test, validation or a fold leaves
    that part too (#4534): with K-fold it is drawn into the folds again.

    Args:
        pinned: part name -> groups a previous version already put there.
        free: the groups left to place.
        unchecked: the images with a label accepted in a batch and not checked.

    Returns:
        The pinned groups without the unchecked ones outside training, the free groups without the unchecked
        ones, and the unchecked groups (to train, or to the folds with K-fold).
    """
    if not unchecked:
        return pinned, free, []
    held = [g for part, groups in pinned.items() if part != "train" for g in groups]
    taken = [g for g in [*free, *held] if unchecked.intersection(g.images)]
    out = {id(g) for g in taken}
    pinned = {
        part: groups if part == "train" else [g for g in groups if id(g) not in out]
        for part, groups in pinned.items()
    }
    return pinned, [g for g in free if id(g) not in out], taken


@dataclass
class _Attempt:
    """One way of splitting (videos whole, or some of them cut into segments)."""

    parts: dict[str, list[str]]
    folds: list[list[str]] | None
    slots: list[tuple[dict[str, Any], list[str], float]]
    biggest: tuple[int, str]
    groups: int
    foldable: int  # groups left for folds; without K-fold counted only up to MAX_KFOLD
    split: set[str]
    segment_of: dict[str, tuple[str, int]]
    left_out: list[str] = field(default_factory=list)
    class_groups: Counter[str] = field(default_factory=Counter)  # class -> groups that have it (#1935)


@dataclass
class _Splitter:
    """What every attempt of ``plan_split`` shares: the candidates, their groups' inputs and the targets."""

    options: DatasetOptions
    candidates: list[str]
    position: dict[str, int]
    classes_of: dict[str, set[str]]
    video_of: dict[str, str]
    duplicate_of: dict[str, str]
    frames_of: dict[str, list[str]]
    shares: dict[str, float]
    test_share: float
    bonds: list[tuple[str, str]] = field(default_factory=list)
    base: Base | None = None
    unchecked: set[str] = field(default_factory=set)  # labels accepted in a batch, never measured (#4162)
    cut: dict[str, str] = field(default_factory=dict)  # new frame -> slot, videos the base cut (#4439)
    base_gap: dict[str, set[str]] = field(default_factory=dict)  # cut video -> new frames in its old gaps

    def __post_init__(self) -> None:
        """Find the videos the previous version cut, the slot of their new frames and their old gaps."""
        if self.base is not None:
            self.cut, self.base_gap = cut_slots(self.frames_of, self.base)

    def base_segments(self, segment_of: dict[str, tuple[str, int]]) -> None:
        """Cut the videos the previous version cut into its runs of frames of one slot (#4439).

        Args:
            segment_of: image id -> ``(video, segment number)`` (updated); a new frame the locked test part
                leaves out gets no segment.
        """
        base = self.base
        if base is None:
            return
        for video in sorted(self.base_gap):
            number, last = -1, ""
            for i in self.frames_of[video]:
                slot = base.slot_of.get(i) or self.cut[i]
                if i not in base.slot_of and slot == "test" and base.lock_test:
                    continue
                if slot != last:
                    number, last = number + 1, slot
                segment_of[i] = (video, number)

    def smallest(self) -> float:
        """The smallest share a part asks for (a fold's with K-fold).

        Returns:
            The share, 0..1.
        """
        if self.options.kfold is None:
            return min(self.shares.values())
        fold = (1 - self.test_share) / self.options.kfold
        return min(fold, self.test_share) if self.test_share > 0 else fold

    def attempt(self, split_ids: set[str]) -> _Attempt:
        """Split with the videos in ``split_ids`` cut into segments (the others stay whole).

        Args:
            split_ids: ids of the videos to cut into segments.

        Returns:
            The parts, folds and numbers of this way of splitting.

        Raises:
            CodedError: K-fold has fewer groups than folds, or (grouping by task or map group) fewer
                groups than the parts asked for.
        """
        options, candidates, shares, test_share = self.options, self.candidates, self.shares, self.test_share
        position, frames_of = self.position, self.frames_of
        segment_of: dict[str, tuple[str, int]] = {}
        for video in sorted(split_ids):
            pieces = segments_per_video(
                len({c for i in frames_of[video] for c in self.classes_of[i]}), self.smallest()
            )
            for number, (a, b) in enumerate(chunks(len(frames_of[video]), pieces)):
                for i in frames_of[video][a:b]:
                    segment_of[i] = (video, number)
        self.base_segments(segment_of)
        groups = build_groups(
            candidates, self.video_of, self.duplicate_of, self.classes_of, segment_of, self.bonds
        )
        if options.group_by != "none" and options.kfold is None and len(groups) < len(shares):
            raise CodedError(
                "split_too_few_groups",
                f"There are only {len(groups)} groups of images for {len(shares)} parts: group differently "
                "or ask for fewer parts.",
                groups=len(groups),
                parts=len(shares),
                count=len(groups),
            )
        rng = random.Random(options.seed)
        folds: list[list[str]] | None = None
        foldable = len(groups)
        slots: list[tuple[dict[str, Any], list[str], float]]
        pinned: dict[str, list[Group]] = {}
        free: list[Group] = groups
        left_out: list[str] = []
        closed: tuple[str, ...] = ()
        if self.base is not None:
            pinned, free, left_out = pin_groups(groups, self.base, self.classes_of, self.cut)
            closed = ("test",) if self.base.lock_test else ()
        pinned, free, trained = _unmeasured(pinned, free, self.unchecked)
        if options.kfold is None:
            if trained:
                pinned = {**pinned, "train": [*pinned.get("train", []), *trained]}
            placed = assign(free, shares, rng, rest="train", pinned=pinned, closed=closed)
            if test_share > 0:  # the groups K-fold would have left for its folds (only up to the most folds)
                foldable = len(
                    assign(
                        groups,
                        {"pool": 1 - test_share, "test": test_share},
                        random.Random(options.seed),
                        rest="pool",
                        enough=("pool", MAX_KFOLD),
                    )["pool"]
                )
            parts = {p: flatten_groups(placed.get(p, []), position) for p in PARTS}
            slots = [({"part": p}, parts[p], options.split[p] / 100) for p in PARTS]
        else:
            pool = free + trained
            test_groups: list[Group] = list(pinned.get("test", []))
            held = [g for k, gs in pinned.items() if k.startswith("fold") for g in gs]
            if test_share > 0 or test_groups:
                into = {"pool": held + trained, "test": test_groups}
                placed = assign(free, {"pool": 1 - test_share, "test": test_share}, rng, "pool", into, closed)
                pool, test_groups = placed["pool"], placed["test"]
            pool = [g for g in pool if all(g is not h for h in held)]
            foldable = len(pool) + len(held)  # the groups a previous version already put in the folds count
            if foldable < options.kfold:
                raise CodedError(
                    "kfold_too_few_groups",
                    f"There are only {foldable} groups of images for {options.kfold} folds.",
                    groups=foldable,
                    folds=options.kfold,
                    count=foldable,
                )
            k_share = (1 - test_share) / options.kfold
            into = {str(n): pinned.get(f"fold{n}", []) for n in range(options.kfold)}
            by_fold = assign(
                pool, {str(n): 1 / options.kfold for n in range(options.kfold)}, rng, pinned=into
            )
            folds = [flatten_groups(by_fold[str(n)], position) for n in range(options.kfold)]
            parts = {"test": flatten_groups(test_groups, position)}
            slots = [({"part": "test"}, parts["test"], test_share)]
            slots += [({"part": "fold", "fold": n}, folds[n], k_share) for n in range(options.kfold)]
        largest = max(groups, key=lambda g: len(g.images))
        cause = "video" if any(self.video_of.get(i) for i in largest.images) else "duplicates"
        if options.group_by != "none":
            cause = options.group_by
        return _Attempt(
            parts,
            folds,
            slots,
            (len(largest.images), cause),
            len(groups),
            foldable,
            set(split_ids) | set(self.base_gap),
            segment_of,
            left_out,
            Counter(c for g in groups for c in g.classes),
        )


def plan_split(
    project_dir: Path, project: Project, options: DatasetOptions, stop: Callable[[], bool] = _never
) -> Plan:
    """Compute a split (nothing is saved).

    Args:
        project_dir: folder of the project.
        project: the project (its type and classes).
        options: the validated options of the version.
        stop: asked between the steps; True stops the split (``SplitStopped``).

    Returns:
        The plan: parts, folds, labels, statistics and warnings.

    Raises:
        CodedError: no image to split (``all_images_excluded`` when the project has images but all of them
            are excluded, ``nothing_to_split`` otherwise), fewer image groups than K-fold (or, grouping, the
            parts) need, or the groups of the similarity map asked for without a map.
        ValueError: the split attempt failed and no other way of splitting is left to try (a
            ``CodedError`` such as ``split_too_few_groups`` or ``kfold_too_few_groups`` is one too).
        SplitStopped: ``stop`` said so.
    """
    tasks = TaskStore(project_dir).load()
    wanted = set(options.tasks) if options.tasks else {t.id for t in tasks}
    manifest = Manifest(project_dir).load()
    chosen, labels, problems, candidates = _candidates(project_dir, project, options, tasks, wanted, manifest)
    _go_on(stop)
    total = len(candidates)
    position = {i: n for n, i in enumerate(candidates)}
    classes_of = {i: {lb.label for lb in labels.get(i, [])} for i in candidates}
    strata = classes_of  # what the split balances: the classes, or bins of values (regression)
    value_warnings: list[dict[str, Any]] = []
    if project.task is Task.REGRESSION:
        strata, value_warnings = regression_strata(
            {i: labels.get(i, []) for i in candidates}, project.classes
        )
    video_of = {i: manifest[i].video for i in manifest}
    base = load_base(project_dir, options)
    duplicate_of = load_duplicate_of(project_dir)
    on_map = map_groups(project_dir)
    uses_map = options.group_by == "cluster" or options.balance_map
    balance = _balance(options, uses_map, strata, on_map)
    bonds = group_bonds(options.group_by, [t for t in tasks if t.id in wanted], candidates, video_of, on_map)
    named, named_warnings = named_bonds(
        options.group_by, manifest, candidates, options.folder_level, options.group_csv
    )
    bonds += named
    names, fps = video_meta(project_dir, tasks)
    frames_of = _frames_by_video(candidates, manifest)
    test_share = options.split["test"] / 100
    shares = {p: options.split[p] / 100 for p in PARTS if options.split[p] > 0}
    splitter = _Splitter(
        options,
        candidates,
        position,
        balance,
        video_of,
        duplicate_of,
        frames_of,
        shares,
        test_share,
        bonds,
        base,
        {i for i in candidates if not teaches(labels.get(i, []), False)},
    )
    grouped = options.group_by != "none" or base is not None  # whole videos: a group, or a version's parts
    final = _best_attempt(splitter, options, grouped, strata, frames_of, _targets(options, shares, total))
    split = final.split
    _go_on(stop)

    gap, gaps = _gap(final, frames_of, manifest, fps, duplicate_of, options.gap_seconds, splitter.base_gap)
    dropped = set().union(*gap.values())
    parts = {p: [i for i in ids if i not in dropped] for p, ids in final.parts.items()}
    folds = None if final.folds is None else [[i for i in f if i not in dropped] for f in final.folds]
    slots = [(key, [i for i in ids if i not in dropped], share) for key, ids, share in final.slots]

    found = sorted({c for s in classes_of.values() for c in s})
    ordered = [c for c in project.classes if c in found] + [c for c in found if c not in project.classes]
    warnings: list[dict[str, Any]] = list(problems["warnings"]) + value_warnings + named_warnings
    warnings += _part_warnings(final, slots, total - len(dropped), ordered, labels, classes_of)

    where = {i: key for key, ids, _ in final.slots for i in ids}  # every image's part (before the gap)
    videos, video_warnings = video_report(
        frames_of, manifest, names, split, final.segment_of, where, gap, gaps
    )
    warnings += video_warnings
    analysed = _curation_warnings(project_dir, candidates, on_map, uses_map, warnings)
    _go_on(stop)
    leaks = _leaks(project_dir, manifest, parts, folds, bonds, warnings)
    unused = [c for c in project.classes if c not in found]
    if unused:  # a class of the project that no image of the split has: the model cannot learn it (#636)
        warnings.append({"code": "classes_unused", "classes": unused})
    stats = _stats(project, parts, folds, labels, manifest, warnings)
    if any(v["split"] for v in videos):
        stats["gap"] = len(dropped)
    used = {i for ids in parts.values() for i in ids} | {i for f in folds or [] for i in f}
    inherit = _inherited(base, parts, folds, final, manifest, set(chosen), warnings)
    plan = Plan(
        options=options,
        type=project.task.value,
        classes=list(project.classes) + [c for c in found if c not in project.classes],
        parts=parts,
        folds=folds,
        labels={i: [lb.as_dict() for lb in labels[i]] for i in candidates if i in used and labels.get(i)},
        stats=stats,
        warnings=warnings,
        duplicates_analysed=analysed,
        videos=videos,
        groups=final.groups,
        foldable=final.foldable,
        leaks=leaks,
        map_groups=len(set(on_map.values())),
        keypoints=project.keypoint_schema() if project.task is Task.KEYPOINTS else None,
        attributes=[dict(a) for a in project.attributes],
        inherit=inherit,
        excluded=sorted(i for i, record in manifest.items() if record.status != ACTIVE),  # as planned (#4534)
    )
    if base is not None and base.fingerprint == plan.fingerprint():  # nothing new: the same version again
        plan.warnings.append({"code": "inherit_identical", "version": base.version})
    return plan


def _inherited(
    base: Base | None,
    parts: dict[str, list[str]],
    folds: list[list[str]] | None,
    final: _Attempt,
    manifest: dict[str, ImageRecord],
    chosen: set[str],
    warnings: list[dict[str, Any]],
) -> dict[str, Any] | None:
    """What came from the previous version, and what left it (#975).

    Args:
        base: the version the new one starts from, or None.
        parts: the parts of the new version.
        folds: its folds (None without K-fold).
        final: the attempt kept.
        manifest: the images of the project by id.
        chosen: the images chosen for the split.
        warnings: the warnings of the plan; the inheritance warnings are added to it.

    Returns:
        The inheritance report, or None without a previous version.
    """
    if base is None:
        return None
    slots_now = {**parts, **{f"fold{n}": f for n, f in enumerate(folds or [])}}
    inherit, inherited = inherit_report(base, slots_now, final.left_out, manifest, chosen)
    warnings += inherited
    return inherit


def _candidates(
    project_dir: Path,
    project: Project,
    options: DatasetOptions,
    tasks: list[ImageTask],
    wanted: set[int],
    manifest: dict[str, ImageRecord],
) -> tuple[list[str], dict[str, list[Label]], dict[str, Any], list[str]]:
    """The images a split places: the active images of the chosen tasks with usable labels (or background).

    Args:
        project_dir: folder of the project.
        project: the project (its type and keypoint count).
        options: the options of the version (``background``: keep the images marked as having no objects).
        tasks: the tasks of the project.
        wanted: ids of the chosen tasks.
        manifest: the images of the project, by id.

    Returns:
        The chosen image ids, the usable labels per image, the label problems (``unusable``, ``warnings``,
        with ``unlabelled_left_out`` for the images of the chosen tasks without annotation that stay out,
        ``background_left_out`` for those marked as having no objects while the background is off and
        ``unreviewed_left_out`` for those with a pre-annotation still to review, ``batch_left_out`` for those
        with a label accepted in a batch and not checked while the project keeps those out (#4072, #4174),
        and ``in_progress_left_out``
        for those in progress in the annotator, #3671)
        and the ids to place.

    Raises:
        CodedError: nothing to place (``no_usable_labels``, ``all_images_excluded`` or ``nothing_to_split``).
    """
    annotations = load_annotations_readonly(project_dir)  # only read: no copy of every label (#1951)
    every = annotations.images if annotations else {}
    # a pending suggestion is not ground truth yet (#1806); a person's box beats a filled one (#4495)
    people = reviewed = {i: person_boxes_win(v) for i, v in reviewed_images(every).items()}
    if not project.batch_teaches:  # accepted in a batch and not checked: left out like a pending one (#4072)
        people = {i: v for i, v in people.items() if teaches(v, False)}
    chosen: list[str] = list(
        dict.fromkeys(
            i
            for task in tasks
            if task.id in wanted
            for i in task.images
            if i in manifest and manifest[i].status == ACTIVE
        )
    )
    drawing = in_progress_ids(project_dir, every, chosen)  # not complete yet: never trained on (#3671)
    people = {i: v for i, v in people.items() if i not in drawing} if drawing else people
    labels, problems = usable_labels(
        project.task, {i: people[i] for i in chosen if people.get(i)}, project.keypoint_count()
    )
    # never background: objects not reviewed
    waiting = {i for i in chosen if i in every and i not in people and i not in drawing}
    # marked as having no objects: the background images
    empty = {i for i in chosen if i in people and not people[i]}
    candidates = [i for i in chosen if labels.get(i) or (options.background and i in empty)]
    if project.task in (Task.CLASSIFICATION, Task.REGRESSION):  # labeled images only: no background images
        candidates = [i for i in candidates if labels.get(i)]
    placed = set(candidates)
    background_out = len(empty - placed) if project.task not in (Task.CLASSIFICATION, Task.REGRESSION) else 0
    bare = (
        sum(1 for i in chosen if not people.get(i) and i not in placed and i not in waiting | drawing)
        - background_out
    )
    if bare and candidates:  # images of the chosen tasks nobody annotated: said, not silently dropped (#1771)
        problems["warnings"].append({"code": "unlabelled_left_out", "images": bare})
    if background_out and candidates:  # out only because the background switch is off
        problems["warnings"].append({"code": "background_left_out", "images": background_out})
    unchecked = {
        i for i in waiting if i in reviewed
    }  # accepted in a batch, not checked yet: said apart (#4174)
    if waiting - unchecked and candidates:
        problems["warnings"].append({"code": "unreviewed_left_out", "images": len(waiting - unchecked)})
    if unchecked and candidates:
        problems["warnings"].append({"code": "batch_left_out", "images": len(unchecked)})
    if drawing and candidates:
        problems["warnings"].append({"code": "in_progress_left_out", "images": len(drawing)})
    if candidates:
        return chosen, labels, problems, candidates
    if problems["unusable"]:
        raise CodedError(
            "no_usable_labels",
            f"None of the labels has the shape a {project.task.value} project needs.",
            task=project.task.value,
        )
    excluded = sum(1 for record in manifest.values() if record.status != ACTIVE)
    if excluded and excluded == len(manifest):
        raise CodedError(
            "all_images_excluded",
            "Every image of the project is excluded: restore some first (Excluded tab of Curation).",
            count=excluded,
        )
    raise CodedError("nothing_to_split", "There are no images to split: choose tasks with annotated images.")


def _frames_by_video(candidates: list[str], manifest: dict[str, ImageRecord]) -> dict[str, list[str]]:
    """The frames of each video among the images to place, in time order.

    Args:
        candidates: the images to place.
        manifest: the images of the project, by id.

    Returns:
        ``{video: frame ids}``, in the order of :func:`activelabel.images.manifest.frame_order`.
    """
    frames_of: dict[str, list[str]] = {}
    for i in candidates:
        if manifest[i].video:
            frames_of.setdefault(manifest[i].video, []).append(i)
    for ids in frames_of.values():  # frame order = time order
        ids.sort(key=lambda i: frame_order(manifest[i].frame, manifest[i].time, i))
    return frames_of


def _targets(options: DatasetOptions, shares: dict[str, float], total: int) -> list[float]:
    """The image counts of the parts other than train (K-fold: the test part and one fold).

    Args:
        options: the options of the version.
        shares: the share of each part asked for (0 to 1).
        total: the number of images to place.

    Returns:
        The counts; a video longer than the smallest of them may be cut.
    """
    if options.kfold is None:
        return [total * s for p, s in shares.items() if p != "train"]
    test_share = options.split["test"] / 100
    return ([total * test_share] if test_share > 0 else []) + [total * (1 - test_share) / options.kfold]


def _best_attempt(
    splitter: _Splitter,
    options: DatasetOptions,
    grouped: bool,
    strata: dict[str, set[str]],
    frames_of: dict[str, list[str]],
    targets: list[float],
) -> _Attempt:
    """The split with whole videos, or with some videos cut when that places the classes better.

    With ``videos`` set to ``auto`` and no grouping, a video bigger than a part, or with a class a part lacks,
    may be cut into segments; the attempt with cut videos is kept when its quality is better.

    Args:
        splitter: the splitter of the images to place.
        options: the options of the version.
        grouped: the images are grouped (a group rule, or the parts of a base version): videos stay whole.
        strata: what the split balances, per image.
        frames_of: the frames of each video, in time order.
        targets: the image counts of the parts other than train (:func:`_targets`).

    Returns:
        The attempt kept.

    Raises:
        ValueError: the attempt with whole videos failed and cutting videos did not help (the error of
            :meth:`_Splitter.attempt`, a ``CodedError`` when the groups or folds are too few).
    """
    total = len(splitter.candidates)
    big: set[str] = set()
    if options.videos == "auto" and targets and not grouped:
        big = {v for v, ids in frames_of.items() if len(ids) >= MIN_SPLIT_FRAMES and len(ids) > min(targets)}
    final: _Attempt | None
    try:
        final = splitter.attempt(set())
    except ValueError:
        if not big:
            raise
        final = None
    if (
        options.videos == "auto" and not grouped and final is not None
    ):  # videos with a class a part lacks: cut
        every = {c for s in strata.values() for c in s}
        lacking = {
            c
            for _, ids, share in final.slots
            if share > 0
            for c in every - {c for i in ids for c in strata.get(i, ())}
        }
        big |= {
            v
            for v, ids in frames_of.items()
            if len(ids) >= MIN_SPLIT_FRAMES and any(strata[i] & lacking for i in ids)
        }
    if big and (final is None or _quality(final, strata, total) > (False, 0)):
        try:
            trial = splitter.attempt(big)
        except ValueError:
            if final is None:
                raise
        else:
            if final is None or _quality(trial, strata, total) < _quality(final, strata, total):
                final = trial
    if final is None:  # unreachable: the first attempt either returns or raises
        raise CodedError("split_no_attempt", "No split attempt was made.")
    return final


def _guards(final: _Attempt) -> list[tuple[set[str], set[str]]]:
    """The pairs (protected images, images that lose their frames next to them) of the gap of cut videos.

    Args:
        final: the attempt kept.

    Returns:
        Without folds: val and test protected from train, and test from val; with folds: test from the folds.
    """
    if final.folds is None:
        return [
            (set(final.parts["val"]) | set(final.parts["test"]), set(final.parts["train"])),
            (set(final.parts["test"]), set(final.parts["val"])),
        ]
    return [(set(final.parts["test"]), {i for f in final.folds for i in f})]


def _leaks(
    project_dir: Path,
    manifest: dict[str, ImageRecord],
    parts: dict[str, list[str]],
    folds: list[list[str]] | None,
    bonds: list[Any],
    warnings: list[dict[str, Any]],
) -> dict[str, Any]:
    """Near-identical images and groups on both sides of the split.

    Args:
        project_dir: folder of the project.
        manifest: the images of the project, by id.
        parts: the images of each part.
        folds: the images of each fold (None without K-fold).
        bonds: the groups that must stay together.
        warnings: the warnings of the plan, completed here.

    Returns:
        The leaks (:func:`~activelabel.datasets.leaks.find_leaks`) with ``groups``.
    """
    part_of = {i: p for p, ids in parts.items() for i in ids}
    part_of.update({i: f"fold{n}" for n, f in enumerate(folds or []) for i in f})
    order = list(PARTS) if folds is None else ["test", *[f"fold{n}" for n in range(len(folds))]]
    leaks = find_leaks(project_dir, manifest, part_of, order)
    if leaks["pairs"]:  # near-identical images on both sides: the scores are optimistic
        warnings.append({"code": "split_leaks", "pairs": leaks["pairs"], "images": leaks["images"]})
    leaks["groups"] = group_leaks(bonds, part_of)
    if leaks["groups"]["count"]:  # one group on both sides: the parts are not independent
        warnings.append({"code": "split_group_leaks", "groups": leaks["groups"]["count"]})
    return leaks


def _stats(
    project: Project,
    parts: dict[str, list[str]],
    folds: list[list[str]] | None,
    labels: dict[str, list[Label]],
    manifest: dict[str, ImageRecord],
    warnings: list[dict[str, Any]],
) -> dict[str, Any]:
    """The statistics of each part or fold, with the targets of regression or the pixels of segmentation.

    Args:
        project: the project.
        parts: the images of each part.
        folds: the images of each fold (None without K-fold).
        labels: the usable labels per image.
        manifest: the images of the project, by id (the masks of segmentation).
        warnings: the warnings of the plan, completed with those of the targets or the pixels.

    Returns:
        ``{part: stats}``, or ``{"test": stats, "folds": [stats]}``, plus ``targets`` (regression)
        or ``pixels`` (segmentation).
    """
    if folds is None:
        stats: dict[str, Any] = {p: part_stats(parts[p], labels) for p in PARTS}
    else:
        stats = {"test": part_stats(parts["test"], labels), "folds": [part_stats(f, labels) for f in folds]}
    if project.task is Task.REGRESSION:  # the values of the targets, part by part (#961)
        stats["targets"] = target_stats(slots_of(parts, folds), labels, project.classes)
        warnings += target_warnings(stats["targets"])
    if project.task is Task.SEGMENTATION:  # the pixels of each class, part by part (#978)
        stats["pixels"] = pixel_stats(slots_of(parts, folds), labels, manifest, project.classes)
        warnings += pixel_warnings(stats["pixels"])
    return stats


def _gap(
    final: _Attempt,
    frames_of: dict[str, list[str]],
    manifest: dict[str, ImageRecord],
    fps: dict[str, float],
    duplicate_of: dict[str, str],
    gap_seconds: float,
    base_gap: dict[str, set[str]],
) -> tuple[dict[str, set[str]], dict[str, Any]]:
    """The frames of cut videos left out next to a segment of a more protected part.

    Train (or the folds) loses its frames near val and test, and val near test; a short video's gap shrinks
    so it leaves out only a small share of the video (see :func:`fit_gaps`). A video whose frames have no
    time loses the frames directly next to a segment of a more protected part (one frame, in frame order).

    Args:
        final: the attempt kept.
        frames_of: the frames of each video, in time order.
        manifest: the images of the project, by id.
        fps: frames per second of each video.
        duplicate_of: the near-duplicate each image repeats.
        gap_seconds: the gap asked for, in seconds.
        base_gap: video -> the frames in the gaps of the previous version, left out again (#4439).

    Returns:
        ``{video: frame ids left out}`` and the gaps of each cut video.
    """
    cut_frames = {v: frames_of[v] for v in final.split}
    times = {i: seconds_in_video(manifest[i], fps) for ids in cut_frames.values() for i in ids}
    guards = _guards(final)
    gaps = fit_gaps(cut_frames, times, guards, find_video_gaps(cut_frames, times, duplicate_of, gap_seconds))
    by_order = {  # no time for some frame: the gap is one frame in frame order
        v for v, ids in cut_frames.items() if gap_seconds > 0 and any(times[i] is None for i in ids)
    }
    gap: dict[str, set[str]] = {}
    for kept, losing in guards:
        for video, near in gap_ids(cut_frames, times, kept, losing, gaps, by_order).items():
            gap.setdefault(video, set()).update(near)
    for video, ids in base_gap.items():
        if ids:
            gap.setdefault(video, set()).update(ids)
    return gap, gaps


def _part_warnings(
    final: _Attempt,
    slots: list[tuple[dict[str, Any], list[str], float]],
    placed: int,
    ordered: list[str],
    labels: dict[str, list[Label]],
    classes_of: dict[str, set[str]],
) -> list[dict[str, Any]]:
    """The warnings of each part or fold: too small, or without some classes.

    Args:
        final: the attempt kept.
        slots: ``(part or fold, image ids, share)`` after the gap.
        placed: the images placed, gap left aside.
        ordered: the classes found, in the order of the project.
        labels: the usable labels per image.
        classes_of: the classes of each image.

    Returns:
        The warnings.
    """
    on_images = Counter(c for classes in classes_of.values() for c in classes)
    parts_wanted = sum(share > 0 for _, _, share in slots)
    warnings: list[dict[str, Any]] = []
    for key, ids, share in slots:
        warnings += slot_warnings(
            key,
            ids,
            share,
            placed - len(final.left_out),
            final.biggest,
            ordered,
            labels,
            on_images,
            parts_wanted,
            final.class_groups,
        )
    return warnings


def _balance(
    options: DatasetOptions, uses_map: bool, strata: dict[str, set[str]], on_map: dict[str, int]
) -> dict[str, set[str]]:
    """What the split balances: the strata, plus the group of the similarity map when asked (#609).

    Args:
        options: the options of the version (``balance_map``).
        uses_map: the options need the groups of the similarity map.
        strata: the classes, or bins of values, of each image.
        on_map: the group of each image on the similarity map.

    Returns:
        The labels to balance, per image.

    Raises:
        CodedError: ``split_no_map`` when the map is needed and there is none.
    """
    if uses_map and not on_map:
        raise CodedError(
            "split_no_map", "The groups of the similarity map are needed: compute the map in Curation first."
        )
    if not options.balance_map:
        return strata
    # every group of the map spread over the parts like a class
    return {i: s | ({f"map #{on_map[i]}"} if i in on_map else set()) for i, s in strata.items()}


def _curation_warnings(
    project_dir: Path,
    candidates: list[str],
    on_map: dict[str, int],
    uses_map: bool,
    warnings: list[dict[str, Any]],
) -> bool:
    """Warn when the near-duplicates were never analyzed, or images are missing from the map the split uses.

    Args:
        project_dir: folder of the project.
        candidates: the images placed.
        on_map: the group of each image on the similarity map.
        uses_map: the split follows the groups of the map.
        warnings: the warnings of the plan, completed here.

    Returns:
        Whether the near-duplicates were analyzed.
    """
    analysed = read_json(curation_path(project_dir), {}).get("duplicate_of") is not None
    if not analysed:
        warnings.append({"code": "no_curation"})
    off_map = sum(1 for i in candidates if i not in on_map)
    if uses_map and off_map:  # images added after the map, or of no group: they follow no map group
        warnings.append({"code": "map_incomplete", "images": off_map})
    return analysed
