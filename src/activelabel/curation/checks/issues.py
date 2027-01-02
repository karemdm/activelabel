"""Quality issues flagged from the measures, with thresholds saved per project.

The issue names, the thresholds and the near-duplicate map are kept in the project's ``curation.json``
(:mod:`activelabel.images.curation_record`); this module finds the issues and the near-duplicate groups.
``kept_by_hand`` lists the images a person chose to keep in their group (:func:`keep_image`), oldest choice
first; every analysis applies the choice again.
"""

from __future__ import annotations

from collections.abc import Collection
from pathlib import Path
from statistics import median
from typing import Any

from activelabel.core.constants import ACTIVE
from activelabel.core.errors import CodedError
from activelabel.curation.checks.quality import hamming
from activelabel.images.curation_record import (
    BLURRY,
    BRIGHT,
    DARK,
    FILE_CHANGED,
    FILE_ISSUES,
    FILE_MISSING,
    GRAYSCALE,
    ISSUES,
    LOW_CONTRAST,
    NEAR_DUPLICATE,
    ODD_ASPECT,
    SMALL,
    Thresholds,
    duplicate_group_of,
    flagged_duplicates,
    hash_pairs,
    load_duplicate_of,
    load_kept_by_hand,
    load_thresholds,
    locked,
    save_duplicate_of,
    update_curation,
)
from activelabel.images.manifest import ImageRecord, Manifest
from activelabel.images.similarity_index import SimilarityStore
from activelabel.jobs.jobs import Progress
from activelabel.labels.model import is_preannotation, load_annotations_readonly
from activelabel.labels.tasks import Task

#: Problems that count against an image when a near-duplicate group chooses the one to keep (#874).
KEEP_PROBLEMS = frozenset({DARK, BRIGHT, LOW_CONTRAST, BLURRY, GRAYSCALE})
#: Why the kept image of a group was kept, in the order :func:`_keep_rank` compares.
KEEP_REASONS = ("objects", "fewer_problems", "area", "sharpness", "id")
#: The reason of an image a person chose to keep (:func:`keep_image`).
MANUAL = "manual"
#: Largest difference of the mean of a channel (0..255) between two images the hash may call near
#: duplicates: the hash is of the gray image, so a red and a blue picture of one shape have the same
#: hash (#3589). A copy resized or re-compressed moves the means by a few units.
COLOR_TOLERANCE = 24.0
CHANNELS = ("red", "green", "blue")
#: The texts of the reasons in each interface language (the code is what stays stable).
KEEP_REASON_LABELS: dict[str, dict[str, str]] = {
    "objects": {"pt": "Tem mais objetos anotados", "en": "Has more annotated objects"},
    "fewer_problems": {"pt": "Tem menos problemas de qualidade", "en": "Has fewer quality problems"},
    "area": {"pt": "Tem a maior resolução", "en": "Has the highest resolution"},
    "sharpness": {"pt": "É a mais nítida", "en": "Is the sharpest"},
    "id": {"pt": "Empate em tudo: fica a de maior id", "en": "A tie on everything: the larger id stays"},
    MANUAL: {"pt": "Escolhida por uma pessoa", "en": "Chosen by a person"},
}


def keep_image(project_dir: Path, image_id: str) -> None:
    """Make ``image_id`` the image kept of its duplicate group (the choice outlives new analyses).

    Only saves the choice: :func:`flag_issues` applies it, so the caller flags the images again.

    Args:
        project_dir: folder of the project.
        image_id: an image of a duplicate group of the last analysis.

    Raises:
        CodedError: ``not_in_duplicate_group`` when the image is in no group.
    """
    with locked(project_dir):  # an analysis saving the duplicate map meanwhile keeps this choice
        group = duplicate_group_of(load_duplicate_of(project_dir), image_id)
        if not group:
            raise CodedError(
                "not_in_duplicate_group", "This image is not in a group of duplicates.", image=image_id
            )
        kept = [*[i for i in load_kept_by_hand(project_dir) if i not in group], image_id]
        update_curation(project_dir, {"kept_by_hand": kept})


def _find(parent: list[int], i: int) -> int:
    """The root of ``i`` in the union-find forest ``parent`` (compresses the path it walks).

    Args:
        parent: the parent of each node (a root is its own parent); updated by the compression.
        i: the node to look up.

    Returns:
        The root of ``i``.
    """
    while parent[i] != i:
        parent[i] = parent[parent[i]]
        i = parent[i]
    return i


def same_colors(a: dict[str, float], b: dict[str, float]) -> bool:
    """Whether two images have about the same colors, by the mean of each channel (#3589).

    Args:
        a: the metrics of an image.
        b: the metrics of another image.

    Returns:
        True when every channel mean is within :data:`COLOR_TOLERANCE`, or when either image was
        measured before the means were kept (the hash alone decides, as it did).
    """
    if any(c not in a or c not in b for c in CHANNELS):
        return True
    return all(abs(float(a[c]) - float(b[c])) <= COLOR_TOLERANCE for c in CHANNELS)


def _group_duplicates(
    ids: list[str],
    hashes: list[str],
    max_distance: int,
    links: list[tuple[str, str]] | None = None,
    metrics: list[dict[str, float]] | None = None,
) -> list[list[str]]:
    """Groups (size >= 2) of images whose hashes are within ``max_distance`` of a group member.

    Args:
        ids: image ids.
        hashes: the perceptual hash of each image (16 hex digits), in the order of ``ids``.
        max_distance: the largest Hamming distance (0..64) that links two images.
        links: more pairs of ids to put in one group (near pairs of the similarity map); a pair with an id
            that is not in ``ids`` is ignored.
        metrics: the metrics of each image, in the order of ``ids``: two close hashes of images of other
            colors (:func:`same_colors`) are not linked. None links by the hash alone.

    Returns:
        The groups of ids, in the order of their first image.
    """
    parent = list(range(len(ids)))
    row = {image_id: i for i, image_id in enumerate(ids)}
    for a, b in links or []:
        if a in row and b in row:
            parent[_find(parent, row[a])] = _find(parent, row[b])
    for first, second, _ in hash_pairs(hashes, max_distance):
        if metrics is None or same_colors(metrics[first], metrics[second]):
            parent[_find(parent, first)] = _find(parent, second)
    groups: dict[int, list[str]] = {}
    for i, image_id in enumerate(ids):
        groups.setdefault(_find(parent, i), []).append(image_id)
    return [g for g in groups.values() if len(g) > 1]


def _keep_rank(
    record: ImageRecord, objects: dict[str, int], problems: dict[str, list[str]]
) -> tuple[int, int, int, float, str]:
    """Sort key of :func:`choose_kept` (the largest wins).

    Args:
        record: the image.
        objects: reviewed labels per image id.
        problems: the issues found so far per image id.

    Returns:
        ``(objects, -problems, area, sharpness, id)``.
    """
    bad = len(KEEP_PROBLEMS.intersection(problems.get(record.id, ())))
    return (
        objects.get(record.id, 0),
        -bad,
        record.width * record.height,
        record.metrics.get("sharpness", 0),
        record.id,
    )


def keep_reason(
    kept: ImageRecord, others: list[ImageRecord], objects: dict[str, int], problems: dict[str, list[str]]
) -> str:
    """What decided that ``kept`` stays: the first part of :func:`_keep_rank` where it beats the runner-up.

    Args:
        kept: the image the rule keeps.
        others: the other images of the group (at least one).
        objects: reviewed labels per image id.
        problems: the issues found so far per image id.

    Returns:
        One of :data:`KEEP_REASONS`.
    """
    runner_up = max(others, key=lambda r: _keep_rank(r, objects, problems))
    ours, theirs = _keep_rank(kept, objects, problems), _keep_rank(runner_up, objects, problems)
    return next((name for name, a, b in zip(KEEP_REASONS, ours, theirs, strict=True) if a != b), "id")


def choose_kept(group: list[ImageRecord], objects: dict[str, int], problems: dict[str, list[str]]) -> str:
    """The image of a near-duplicate group to keep: annotated first, then in the best shape and the biggest.

    Preference, in this order: more reviewed objects (an annotated original is never dropped for an
    unannotated copy); fewer of the problems in :data:`KEEP_PROBLEMS` (grayscale, blurry, dark, bright, low
    contrast); larger area; sharper; the larger id (so the choice is stable).

    Args:
        group: the images of one group (at least one).
        objects: reviewed labels per image id (missing means 0).
        problems: the issues found so far per image id.

    Returns:
        The id of the image to keep.
    """
    return max(group, key=lambda r: _keep_rank(r, objects, problems)).id


def _kept_of(
    group: list[ImageRecord], objects: dict[str, int], problems: dict[str, list[str]], by_hand: list[str]
) -> str:
    """The image to keep of a group: the one a person chose (the latest choice), else :func:`choose_kept`.

    Args:
        group: the images of one group (at least one).
        objects: reviewed labels per image id.
        problems: the issues found so far per image id.
        by_hand: the images people chose to keep, oldest first (:func:`load_kept_by_hand`).

    Returns:
        The id of the image to keep.
    """
    members = {r.id for r in group}
    return next((i for i in reversed(by_hand) if i in members), None) or choose_kept(group, objects, problems)


def duplicate_groups(manifest: Manifest, members: Collection[str] | None = None) -> list[dict[str, Any]]:
    """The duplicate groups of the last analysis with the image kept and why (active images only).

    A group lists the image kept and its copies flagged ``near_duplicate``, as FiftyOne shows them
    (:func:`flagged_duplicates`): the far end of a chain and an image of another class (a label to check,
    #3633) are not copies, so the groups count the images the Near duplicates tile counts (#4574).

    Args:
        manifest: images of the project.
        members: only the images of this set (a task's, #2422): a group keeps the members that are in it; when
            None, every image.

    Returns:
        One ``{"kept", "images", "reason"}`` per group of at least two active images with the kept one
        among them: ``images`` lists the kept one first, ``reason`` is one of :data:`KEEP_REASONS` or
        :data:`MANUAL`. Empty before the first analysis.
    """
    project_dir = manifest.project_dir
    active = {
        r.id: r
        for r in manifest.all_readonly()
        if r.status == ACTIVE and (members is None or r.id in members)
    }  # only read (#1959)
    groups: dict[str, list[str]] = {}
    problems = {i: r.issues for i, r in active.items()}
    for image_id, kept in flagged_duplicates(load_duplicate_of(project_dir), problems).items():
        if image_id in active and kept in active:
            groups.setdefault(kept, []).append(image_id)
    objects = reviewed_objects(project_dir)
    by_hand = set(load_kept_by_hand(project_dir))
    return [
        {
            "kept": kept,
            "images": [kept, *others],
            "reason": MANUAL
            if kept in by_hand
            else keep_reason(active[kept], [active[i] for i in others], objects, problems),
        }
        for kept, others in groups.items()
    ]


def reviewed_objects(project_dir: Path) -> dict[str, int]:
    """Number of reviewed labels (not pre-annotations) of each annotated image.

    Args:
        project_dir: folder of the project.

    Returns:
        ``{image id: count}``; empty without annotations.
    """
    annotations = load_annotations_readonly(project_dir)
    if annotations is None:
        return {}
    counts = {i: sum(not is_preannotation(lb) for lb in labels) for i, labels in annotations.images.items()}
    return {i: n for i, n in counts.items() if n}


def _classes_of(project_dir: Path) -> dict[str, frozenset[str]]:
    """The reviewed classes of each image of a classification project (#3589).

    Args:
        project_dir: folder of the project.

    Returns:
        ``{image id: classes}`` of the images with a reviewed class; empty for another task or without
        annotations.
    """
    annotations = load_annotations_readonly(project_dir)
    if annotations is None or annotations.task != Task.CLASSIFICATION:
        return {}
    classes = {
        i: frozenset(lb.label for lb in labels if not is_preannotation(lb))
        for i, labels in annotations.images.items()
    }
    return {i: c for i, c in classes.items() if c}


def map_links(project_dir: Path, max_distance: float, above: float | None = None) -> list[tuple[str, str]]:
    """Pairs of images the similarity map found almost the same, within ``max_distance``.

    Args:
        project_dir: folder of the project.
        max_distance: the largest cosine distance kept; 0 keeps none.
        above: when given, only pairs farther apart than this distance (the band of similar images that
            are not copies, see :mod:`.similar`); None keeps every pair within ``max_distance``.

    Returns:
        ``(id, id)`` per pair; empty without a similarity map (or one made before #608).
    """
    if max_distance <= 0:
        return []
    pairs = SimilarityStore(project_dir).read().get("near_pairs") or []
    return [
        (str(p[0]), str(p[1]))
        for p in pairs
        if len(p) == 3 and float(p[2]) <= max_distance and (above is None or float(p[2]) > above)
    ]


def typical_sharpness(manifest: Manifest) -> float:
    """The median sharpness of every measured image of the project, active or excluded.

    Args:
        manifest: images of the project.

    Returns:
        The median, or 0 when no image was measured.
    """
    sharpness = [r.metrics["sharpness"] for r in manifest.all_readonly() if "sharpness" in r.metrics]
    return median(sharpness) if sharpness else 0.0


def flag_issues(manifest: Manifest, thresholds: Thresholds | None = None) -> dict[str, int]:
    """Flag issues of active, measured images and save them in ``record.issues``.

    Blurriness is relative to the project: an image is ``blurry`` when its sharpness is below
    ``blur_floor`` (absolute), or below ``blur_relative`` times the project median while also
    below ``blur_ceiling``. The relative part adapts to the kind of images (a dataset of
    night photos is softer than one of text), the ceiling avoids flagging sharp images of an
    unusually sharp project, the floor catches hopelessly blurry images in a blurry project. The
    median is of every measured image, excluded ones too (:func:`typical_sharpness`), so excluding
    the blurry images does not move it and flag new ones (#1735).

    Near duplicates are grouped by perceptual hash, chaining (A~B, B~C make one group); pairs the
    similarity map found almost the same (``embedding_distance``, see :func:`map_links`) join those
    groups: crops, brightness changes and neighboring video frames the hash misses. In each group
    :func:`choose_kept` picks the image to keep (a choice made with :func:`keep_image` wins), and only the
    images within ``phash_distance`` of it (or linked to it by the map) get ``near_duplicate``: the far end
    of a chain is not suggested against it (#874). The hash is of the gray image, so two images of
    other colors are not linked by it (:func:`same_colors`), and in a classification project an image
    whose reviewed class differs from the kept one is not suggested either: it is a label to check, not
    a copy (#3589), saved as ``label_conflicts`` for the label check to list (#3633). The whole group,
    flagged or not, is saved in ``curation.json`` (``duplicate_of``) so a data split keeps it together. The
    same file cannot be stored twice (ids are content hashes), but identical video frames can (their ids are
    salted): they are near duplicates at distance 0. Excluded and unmeasured images are neither flagged nor
    counted.

    Args:
        manifest: images of the project.
        thresholds: limits; the project's saved ones by default.

    Returns:
        Number of images per issue (every issue is present, possibly 0).
    """
    thresholds = thresholds or load_thresholds(manifest.project_dir)
    active = manifest.active()
    measured = [r for r in active if r.metrics]
    typical = typical_sharpness(manifest)
    # the file problems found by flag_files stay: thresholds do not change them
    flags: dict[str, list[str]] = {r.id: [i for i in r.issues if i in FILE_ISSUES] for r in measured}

    for record in measured:
        m, issues = record.metrics, flags[record.id]
        if m.get("brightness", 128) < thresholds.dark:
            issues.append(DARK)
        if m.get("brightness", 128) > thresholds.bright:
            issues.append(BRIGHT)
        if m.get("contrast", 255) < thresholds.low_contrast:
            issues.append(LOW_CONTRAST)
        sharp = m.get("sharpness")
        if sharp is not None and (
            sharp < thresholds.blur_floor
            or (sharp < thresholds.blur_relative * typical and sharp < thresholds.blur_ceiling)
        ):
            issues.append(BLURRY)
        short, long = sorted((record.width, record.height))
        if short < thresholds.min_side:
            issues.append(SMALL)
        if short > 0 and long / short > thresholds.max_aspect:
            issues.append(ODD_ASPECT)
        if m.get("grayscale"):
            issues.append(GRAYSCALE)

    near, duplicate_of, conflicts = near_duplicates(manifest.project_dir, measured, thresholds, flags)
    for image_id in near:
        flags[image_id].append(NEAR_DUPLICATE)

    current = {r.id: r.issues for r in measured}
    manifest.update({i: {"issues": v} for i, v in flags.items() if v != current[i]})
    save_duplicate_of(manifest.project_dir, duplicate_of, conflicts)
    final = {**{r.id: r.issues for r in active}, **flags}  # unmeasured images keep their file problems
    return {issue: sum(issue in v for v in final.values()) for issue in ISSUES}


def near_duplicates(
    project_dir: Path, measured: list[ImageRecord], thresholds: Thresholds, problems: dict[str, list[str]]
) -> tuple[set[str], dict[str, str], dict[str, str]]:
    """The near duplicates among measured images, as :func:`flag_issues` finds them (nothing is saved).

    :func:`limit_counts <activelabel.curation.checks.limit_counts.limit_counts>` tries limits with it, so the
    count under a distance limit is what the Near duplicates tile shows once the limit is saved (#4574).

    Args:
        project_dir: folder of the project.
        measured: the active, measured images.
        thresholds: the limits (``phash_distance``, ``embedding_distance``).
        problems: the other issues of each image id (the image kept of a group has the fewest).

    Returns:
        The ids flagged ``near_duplicate``, ``{duplicate id: id kept}`` of every chained group (for the split)
        and ``{image id: id kept}`` of the images of another class (labels to check, #3589, #3633).
    """
    duplicate_of: dict[str, str] = {}
    hashed = [r for r in measured if r.phash]
    by_id = {r.id: r for r in hashed}
    links = map_links(project_dir, thresholds.embedding_distance)
    groups = _group_duplicates(
        [r.id for r in hashed],
        [r.phash for r in hashed],
        thresholds.phash_distance,
        links,
        [r.metrics for r in hashed],
    )
    classes = _classes_of(project_dir)
    objects = reviewed_objects(project_dir)
    by_hand = load_kept_by_hand(project_dir)
    linked = {frozenset(pair) for pair in links}
    conflicts: dict[str, str] = {}
    near: set[str] = set()
    for group in groups:
        best = _kept_of([by_id[i] for i in group], objects, problems, by_hand)
        for image_id in group:
            if image_id == best:
                continue
            duplicate_of[image_id] = best
            pair = (by_id[image_id].phash, by_id[best].phash)
            same = hamming(*pair) <= thresholds.phash_distance and same_colors(
                by_id[image_id].metrics, by_id[best].metrics
            )
            if frozenset((image_id, best)) not in linked and not same:
                continue
            mine, kept = classes.get(image_id), classes.get(best)
            if mine and kept and mine != kept:
                conflicts[image_id] = best  # a label to check, not a copy to leave out (#3589, #3633)
                continue
            near.add(image_id)
    return near, duplicate_of, conflicts


def flag_files(manifest: Manifest, progress: Progress | None = None) -> dict[str, int]:
    """Check that every active image file is the imported one (flags ``file_missing``, ``file_changed``).

    The content is hashed (see :meth:`Manifest.file_problem`), so a file replaced by another of the same size
    is found too. An image whose file is fine again loses the flag.

    Args:
        manifest: images of the project.
        progress: reports progress and can cancel.

    Returns:
        ``{file_missing, file_changed}``: how many images have each problem.
    """
    active = manifest.active()
    if progress:
        progress.update(done=0, total=len(active), message="Checking the image files")
    changes: dict[str, dict[str, Any]] = {}
    counts = dict.fromkeys(FILE_ISSUES, 0)
    for n, record in enumerate(active, 1):
        problem = manifest.file_problem(record, deep=True)
        flag = {"missing": FILE_MISSING, "changed": FILE_CHANGED}.get(problem or "")
        kept = [i for i in record.issues if i not in FILE_ISSUES] + ([flag] if flag else [])
        if flag:
            counts[flag] += 1
        if kept != record.issues:
            changes[record.id] = {"issues": kept}
        if progress and n % 50 == 0:
            progress.update(done=n)
    manifest.update(changes)
    return counts


def reset_curation(manifest: Manifest) -> int:
    """Forget the whole analysis: measures, issues and hashes of every image, and the duplicate map.

    The thresholds stay. Exclusions are not touched.

    Args:
        manifest: images of the project.

    Returns:
        How many images had something to clear.
    """
    records = manifest.all()
    cleared = [r.id for r in records if r.metrics or r.issues or r.phash]
    manifest.update({r.id: {"metrics": {}, "issues": [], "phash": "", "measured": ""} for r in records})
    # "not analyzed" again: a new data split warns about it
    update_curation(manifest.project_dir, {}, dropped=("duplicate_of",))
    return len(cleared)
