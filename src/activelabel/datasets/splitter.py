"""The split itself: the seeded, deterministic iterative stratification of groups into parts."""

from __future__ import annotations

import random
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from activelabel.core.errors import CodedError
from activelabel.core.storage import read_json
from activelabel.curation.checks.issues import curation_path, load_duplicate_of
from activelabel.curation.checks.leaks import find_leaks
from activelabel.datasets.groups import Group, build_groups, group_bonds, map_groups
from activelabel.datasets.inherit import Base, inherit_report, load_base, pin_groups
from activelabel.datasets.named_groups import group_leaks, named_bonds
from activelabel.datasets.options import PARTS, DatasetOptions
from activelabel.datasets.pixel_stats import pixel_stats, pixel_warnings, slots_of
from activelabel.datasets.plan import Plan, _part_stats, _slot_warnings, regression_strata, usable_labels
from activelabel.datasets.target_stats import target_stats, target_warnings
from activelabel.datasets.video_gaps import (
    _chunks,
    _gap_ids,
    _pieces,
    _seconds,
    _video_gaps,
    _video_meta,
    video_report,
)
from activelabel.images.manifest import ACTIVE, Manifest
from activelabel.labels.model import is_preannotation, load_annotations
from activelabel.labels.tasks import Task
from activelabel.workspace.projects import Project
from activelabel.workspace.tasks_store import TaskStore

MIN_SPLIT_FRAMES = 4  # a video with fewer frames always stays whole


class _Placement:
    """The state of one ``assign`` call: what every part has got so far, and how to choose the next part."""

    def __init__(
        self, groups: list[Group], fractions: dict[str, float], rng: random.Random, rest: str | None
    ) -> None:
        """Compute the class totals and the image targets of every part.

        Args:
            groups: every group that will be placed.
            fractions: part name -> share of the images it should get (0..1).
            rng: random generator that breaks ties.
            rest: the part that keeps the segments of a video not given to the others (None = none).
        """
        self.parts = list(fractions)
        self.fractions = fractions
        self.rng = rng
        self.rest = rest
        self.out: dict[str, list[Group]] = {p: [] for p in self.parts}
        total_images = sum(len(g.images) for g in groups)
        self.totals: Counter[str] = Counter()
        for g in groups:
            self.totals.update(g.classes)
        self.want_images = {p: total_images * fractions[p] for p in self.parts}
        self.got_images = dict.fromkeys(self.parts, 0)
        self.got: dict[str, Counter[str]] = {p: Counter() for p in self.parts}

    def score(self, p: str, names: list[str]) -> tuple[int, float, float, float]:
        """How much part ``p`` needs a group: presence of its rarest class, then the deficits.

        A part that has none of the group's rarest class comes first, so a rare class reaches every part
        when it has as many groups as there are parts (its share may then differ from the requested one).

        Args:
            p: the part to score.
            names: the classes of the group, rarest first.

        Returns:
            1 when the part lacks the rarest class (else 0), then three deficits (rounded, higher = further
            below target): the rarest class, the sum of the other classes, and the images.
        """
        deficits = [self.totals[c] * self.fractions[p] - self.got[p][c] for c in names]
        return (
            int(bool(names) and self.got[p][names[0]] == 0),
            round(deficits[0], 6) if deficits else 0.0,
            round(sum(deficits[1:]), 6),
            round(self.want_images[p] - self.got_images[p], 6),
        )

    def pick(self, g: Group, candidates: list[str]) -> str:
        """The candidate part furthest below its targets for ``g`` (ties broken with the random generator).

        Args:
            g: the group to place.
            candidates: the parts it may go to.

        Returns:
            The chosen part.
        """
        names = sorted(g.classes, key=lambda c: (self.totals[c], c))
        best = max(self.score(p, names) for p in candidates)
        return self.rng.choice([p for p in candidates if self.score(p, names) == best])

    def put(self, g: Group, p: str) -> None:
        """Give group ``g`` to part ``p``.

        Args:
            g: the group to place.
            p: the part that gets it.
        """
        self.out[p].append(g)
        self.got_images[p] += len(g.images)
        self.got[p].update(g.classes)

    def place_video(self, segs: list[Group]) -> None:
        """Share the segments of one video (in time order) among the parts.

        With a ``rest`` part, every other part gets its share of the segments (at most what it still
        needs, at least one when it has nothing yet), placed by :meth:`place_spread`; without one
        (K-fold), every segment goes to a part in time order, neighbours to different parts.

        Args:
            segs: the segments of the video, sorted by ``index``.
        """
        rest, parts, want_images, got_images = self.rest, self.parts, self.want_images, self.got_images
        m = len(segs)
        movable = [p for p in parts if p != rest]
        if not movable:
            for g in segs:
                self.put(g, parts[0])
            return
        need = {p: max(0.0, want_images[p] - got_images[p]) for p in movable}
        if rest is None:  # every segment goes to some part
            weights = need if sum(need.values()) > 0 else dict.fromkeys(movable, 1.0)
            raw = {p: m * weights[p] / sum(weights.values()) for p in movable}
            quota = {p: int(raw[p]) for p in movable}
            by_remainder = sorted(movable, key=lambda p: (quota[p] - raw[p], movable.index(p)))
            for p in by_remainder[: m - sum(quota.values())]:
                quota[p] += 1
            chosen = list(range(m))
        else:
            length = sum(len(g.images) for g in segs) / m
            # what the part still needs, but no more than its share of this video: every cut video
            # gives train its share too (a class living in one video reaches every part)
            quota = {
                p: min(int(need[p] / length + 0.5), max(1, round(self.fractions[p] * m))) for p in movable
            }
            for p in movable:  # a requested part is never left empty when it can have a segment
                if quota[p] == 0 and need[p] > 0 and got_images[p] == 0:
                    quota[p] = 1
            while sum(quota.values()) > m - 1:  # the rest keeps at least one segment
                quota[max(movable, key=lambda p: (quota[p], movable.index(p)))] -= 1
            self.place_spread(segs, quota, rest)
            return
        remaining = dict(quota)
        last: tuple[int, str] | None = None
        taken: set[int] = set()
        for pos in chosen:
            candidates = [p for p in movable if remaining[p] > 0]
            if not candidates:
                break
            if last and segs[pos].index - last[0] == 1 and len(candidates) > 1:
                candidates = [p for p in candidates if p != last[1]] or candidates
            p = self.pick(segs[pos], candidates)
            remaining[p] -= 1
            self.put(segs[pos], p)
            taken.add(pos)
            last = (segs[pos].index, p)
        for pos, g in enumerate(segs):
            if pos not in taken:
                self.put(g, movable[0])

    def lacking(self, g: Group, candidates: list[str]) -> int:
        """How many classes of ``g`` some candidate part does not have yet.

        Args:
            g: a segment.
            candidates: the parts that still take segments of the video.

        Returns:
            The number of the group's classes missing from at least one candidate part.
        """
        return sum(1 for c in g.classes if any(self.got[p][c] == 0 for p in candidates))

    def last_for(self, segs: list[Group], pos: int, taken: dict[int, str], rest: str) -> int:
        """How many classes ``rest`` would never get from this video if segment ``pos`` were taken.

        Args:
            segs: the segments of the video.
            pos: the segment considered.
            taken: positions already given to other parts.
            rest: the part that keeps the segments not taken (train).

        Returns:
            The classes of the segment that ``rest`` lacks and no other free segment of the video holds.
        """
        others = [g for q, g in enumerate(segs) if q != pos and q not in taken]
        return sum(
            1 for c in segs[pos].classes if self.got[rest][c] == 0 and not any(c in g.classes for g in others)
        )

    def place_spread(self, segs: list[Group], quota: dict[str, int], rest: str) -> None:
        """Give ``quota[p]`` segments of a cut video to each part ``p``, spread in time; the rest to ``rest``.

        Slot ``k`` of the ``n`` wanted aims at position ``(k + 0.5) * m / n`` (beginning, middle and end,
        never one contiguous end). A segment that holds the last frames of a class ``rest`` lacks is
        avoided (training keeps every class); then a segment holding a class that a part still lacks is
        preferred over the aimed position (classes that live only in one stretch of the video still
        reach every part); then a segment not next to one already taken; then the closest to the aim.
        The part of each chosen segment follows the class stratification (:meth:`pick`), avoiding the
        parts of its neighbours.

        Args:
            segs: the segments of the video, sorted by ``index``.
            quota: part -> number of segments it gets (parts other than ``rest``).
            rest: the part that takes the segments nobody else needs.
        """
        m, total = len(segs), sum(quota.values())
        remaining = dict(quota)
        taken: dict[int, str] = {}
        for k in range(total):
            candidates = [p for p in quota if remaining[p] > 0]
            aim = (k + 0.5) * m / total
            free = [pos for pos in range(m) if pos not in taken]
            pos = max(
                free,
                key=lambda q: (
                    -self.last_for(segs, q, taken, rest),
                    self.lacking(segs[q], candidates),
                    q - 1 not in taken and q + 1 not in taken,
                    -abs(q + 0.5 - aim),
                    -q,
                ),
            )
            near = {taken[q] for q in (pos - 1, pos + 1) if q in taken}
            p = self.pick(segs[pos], [p for p in candidates if p not in near] or candidates)
            remaining[p] -= 1
            self.put(segs[pos], p)
            taken[pos] = p
        self.top_up(segs, taken, list(quota), rest)
        for pos, g in enumerate(segs):
            if pos not in taken:
                self.put(g, rest)

    def top_up(self, segs: list[Group], taken: dict[int, str], movable: list[str], rest: str) -> None:
        """Give a part one more segment for each class of the video it still lacks (beyond its quota).

        Only classes held by at least as many segments as there are parts, and never a segment with the
        last frames of a class ``rest`` lacks; ``rest`` keeps at least one segment. The part's share
        of the video grows a little in exchange for holding every class (as for rare classes, #347).

        Args:
            segs: the segments of the video, sorted by ``index``.
            taken: position -> part of the segments given so far (updated).
            movable: the parts other than ``rest``.
            rest: the part that keeps the segments not taken.
        """
        held = Counter(c for g in segs for c in g.classes)
        for p in movable:
            for c in sorted(held, key=lambda name: (held[name], name)):
                if held[c] < len(self.parts) or self.got[p][c]:
                    continue
                free = [
                    q
                    for q in range(len(segs))
                    if q not in taken and c in segs[q].classes and not self.last_for(segs, q, taken, rest)
                ]
                if not free or len(segs) - len(taken) <= 1:
                    continue
                pos = max(free, key=lambda q: (q - 1 not in taken and q + 1 not in taken, -q))
                self.put(segs[pos], p)
                taken[pos] = p


def assign(
    groups: list[Group],
    fractions: dict[str, float],
    rng: random.Random,
    rest: str | None = None,
    pinned: dict[str, list[Group]] | None = None,
    closed: tuple[str, ...] = (),
) -> dict[str, list[Group]]:
    """Give each group to a part: iterative stratification, rarest classes first.

    A group goes to the part furthest below its target for the group's rarest class, then below its
    targets for the group's other classes, then below its image target; remaining ties are broken
    with ``rng``. Groups without classes (background) come last and are spread by image count.

    Segments of split videos (groups with ``video``) are placed first, video by video: each part
    other than ``rest`` gets its share of the video's segments (no more than it still needs, plus one
    per class it would otherwise lack), spread over the video's timeline and never adjacent when
    avoidable, never taking the last frames of a class ``rest`` lacks (see ``_Placement.place_spread``);
    the other segments go to ``rest``. With ``rest=None`` (K-fold) every segment is shared among the parts the
    same way, neighbours going to different parts. Which part gets which chosen segment follows the
    class stratification.

    Args:
        groups: the groups to place.
        fractions: part name -> share of the images it should get (0..1).
        rng: random generator for shuffling and for breaking ties.
        rest: the part that takes the segments of a split video that the others do not need (None, as
            in K-fold, shares every segment among the parts).
        pinned: part name -> groups already in it (the images of a previous version, #975); the other groups
            fill what the parts still lack.
        closed: parts that take no other group than their pinned ones.

    Returns:
        Part name -> the groups it got, pinned ones first (every part of ``fractions`` and ``pinned`` is a
        key).
    """
    pinned = pinned or {}
    fractions = {**fractions, **{p: 0.0 for p in pinned if p not in fractions}}
    parts = [p for p in fractions if p not in closed and (fractions[p] > 0 or not pinned)]
    by_video: dict[str, list[Group]] = {}
    regular: list[Group] = []
    for g in groups:
        if g.video:
            by_video.setdefault(g.video, []).append(g)
        else:
            regular.append(g)
    for video in [v for v, segs in by_video.items() if len(segs) < 2]:
        regular += by_video.pop(video)
    placement = _Placement(groups + [g for gs in pinned.values() for g in gs], fractions, rng, rest)
    for part, held in pinned.items():
        for g in held:
            placement.put(g, part)
    for segs in sorted(by_video.values(), key=lambda s: (-sum(len(g.images) for g in s), s[0].video)):
        placement.place_video(sorted(segs, key=lambda g: g.index))

    order = list(regular)
    rng.shuffle(order)
    inf = float("inf")
    totals = placement.totals
    order.sort(key=lambda g: (min((totals[c] for c in g.classes), default=inf), -len(g.images)))
    for g in order:
        placement.put(g, placement.pick(g, parts))
    return placement.out


def _flatten(groups: list[Group], position: dict[str, int]) -> list[str]:
    """Image ids of some groups, in candidate order.

    Args:
        groups: the groups to flatten.
        position: image id -> its place in the candidate order.

    Returns:
        The ids of all the groups, sorted by ``position``.
    """
    return sorted((i for g in groups for i in g.images), key=position.__getitem__)


def _missing_pairs(
    slots: list[tuple[dict[str, Any], list[str], float]], classes_of: dict[str, set[str]]
) -> int:
    """How many (part, class) pairs are empty: a part with a share above 0 that lacks a class of the split.

    Args:
        slots: ``(part key, image ids, requested share)`` of every part.
        classes_of: image id -> its classes.

    Returns:
        The number of classes missing, summed over the parts.
    """
    every = {c for found in classes_of.values() for c in found}
    return sum(
        len(every - {c for i in ids for c in classes_of.get(i, ())}) for _, ids, share in slots if share > 0
    )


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
    return _too_few(attempt.slots, total), _missing_pairs(attempt.slots, classes_of)


@dataclass
class _Attempt:
    """One way of splitting (videos whole, or some of them cut into segments)."""

    parts: dict[str, list[str]]
    folds: list[list[str]] | None
    slots: list[tuple[dict[str, Any], list[str], float]]
    biggest: tuple[int, str]
    groups: int
    foldable: int
    split: set[str]
    segment_of: dict[str, tuple[str, int]]
    left_out: list[str] = field(default_factory=list)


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
            pieces = _pieces(len({c for i in frames_of[video] for c in self.classes_of[i]}), self.smallest())
            for number, (a, b) in enumerate(_chunks(len(frames_of[video]), pieces)):
                for i in frames_of[video][a:b]:
                    segment_of[i] = (video, number)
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
            pinned, free, left_out = pin_groups(groups, self.base, self.classes_of)
            closed = ("test",) if self.base.lock_test else ()
        if options.kfold is None:
            placed = assign(free, shares, rng, rest="train", pinned=pinned, closed=closed)
            if test_share > 0:  # the groups K-fold would have left for its folds
                foldable = len(
                    assign(
                        groups,
                        {"pool": 1 - test_share, "test": test_share},
                        random.Random(options.seed),
                        rest="pool",
                    )["pool"]
                )
            parts = {p: _flatten(placed.get(p, []), position) for p in PARTS}
            slots = [({"part": p}, parts[p], options.split[p] / 100) for p in PARTS]
        else:
            pool = free
            test_groups: list[Group] = list(pinned.get("test", []))
            held = [g for k, gs in pinned.items() if k.startswith("fold") for g in gs]
            if test_share > 0 or test_groups:
                into = {"pool": held, "test": test_groups}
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
                )
            k_share = (1 - test_share) / options.kfold
            into = {str(n): pinned.get(f"fold{n}", []) for n in range(options.kfold)}
            by_fold = assign(
                pool, {str(n): 1 / options.kfold for n in range(options.kfold)}, rng, pinned=into
            )
            folds = [_flatten(by_fold[str(n)], position) for n in range(options.kfold)]
            parts = {"test": _flatten(test_groups, position)}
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
            set(split_ids),
            segment_of,
            left_out,
        )


def plan_split(project_dir: Path, project: Project, options: DatasetOptions) -> Plan:
    """Compute a split (nothing is saved).

    Args:
        project_dir: folder of the project.
        project: the project (its type and classes).
        options: the validated options of the version.

    Returns:
        The plan: parts, folds, labels, statistics and warnings.

    Raises:
        CodedError: no image to split (``all_images_excluded`` when the project has images but all of them
            are excluded, ``nothing_to_split`` otherwise), fewer image groups than K-fold (or, grouping, the
            parts) need, or the groups of the similarity map asked for without a map.
        ValueError: a split attempt failed (K-fold with too few groups surfaces this way, as a
            ``CodedError``) and no other way of splitting is left to try.
    """
    tasks = TaskStore(project_dir).load()
    wanted = set(options.tasks) if options.tasks else {t.id for t in tasks}
    manifest = Manifest(project_dir).load()
    annotations = load_annotations(project_dir)
    people = {
        k: [lb for lb in v if not is_preannotation(lb)]
        for k, v in (annotations.images if annotations else {}).items()
    }
    labelled_only = project.task in (Task.CLASSIFICATION, Task.REGRESSION)  # no background images
    chosen: list[str] = list(
        dict.fromkeys(
            i
            for task in tasks
            if task.id in wanted
            for i in task.images
            if i in manifest and manifest[i].status == ACTIVE
        )
    )
    labels, problems = usable_labels(
        project.task, {i: people[i] for i in chosen if people.get(i)}, project.keypoint_count()
    )
    candidates = [i for i in chosen if labels.get(i) or (options.background and not people.get(i))]
    if labelled_only:
        candidates = [i for i in candidates if labels.get(i)]
    if not candidates:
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
                "Every image of the project is excluded: restore some first (step 3, Excluded tab).",
                count=excluded,
            )
        raise CodedError(
            "nothing_to_split", "There are no images to split: choose tasks with annotated images."
        )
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
    if uses_map and not on_map:
        raise CodedError(
            "split_no_map", "The groups of the similarity map are needed: compute the map in Curation first."
        )
    balance = strata
    if options.balance_map:  # every group of the map spread over the parts like a class (#609)
        balance = {i: strata[i] | ({f"map #{on_map[i]}"} if i in on_map else set()) for i in candidates}
    bonds = group_bonds(options.group_by, [t for t in tasks if t.id in wanted], candidates, video_of, on_map)
    named, named_warnings = named_bonds(
        options.group_by, manifest, candidates, options.folder_level, options.group_csv
    )
    bonds += named
    names, fps = _video_meta(project_dir, tasks)
    inf = float("inf")
    frames_of: dict[str, list[str]] = {}
    for i in candidates:
        if manifest[i].video:
            frames_of.setdefault(manifest[i].video, []).append(i)
    for ids in frames_of.values():  # frame order = time order
        ids.sort(
            key=lambda i: (
                inf if manifest[i].frame is None else manifest[i].frame,
                inf if manifest[i].time is None else manifest[i].time,
                position[i],
            )
        )

    test_share = options.split["test"] / 100
    shares = {p: options.split[p] / 100 for p in PARTS if options.split[p] > 0}
    if options.kfold is None:
        targets = [total * s for p, s in shares.items() if p != "train"]
    else:
        targets = ([total * test_share] if test_share > 0 else []) + [
            total * (1 - test_share) / options.kfold
        ]

    big: set[str] = set()
    grouped = (
        options.group_by != "none" or base is not None
    )  # whole videos: a group, or the parts of a version
    if options.videos == "auto" and targets and not grouped:
        big = {v for v, ids in frames_of.items() if len(ids) >= MIN_SPLIT_FRAMES and len(ids) > min(targets)}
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
    )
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
    assert final is not None
    split = final.split

    # frames right next to a segment of a more protected part are left out: train (or the folds) near
    # val/test, and val near test
    if final.folds is None:
        guards = [
            (set(final.parts["val"]) | set(final.parts["test"]), set(final.parts["train"])),
            (set(final.parts["test"]), set(final.parts["val"])),
        ]
    else:
        guards = [(set(final.parts["test"]), {i for f in final.folds for i in f})]
    cut_frames = {v: frames_of[v] for v in split}
    times = {i: _seconds(manifest[i], fps) for i in candidates if manifest[i].video in split}
    gaps = _video_gaps(cut_frames, times, duplicate_of, options.gap_seconds)
    gap: dict[str, set[str]] = {}
    for kept, losing in guards:
        for video, near in _gap_ids(cut_frames, times, kept, losing, gaps).items():
            gap.setdefault(video, set()).update(near)
    dropped = set().union(*gap.values())
    parts = {p: [i for i in ids if i not in dropped] for p, ids in final.parts.items()}
    folds = None if final.folds is None else [[i for i in f if i not in dropped] for f in final.folds]
    slots = [(key, [i for i in ids if i not in dropped], share) for key, ids, share in final.slots]

    found = sorted({c for s in classes_of.values() for c in s})
    ordered = [c for c in project.classes if c in found] + [c for c in found if c not in project.classes]
    warnings: list[dict[str, Any]] = list(problems["warnings"]) + value_warnings + named_warnings
    on_images = Counter(c for i in candidates for c in classes_of[i])
    parts_wanted = sum(share > 0 for _, _, share in slots)
    for key, ids, share in slots:
        warnings += _slot_warnings(
            key,
            ids,
            share,
            total - len(dropped) - len(final.left_out),
            final.biggest,
            ordered,
            labels,
            on_images,
            parts_wanted,
        )

    where = {i: key for key, ids, _ in final.slots for i in ids}  # every image's part (before the gap)
    videos, video_warnings = video_report(
        frames_of, manifest, names, split, final.segment_of, where, gap, gaps
    )
    warnings += video_warnings
    analysed = read_json(curation_path(project_dir), {}).get("duplicate_of") is not None
    if not analysed:
        warnings.append({"code": "no_curation"})
    off_map = sum(1 for i in candidates if i not in on_map)
    if uses_map and off_map:  # images added after the map, or of no group: they follow no map group
        warnings.append({"code": "map_incomplete", "images": off_map})
    part_of = {i: p for p, ids in parts.items() for i in ids}
    part_of.update({i: f"fold{n}" for n, f in enumerate(folds or []) for i in f})
    order = list(PARTS) if folds is None else ["test", *[f"fold{n}" for n in range(len(folds))]]
    leaks = find_leaks(project_dir, manifest, part_of, order)
    if leaks["pairs"]:  # near-identical images on both sides: the scores are optimistic
        warnings.append({"code": "split_leaks", "pairs": leaks["pairs"], "images": leaks["images"]})
    leaks["groups"] = group_leaks(bonds, part_of)
    if leaks["groups"]["count"]:  # one group on both sides: the parts are not independent
        warnings.append({"code": "split_group_leaks", "groups": leaks["groups"]["count"]})
    unused = [c for c in project.classes if c not in found]
    if unused:  # a class of the project that no image of the split has: the model cannot learn it (#636)
        warnings.append({"code": "classes_unused", "classes": unused})
    if folds is None:
        stats: dict[str, Any] = {p: _part_stats(parts[p], labels) for p in PARTS}
    else:
        stats = {"test": _part_stats(parts["test"], labels), "folds": [_part_stats(f, labels) for f in folds]}
    if any(v["split"] for v in videos):
        stats["gap"] = len(dropped)
    if project.task is Task.REGRESSION:  # the values of the targets, part by part (#961)
        stats["targets"] = target_stats(slots_of(parts, folds), labels, project.classes)
        warnings += target_warnings(stats["targets"])
    if project.task is Task.SEGMENTATION:  # the pixels of each class, part by part (#978)
        stats["pixels"] = pixel_stats(slots_of(parts, folds), labels, manifest, project.classes)
        warnings += pixel_warnings(stats["pixels"])
    used = {i for ids in parts.values() for i in ids} | {i for f in folds or [] for i in f}
    inherit: dict[str, Any] | None = None
    if base is not None:  # what came from the previous version, and what left it (#975)
        slots_now = {**parts, **{f"fold{n}": f for n, f in enumerate(folds or [])}}
        inherit, inherited = inherit_report(base, slots_now, final.left_out, manifest, set(chosen))
        warnings += inherited
    return Plan(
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
    )
