"""The project's ``curation.json``: issue names, thresholds, the near-duplicate map and the kept images.

``<project>/curation.json`` holds ``{"thresholds": {...overrides...}, "duplicate_of": {id: id},
"label_conflicts": {id: id}, "kept_by_hand": [id, ...],
"reviewed": {id: [issue, ...]}}``. :mod:`activelabel.curation.checks.issues` writes it when it flags the
images; the data split, the active learning and the FiftyOne views read it from here, below the curation.
``ImageRecord`` has no field for the image a duplicate repeats, so that map lives in this file. It holds
every image of a near-duplicate group, chained ones included, because a data split keeps the whole group in
one part; the images suggested for exclusion are those of the map flagged ``near_duplicate``
(:func:`flagged_duplicates`, what FiftyOne shows).
"""

from __future__ import annotations

import math
import threading
from collections.abc import Collection, Iterable, Iterator, Mapping
from dataclasses import asdict, dataclass
from functools import partial
from pathlib import Path
from typing import Any

import numpy as np

from activelabel.core.constants import ACTIVE
from activelabel.core.errors import CodedError
from activelabel.core.storage import json_object_lock, read_json, update_json_object
from activelabel.images.manifest import ImageRecord
from activelabel.images.similarity_index import PAIR_LIMIT

DARK, BRIGHT, LOW_CONTRAST, BLURRY = "dark", "bright", "low_contrast", "blurry"


SMALL, ODD_ASPECT, GRAYSCALE, NEAR_DUPLICATE = "small", "odd_aspect", "grayscale", "near_duplicate"


#: The stored file is gone or is not the imported one any more (#620): found by :func:`flag_files`.
FILE_MISSING, FILE_CHANGED = "file_missing", "file_changed"


FILE_ISSUES = (FILE_MISSING, FILE_CHANGED)


ISSUES = (DARK, BRIGHT, LOW_CONTRAST, BLURRY, SMALL, ODD_ASPECT, GRAYSCALE, NEAR_DUPLICATE, *FILE_ISSUES)


#: Checks that describe an image rather than find a problem in it (#1735): they are filters, but they do not
#: count as problems (an industrial dataset in grayscale is not a dataset of problems).
INFORMATIVE = frozenset({SMALL, ODD_ASPECT, GRAYSCALE})


#: The pseudo-filter of the visually identical copies: near duplicates with the kept image's perceptual hash.
EXACT_DUPLICATE = "exact_duplicate"


def has_problem(issues: list[str]) -> bool:
    """Whether some issue of an image is a problem, not only an informative check (see :data:`INFORMATIVE`).

    Args:
        issues: The issues of the image.

    Returns:
        True when at least one issue is not informative.
    """
    return any(issue not in INFORMATIVE for issue in issues)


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
    min_side: int = 64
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


#: The step of the arrows of each limit field (a limit with no entry moves by 1).
STEPS: dict[str, float] = {"blur_relative": 0.05, "max_aspect": 0.1, "embedding_distance": 0.01}


def limit_ranges() -> dict[str, dict[str, Any]]:
    """The range of every limit, for the fields of the form (the same table the server checks against).

    Returns:
        ``{name: {"min", "max", "step", "whole"}}`` for each limit in ``LIMITS``.
    """
    return {
        name: {"min": low, "max": high, "step": STEPS.get(name, 1), "whole": name in WHOLE}
        for name, (low, high) in LIMITS.items()
    }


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


def locked(project_dir: Path) -> threading.RLock:
    """The lock of ``curation.json``, for a change computed from what the file holds (read, change, save).

    Every writer of the file holds it (:func:`update_curation`), so an analysis saving the duplicate map and
    a person keeping an image at the same time both stay in the file.

    Args:
        project_dir: folder of the project.

    Returns:
        The reentrant lock of the file: :func:`update_curation` can be called while holding it.
    """
    return json_object_lock(curation_path(project_dir))


def _merged(data: dict[str, Any], updates: Mapping[str, Any], dropped: Collection[str]) -> dict[str, Any]:
    """The content of ``curation.json`` with some entries set and others taken out.

    Args:
        data: what the file holds.
        updates: the entries to set.
        dropped: the keys to take out.

    Returns:
        The new content (the other entries as they were).
    """
    return {**{k: v for k, v in data.items() if k not in dropped}, **updates}


def update_curation(project_dir: Path, updates: Mapping[str, Any], dropped: Collection[str] = ()) -> None:
    """Set and take out entries of ``curation.json`` under its lock, keeping the entries of other writers.

    Args:
        project_dir: folder of the project.
        updates: the entries to set (``thresholds``, ``duplicate_of``...).
        dropped: the keys to take out.
    """
    update_json_object(curation_path(project_dir), partial(_merged, updates=updates, dropped=dropped))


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
    default = asdict(Thresholds())
    changed = {k: v for k, v in asdict(thresholds).items() if v != default[k]}
    update_curation(project_dir, {"thresholds": changed})


def load_duplicate_of(project_dir: Path) -> dict[str, str]:
    """``{duplicate id: id of the image it repeats}`` from the last :func:`flag_issues` run.

    Args:
        project_dir: folder of the project.

    Returns:
        The map (empty when the images were never analyzed).
    """
    return dict(read_json(curation_path(project_dir), {}).get("duplicate_of", {}))


def flagged_duplicates(duplicate_of: dict[str, str], issues_of: Mapping[str, list[str]]) -> dict[str, str]:
    """The part of the duplicate map whose images are flagged ``near_duplicate`` (#910).

    :func:`flag_issues` saves the whole chained group in ``duplicate_of`` (for the data split) but flags only
    the images close to the kept one. FiftyOne's ``duplicate_of`` field and *near duplicates* view use this
    part, so the far end of a chain is not shown as a duplicate it was never suggested as. It is derived from
    the flags, so projects analyzed before need no new analysis.

    Args:
        duplicate_of: duplicate image id -> id of the image it repeats (:func:`load_duplicate_of`).
        issues_of: the issues of each image id.

    Returns:
        The entries of ``duplicate_of`` whose image has ``near_duplicate``.
    """
    return {i: kept for i, kept in duplicate_of.items() if NEAR_DUPLICATE in issues_of.get(i, ())}


def exact_copies(duplicate_of: dict[str, str], records: Iterable[ImageRecord]) -> set[str]:
    """The near duplicates that are visually identical to the image kept: the same perceptual hash (#1735).

    A resized or re-compressed copy has the same hash, so it counts (#1937: the interface calls them visually
    identical copies, not exact ones; byte-for-byte copies are left out on import). Every such copy is a near
    duplicate, so the two counts never contradict each other.

    Args:
        duplicate_of: duplicate image id -> id of the image it repeats (:func:`load_duplicate_of`).
        records: the active images.

    Returns:
        The ids of the active images flagged ``near_duplicate`` whose hash equals the kept image's.
    """
    by_id = {r.id: r for r in records}
    return {
        i
        for i, kept in duplicate_of.items()
        if i in by_id
        and kept in by_id
        and NEAR_DUPLICATE in by_id[i].issues
        and by_id[i].phash
        and by_id[i].phash == by_id[kept].phash
    }


def save_duplicate_of(
    project_dir: Path, duplicate_of: dict[str, str], label_conflicts: dict[str, str] | None = None
) -> None:
    """Save the duplicate map in ``curation.json`` (keeps the thresholds).

    Args:
        project_dir: folder of the project.
        duplicate_of: duplicate image id -> id of the image it repeats.
        label_conflicts: near-duplicate image id -> id of the image it repeats, for the pairs whose reviewed
            classes differ (#3633); None leaves the saved ones as they are.
    """
    updates: dict[str, Any] = {"duplicate_of": duplicate_of}
    if label_conflicts is not None:
        updates["label_conflicts"] = label_conflicts
    update_curation(project_dir, updates)


def load_label_conflicts(project_dir: Path) -> dict[str, str]:
    """The near-duplicate pairs whose reviewed classes differed at the last analysis (#3633).

    Two images that are almost the same picture with different classes are not suggested as a copy to leave
    out: one of the two labels is probably wrong, so the label check lists them.

    Args:
        project_dir: folder of the project.

    Returns:
        ``{image id: id of the image it repeats}`` (empty when the images were never analyzed).
    """
    found = read_json(curation_path(project_dir), {}).get("label_conflicts", {})
    return {str(k): str(v) for k, v in found.items()} if isinstance(found, dict) else {}


def load_kept_by_hand(project_dir: Path) -> list[str]:
    """The images a person chose to keep in their duplicate group, oldest choice first.

    Args:
        project_dir: folder of the project.

    Returns:
        The image ids (empty when nobody chose).
    """
    saved = read_json(curation_path(project_dir), {}).get("kept_by_hand", [])
    return [str(i) for i in saved] if isinstance(saved, list) else []


def load_reviewed(project_dir: Path) -> dict[str, list[str]]:
    """The flagged images a person decided to keep, with the problems they had then (#2939).

    Args:
        project_dir: folder of the project.

    Returns:
        image id -> the problems it was flagged with when kept (empty when nobody kept one).
    """
    saved = read_json(curation_path(project_dir), {}).get("reviewed", {})
    if not isinstance(saved, dict):
        return {}
    return {str(i): [str(x) for x in found] for i, found in saved.items() if isinstance(found, list)}


def save_reviewed(project_dir: Path, reviewed: dict[str, list[str]]) -> None:
    """Save the kept images in ``curation.json`` (keeps the rest of the file).

    Args:
        project_dir: folder of the project.
        reviewed: image id -> its problems when kept; an empty map removes the key.
    """
    if reviewed:
        update_curation(project_dir, {"reviewed": reviewed})
    else:
        update_curation(project_dir, {}, dropped=("reviewed",))


def to_keep(
    records: Iterable[ImageRecord], reviewed: Mapping[str, list[str]], ids: Collection[str]
) -> dict[str, list[str]]:
    """The images of ``ids`` that "Keep" would keep, with their problems (#2939, #4574).

    Args:
        records: the images of the project.
        reviewed: the kept images (:func:`load_reviewed`).
        ids: the images asked.

    Returns:
        image id -> its problems, for each active image of ``ids`` with a problem not kept as it is now.
    """
    wanted = set(ids)
    found: dict[str, list[str]] = {}
    for record in records:
        if record.id not in wanted or record.status != ACTIVE:
            continue
        problems = [i for i in record.issues if i not in INFORMATIVE]
        if problems and reviewed.get(record.id) != problems:
            found[record.id] = problems
    return found


def open_issues(record: ImageRecord, reviewed: Mapping[str, list[str]]) -> list[str]:
    """The issues of an image that still count: a problem kept by a person does not, a new one does.

    Args:
        record: the image.
        reviewed: the kept images (:func:`load_reviewed`).

    Returns:
        Its issues without the problems it was kept with; informative checks always stay.
    """
    kept = reviewed.get(record.id)
    return [i for i in record.issues if not kept or i in INFORMATIVE or i not in kept]


def has_open_problem(record: ImageRecord, reviewed: Mapping[str, list[str]]) -> bool:
    """``has_problem(open_issues(record, reviewed))`` without building the list (it runs once per image).

    Args:
        record: the image.
        reviewed: the kept images (:func:`load_reviewed`).

    Returns:
        True when an issue of the image is a problem a person did not keep.
    """
    if not record.issues:
        return False
    kept = reviewed.get(record.id)
    return any(i not in INFORMATIVE and (not kept or i not in kept) for i in record.issues)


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
