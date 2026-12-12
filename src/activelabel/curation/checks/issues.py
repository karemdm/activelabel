"""Quality issues flagged from the measures, with thresholds saved per project.

``<project>/curation.json`` holds ``{"thresholds": {...overrides...}, "duplicate_of": {id: id},
"kept_by_hand": [id, ...]}``.
``ImageRecord`` has no field for the image a duplicate repeats, so that map lives in this file. It holds
every image of a near-duplicate group, chained ones included, because a data split keeps the whole group in
one part; the images suggested for exclusion are those of the map flagged ``near_duplicate``
(:func:`flagged_duplicates`, what FiftyOne shows). ``kept_by_hand`` lists the images a person chose to keep
in their group (:func:`keep_image`), oldest choice first; every analysis applies the choice again.
"""

from __future__ import annotations

import math
from collections import Counter
from collections.abc import Iterator, Mapping
from dataclasses import asdict, dataclass
from pathlib import Path
from statistics import median
from typing import Any

import numpy as np

from activelabel.core.errors import CodedError
from activelabel.core.storage import read_json, write_json
from activelabel.curation.checks.quality import hamming
from activelabel.curation.similarity.index import PAIR_LIMIT, SimilarityStore
from activelabel.images.manifest import ImageRecord, Manifest
from activelabel.jobs.jobs import Progress
from activelabel.labels.model import is_preannotation, load_annotations_readonly

DARK, BRIGHT, LOW_CONTRAST, BLURRY = "dark", "bright", "low_contrast", "blurry"
SMALL, ODD_ASPECT, GRAYSCALE, NEAR_DUPLICATE = "small", "odd_aspect", "grayscale", "near_duplicate"
#: The stored file is gone or is not the imported one any more (#620): found by :func:`flag_files`.
FILE_MISSING, FILE_CHANGED = "file_missing", "file_changed"
FILE_ISSUES = (FILE_MISSING, FILE_CHANGED)
#: Problems that count against an image when a near-duplicate group chooses the one to keep (#874).
KEEP_PROBLEMS = frozenset({DARK, BRIGHT, LOW_CONTRAST, BLURRY, GRAYSCALE})
ISSUES = (DARK, BRIGHT, LOW_CONTRAST, BLURRY, SMALL, ODD_ASPECT, GRAYSCALE, NEAR_DUPLICATE, *FILE_ISSUES)
#: Why the kept image of a group was kept, in the order :func:`_keep_rank` compares.
KEEP_REASONS = ("objects", "fewer_problems", "area", "sharpness", "id")
#: The reason of an image a person chose to keep (:func:`keep_image`).
MANUAL = "manual"
#: The texts of the reasons in each interface language (the code is what stays stable).
KEEP_REASON_LABELS: dict[str, dict[str, str]] = {
    "objects": {"pt": "Tem mais objetos anotados", "en": "Has more annotated objects"},
    "fewer_problems": {"pt": "Tem menos problemas de qualidade", "en": "Has fewer quality problems"},
    "area": {"pt": "Tem a maior resolução", "en": "Has the highest resolution"},
    "sharpness": {"pt": "É a mais nítida", "en": "Is the sharpest"},
    "id": {"pt": "Empate em tudo: fica a de maior id", "en": "A tie on everything: the larger id stays"},
    MANUAL: {"pt": "Escolhida por uma pessoa", "en": "Chosen by a person"},
}


@dataclass
class Thresholds:
    """Limits used to flag issues.

    Attributes:
        dark: brightness below this is ``dark`` (0..255).
        bright: brightness above this is ``bright`` (overexposed).
        low_contrast: contrast (gray standard deviation) below this is ``low_contrast``.
        blur_relative: sharpness below this fraction of the project median can be ``blurry``.
        blur_ceiling: ...but only if the sharpness is also below this value, so a project of
            uniformly soft images is not flagged as a whole.
        blur_floor: sharpness below this is always ``blurry``, whatever the rest of the project.
        min_side: images whose shortest side is below this (pixels) are ``small``.
        max_aspect: long side / short side above this is ``odd_aspect``.
        phash_distance: perceptual hashes this close (Hamming, 0..64) are near duplicates.
        embedding_distance: images whose similarity-map embeddings are this close (cosine distance) are
            near duplicates too (#608); 0 turns it off. Without a similarity map nothing is added.
    """

    dark: float = 40.0
    bright: float = 215.0
    low_contrast: float = 20.0
    blur_relative: float = 0.3
    blur_ceiling: float = 150.0
    blur_floor: float = 10.0
    min_side: int = 224
    max_aspect: float = 3.0
    phash_distance: int = 6
    embedding_distance: float = 0.02

    def __post_init__(self) -> None:
        """Check every value (finite, within its limits) and make the whole-number ones ``int``.

        Raises:
            CodedError: a value that is not a number, not finite, outside its limits or not whole
                (``curation_threshold_not_number``, ``_range`` or ``_not_whole``), or a pair of limits that
                contradict each other (``curation_threshold_order``: ``dark`` above ``bright``, or
                ``blur_floor`` above ``blur_ceiling``, which would flag almost every image).
        """
        for name, (low, high) in LIMITS.items():
            value = getattr(self, name)
            if isinstance(value, bool) or not isinstance(value, (int, float)):
                raise CodedError("curation_threshold_not_number", f"{name} must be a number.", threshold=name)
            if not math.isfinite(value) or not low <= value <= high:
                raise CodedError(
                    "curation_threshold_range",
                    f"{name} must be between {low:g} and {high:g}.",
                    threshold=name,
                    min=low,
                    max=high,
                )
            if name in WHOLE:
                if value != int(value):
                    raise CodedError(
                        "curation_threshold_not_whole", f"{name} must be a whole number.", threshold=name
                    )
                setattr(self, name, int(value))
            else:
                setattr(self, name, float(value))
        for low_name, high_name in ORDERED:
            if getattr(self, low_name) > getattr(self, high_name):
                raise CodedError(
                    "curation_threshold_order",
                    f"{low_name} must not be above {high_name}.",
                    low=low_name,
                    high=high_name,
                )


LIMITS: dict[str, tuple[float, float]] = {
    "dark": (0, 255),
    "bright": (0, 255),
    "low_contrast": (0, 255),
    "blur_relative": (0, 1),
    "blur_ceiling": (0, 1_000_000),
    "blur_floor": (0, 1_000_000),
    "min_side": (1, 100_000),
    "max_aspect": (1, 1_000),
    "phash_distance": (0, 64),
    "embedding_distance": (0, PAIR_LIMIT),
}
WHOLE = ("min_side", "phash_distance")
#: Pairs ``(low, high)`` where the first limit must not be above the second (a contradictory pair flags
#: almost every image).
ORDERED = (("dark", "bright"), ("blur_floor", "blur_ceiling"))


def curation_path(project_dir: Path) -> Path:
    """File with the thresholds and duplicate map of a project.

    Args:
        project_dir: folder of the project.

    Returns:
        ``<project_dir>/curation.json`` (it may not exist).
    """
    return project_dir / "curation.json"


def load_thresholds(project_dir: Path) -> Thresholds:
    """Thresholds of a project: the defaults with the saved overrides applied.

    Args:
        project_dir: folder of the project.

    Returns:
        The thresholds; saved values that are unknown or no longer valid are ignored, and so are both
        values of a saved pair that contradict each other (see ``ORDERED``).
    """
    saved = read_json(curation_path(project_dir), {}).get("thresholds", {})
    values: dict[str, Any] = {}
    for key, value in (saved if isinstance(saved, dict) else {}).items():
        if key not in LIMITS:
            continue
        try:
            Thresholds(**{key: value})  # a bad saved value (an older version allowed them) is ignored
        except (TypeError, ValueError) as error:
            if getattr(error, "code", "") != "curation_threshold_order":  # the pair is checked below
                continue
        values[key] = value
    while True:
        try:
            return Thresholds(**values)
        except CodedError as error:
            if error.code != "curation_threshold_order":
                raise
            values.pop(error.params["low"], None)
            values.pop(error.params["high"], None)


def save_thresholds(project_dir: Path, thresholds: Thresholds) -> None:
    """Save only the values that differ from the defaults (keeps the duplicate map).

    Args:
        project_dir: folder of the project.
        thresholds: the limits to save.
    """
    data = read_json(curation_path(project_dir), {})
    default = asdict(Thresholds())
    data["thresholds"] = {k: v for k, v in asdict(thresholds).items() if v != default[k]}
    write_json(curation_path(project_dir), data)


def load_duplicate_of(project_dir: Path) -> dict[str, str]:
    """``{duplicate id: id of the image it repeats}`` from the last :func:`flag_issues` run.

    Args:
        project_dir: folder of the project.

    Returns:
        The map (empty when the images were never analysed).
    """
    return dict(read_json(curation_path(project_dir), {}).get("duplicate_of", {}))


def flagged_duplicates(duplicate_of: dict[str, str], issues_of: Mapping[str, list[str]]) -> dict[str, str]:
    """The part of the duplicate map whose images are flagged ``near_duplicate`` (#910).

    :func:`flag_issues` saves the whole chained group in ``duplicate_of`` (for the data split) but flags only
    the images close to the kept one. FiftyOne's ``duplicate_of`` field and *near duplicates* view use this
    part, so the far end of a chain is not shown as a duplicate it was never suggested as. It is derived from
    the flags, so projects analysed before need no new analysis.

    Args:
        duplicate_of: duplicate image id -> id of the image it repeats (:func:`load_duplicate_of`).
        issues_of: the issues of each image id.

    Returns:
        The entries of ``duplicate_of`` whose image has ``near_duplicate``.
    """
    return {i: kept for i, kept in duplicate_of.items() if NEAR_DUPLICATE in issues_of.get(i, ())}


def _save_duplicate_of(project_dir: Path, duplicate_of: dict[str, str]) -> None:
    """Save the duplicate map in ``curation.json`` (keeps the thresholds).

    Args:
        project_dir: folder of the project.
        duplicate_of: duplicate image id -> id of the image it repeats.
    """
    data = read_json(curation_path(project_dir), {})
    data["duplicate_of"] = duplicate_of
    write_json(curation_path(project_dir), data)


def load_kept_by_hand(project_dir: Path) -> list[str]:
    """The images a person chose to keep in their duplicate group, oldest choice first.

    Args:
        project_dir: folder of the project.

    Returns:
        The image ids (empty when nobody chose).
    """
    saved = read_json(curation_path(project_dir), {}).get("kept_by_hand", [])
    return [str(i) for i in saved] if isinstance(saved, list) else []


def duplicate_group_of(duplicate_of: Mapping[str, str], image_id: str) -> set[str]:
    """The images of the duplicate group that ``image_id`` belongs to (the kept one included).

    Args:
        duplicate_of: duplicate image id -> id of the image it repeats (:func:`load_duplicate_of`).
        image_id: any image of the group, the kept one or a duplicate.

    Returns:
        The ids of the group; empty when the image is in no group.
    """
    kept = duplicate_of.get(image_id, image_id)
    group = {i for i, k in duplicate_of.items() if k == kept}
    return {kept, *group} if group else set()


def keep_image(project_dir: Path, image_id: str) -> None:
    """Make ``image_id`` the image kept of its duplicate group (the choice outlives new analyses).

    Only saves the choice: :func:`flag_issues` applies it, so the caller flags the images again.

    Args:
        project_dir: folder of the project.
        image_id: an image of a duplicate group of the last analysis.

    Raises:
        CodedError: ``not_in_duplicate_group`` when the image is in no group.
    """
    group = duplicate_group_of(load_duplicate_of(project_dir), image_id)
    if not group:
        raise CodedError(
            "not_in_duplicate_group", "This image is not in a group of duplicates.", image=image_id
        )
    data = read_json(curation_path(project_dir), {})
    data["kept_by_hand"] = [*[i for i in load_kept_by_hand(project_dir) if i not in group], image_id]
    write_json(curation_path(project_dir), data)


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


def hash_pairs(hashes: list[str], max_distance: int) -> Iterator[tuple[int, int, int]]:
    """Pairs of perceptual hashes within ``max_distance`` of each other (Hamming distance).

    Pigeonhole: two 64-bit hashes that differ in at most ``d`` bits agree entirely on at least one of
    ``d + 1`` chunks, so only hashes sharing a chunk value are compared (not every pair). A pair that shares
    several chunks is yielded once per chunk.

    Args:
        hashes: perceptual hashes (16 hex digits each).
        max_distance: the largest Hamming distance (0..64) kept.

    Yields:
        ``(row, row, bits)``: the positions of the two hashes in ``hashes`` (the smaller first) and the
        number of bits they differ in.
    """
    values = np.array([int(h, 16) for h in hashes], dtype=np.uint64)
    chunks = max_distance + 1
    edges = np.linspace(0, 64, chunks + 1).astype(int)
    for low, high in zip(edges[:-1], edges[1:], strict=True):
        key = (values >> np.uint64(low)) & np.uint64((1 << (high - low)) - 1)
        order = np.argsort(key, kind="stable")
        sorted_keys = key[order]
        starts = np.flatnonzero(np.r_[True, sorted_keys[1:] != sorted_keys[:-1]])
        for begin, end in zip(starts, np.r_[starts[1:], len(order)], strict=True):
            bucket = order[begin:end]
            for n in range(len(bucket) - 1):
                xor = values[bucket[n + 1 :]] ^ values[bucket[n]]
                bits = np.unpackbits(xor.view(np.uint8).reshape(-1, 8), axis=1).sum(axis=1)
                for offset in np.nonzero(bits <= max_distance)[0]:
                    a, b = int(bucket[n]), int(bucket[n + 1 + offset])
                    yield min(a, b), max(a, b), int(bits[offset])


def _group_duplicates(
    ids: list[str], hashes: list[str], max_distance: int, links: list[tuple[str, str]] | None = None
) -> list[list[str]]:
    """Groups (size >= 2) of images whose hashes are within ``max_distance`` of a group member.

    Args:
        ids: image ids.
        hashes: the perceptual hash of each image (16 hex digits), in the order of ``ids``.
        max_distance: the largest Hamming distance (0..64) that links two images.
        links: more pairs of ids to put in one group (near pairs of the similarity map); a pair with an id
            that is not in ``ids`` is ignored.

    Returns:
        The groups of ids, in the order of their first image.
    """
    parent = list(range(len(ids)))
    row = {image_id: i for i, image_id in enumerate(ids)}
    for a, b in links or []:
        if a in row and b in row:
            parent[_find(parent, row[a])] = _find(parent, row[b])
    for first, second, _ in hash_pairs(hashes, max_distance):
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


def duplicate_groups(manifest: Manifest) -> list[dict[str, Any]]:
    """The duplicate groups of the last analysis with the image kept and why (active images only).

    Args:
        manifest: images of the project.

    Returns:
        One ``{"kept", "images", "reason"}`` per group of at least two active images with the kept one
        among them: ``images`` lists the kept one first, ``reason`` is one of :data:`KEEP_REASONS` or
        :data:`MANUAL`. Empty before the first analysis.
    """
    project_dir = manifest.project_dir
    active = {r.id: r for r in manifest.active()}
    members: dict[str, list[str]] = {}
    for image_id, kept in load_duplicate_of(project_dir).items():
        if image_id in active and kept in active:
            members.setdefault(kept, []).append(image_id)
    objects = reviewed_objects(project_dir)
    problems = {i: r.issues for i, r in active.items()}
    by_hand = set(load_kept_by_hand(project_dir))
    return [
        {
            "kept": kept,
            "images": [kept, *others],
            "reason": MANUAL
            if kept in by_hand
            else keep_reason(active[kept], [active[i] for i in others], objects, problems),
        }
        for kept, others in members.items()
    ]


def exact_duplicates(manifest: Manifest) -> int:
    """How many active images repeat another one exactly (perceptual hashes at distance 0).

    Counts the extra copies, as the near-duplicate count does: a group of three identical images is 2.
    Reads the groups of the last analysis, so nothing is measured again.

    Args:
        manifest: images of the project.

    Returns:
        The number of extra copies (0 before the first analysis).
    """
    active = {r.id: r for r in manifest.active()}
    groups: dict[str, set[str]] = {}
    for image_id, kept in load_duplicate_of(manifest.project_dir).items():
        if image_id in active and kept in active:
            groups.setdefault(kept, {kept}).add(image_id)
    return sum(
        count - 1
        for group in groups.values()
        for count in Counter(active[i].phash for i in group if active[i].phash).values()
    )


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


def flag_issues(manifest: Manifest, thresholds: Thresholds | None = None) -> dict[str, int]:
    """Flag issues of active, measured images and save them in ``record.issues``.

    Blurriness is relative to the project: an image is ``blurry`` when its sharpness is below
    ``blur_floor`` (absolute), or below ``blur_relative`` times the project median while also
    below ``blur_ceiling``. The relative part adapts to the kind of images (a dataset of
    night photos is softer than one of text), the ceiling avoids flagging sharp images of an
    unusually sharp project, the floor catches hopelessly blurry images in a blurry project.

    Near duplicates are grouped by perceptual hash, chaining (A~B, B~C make one group); pairs the
    similarity map found almost the same (``embedding_distance``, see :func:`map_links`) join those
    groups: crops, brightness changes and neighbouring video frames the hash misses. In each group
    :func:`choose_kept` picks the image to keep (a choice made with :func:`keep_image` wins), and only the
    images within ``phash_distance`` of it (or linked to it by the map) get ``near_duplicate``: the far end
    of a chain is not suggested against it (#874). The whole group, flagged or not, is saved in
    ``curation.json`` (``duplicate_of``) so a data split keeps it together. The same file cannot be stored
    twice (ids are content hashes), but identical video frames can (their ids are salted): they are near
    duplicates at distance 0. Excluded and unmeasured images are neither flagged nor counted.

    Args:
        manifest: images of the project.
        thresholds: limits; the project's saved ones by default.

    Returns:
        Number of images per issue (every issue is present, possibly 0).
    """
    thresholds = thresholds or load_thresholds(manifest.project_dir)
    active = manifest.active()
    measured = [r for r in active if r.metrics]
    sharpness = [r.metrics["sharpness"] for r in measured if "sharpness" in r.metrics]
    typical = median(sharpness) if sharpness else 0.0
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

    duplicate_of: dict[str, str] = {}
    hashed = [r for r in measured if r.phash]
    by_id = {r.id: r for r in hashed}
    links = map_links(manifest.project_dir, thresholds.embedding_distance)
    groups = _group_duplicates(
        [r.id for r in hashed], [r.phash for r in hashed], thresholds.phash_distance, links
    )
    objects = reviewed_objects(manifest.project_dir)
    by_hand = load_kept_by_hand(manifest.project_dir)
    linked = {frozenset(pair) for pair in links}
    for group in groups:
        best = _kept_of([by_id[i] for i in group], objects, flags, by_hand)
        for image_id in group:
            if image_id == best:
                continue
            duplicate_of[image_id] = best
            near = (by_id[image_id].phash, by_id[best].phash)
            if frozenset((image_id, best)) in linked or hamming(*near) <= thresholds.phash_distance:
                flags[image_id].append(NEAR_DUPLICATE)

    current = {r.id: r.issues for r in measured}
    manifest.update({i: {"issues": v} for i, v in flags.items() if v != current[i]})
    _save_duplicate_of(manifest.project_dir, duplicate_of)
    final = {**{r.id: r.issues for r in active}, **flags}  # unmeasured images keep their file problems
    return {issue: sum(issue in v for v in final.values()) for issue in ISSUES}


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
    manifest.update({r.id: {"metrics": {}, "issues": [], "phash": ""} for r in records})
    data = read_json(curation_path(manifest.project_dir), {})
    data.pop("duplicate_of", None)  # "not analysed" again: a new data split warns about it
    write_json(curation_path(manifest.project_dir), data)
    return len(cleared)
