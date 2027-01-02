"""The result of a split: the plan with its statistics and warnings, and the strata of a regression."""

from __future__ import annotations

import hashlib
import json
from bisect import bisect_right
from collections import Counter
from collections.abc import Iterable
from dataclasses import dataclass, field
from typing import Any

from activelabel.datasets.options import MAX_KFOLD, PARTS, DatasetOptions, summary_options
from activelabel.labels.model import (
    BOX_INVALID,
    KEYPOINTS_COUNT_MISMATCH,
    MULTIPLE_CLASSES,
    NO_GEOMETRY,
    POLYGON_TOO_FEW_POINTS,
    Label,
    geometry_problem,
    validate_labels,
)
from activelabel.labels.tasks import Task

MIN_IMAGES = 5  # a part with fewer images gets a warning
DRIFT = 5.0  # percentage points between requested and real share that trigger a warning
VALUE_BINS = 5  # regression: the values of the first target are split into this many quantile bins...
VALUES_PER_BIN = 10  # ...at most: a bin has at least this many values (a few images make fewer bins)


def fingerprint(
    parts: dict[str, list[str]], folds: list[list[str]] | None, labels: dict[str, list[dict[str, Any]]]
) -> str:
    """SHA-256 of a canonical JSON of the parts, folds and labels.

    Args:
        parts: part name -> image ids.
        folds: image ids of each fold, or None without K-fold.
        labels: image id -> its labels as dicts.

    Returns:
        The hash as 64 hex digits.
    """
    canonical = json.dumps(
        {"parts": parts, "folds": folds, "labels": labels}, sort_keys=True, separators=(",", ":")
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


@dataclass
class Plan:
    """The outcome of a split, before it is saved."""

    options: DatasetOptions
    type: str
    classes: list[str]
    parts: dict[str, list[str]]
    folds: list[list[str]] | None
    labels: dict[str, list[dict[str, Any]]]
    stats: dict[str, Any]
    warnings: list[dict[str, Any]]
    duplicates_analysed: bool
    videos: list[dict[str, Any]] = field(default_factory=list)
    groups: int = 0
    foldable: int = 0  # groups left for folds; without K-fold counted only up to MAX_KFOLD
    leaks: dict[str, Any] = field(default_factory=dict)
    map_groups: int = 0
    keypoints: dict[str, Any] | None = None
    attributes: list[dict[str, Any]] = field(default_factory=list)
    inherit: dict[str, Any] | None = None
    excluded: list[str] | None = None  # the images excluded when the plan was made (#4534); None: not known
    _hash: str = field(default="", init=False, repr=False, compare=False)

    def empty_parts(self) -> list[str]:
        """Parts that were asked to have images (a share above 0) and have none (``fold`` for a fold).

        Returns:
            The names of those parts.
        """
        if self.folds is not None:
            empty = ["fold"] * any(not f for f in self.folds)
            return (["test"] if self.options.split["test"] > 0 and not self.parts["test"] else []) + empty
        return [p for p in PARTS if self.options.split[p] > 0 and not self.parts[p]]

    def max_kfold(self) -> int:
        """Largest K the images allow (at most 10): the groups left for the folds once the test part is taken.

        Below 2 K-fold is not possible.

        Returns:
            The number of folds the groups allow, at most 10.
        """
        return min(MAX_KFOLD, self.foldable)

    def sizes(self) -> dict[str, Any]:
        """Images per part (``{test, folds: [...]}`` with K-fold).

        Returns:
            The number of images of each part (or of the test part and of every fold).
        """
        if self.folds is not None:
            return {"test": len(self.parts["test"]), "folds": [len(f) for f in self.folds]}
        return {p: len(self.parts[p]) for p in PARTS}

    def fingerprint(self) -> str:
        """SHA-256 of the parts (or folds) and the labels.

        Returns:
            The hash as 64 hex digits, worked out once: the save asks it twice (#3274).
        """
        if not self._hash:
            self._hash = fingerprint(self.parts, self.folds, self.labels)
        return self._hash

    def preview(self) -> dict[str, Any]:
        """What the interface shows before saving.

        Returns:
            A JSON-ready dict with the type, options, sizes, stats, warnings, videos, empty parts,
            number of groups, the largest K-fold, the leak report (#609), the number of groups of the
            similarity map (0 without a map) and what came from the version it starts from (#975, or None).
        """
        return {
            "type": self.type,
            "options": summary_options(self.options.as_dict()),
            "sizes": self.sizes(),
            "stats": self.stats,
            "warnings": self.warnings,
            "duplicates_analysed": self.duplicates_analysed,
            "videos": self.videos,
            "empty_parts": self.empty_parts(),
            "groups": self.groups,
            "max_kfold": self.max_kfold(),
            "leaks": self.leaks,
            "map_groups": self.map_groups,
            "inherit": self.inherit,
        }


def part_stats(ids: list[str], labels: dict[str, list[Label]]) -> dict[str, Any]:
    """Counts of one part: images, images without labels and objects per class.

    Args:
        ids: image ids of the part.
        labels: image id -> its usable labels.

    Returns:
        ``{"images": n, "background": n, "objects": {class: n}}`` with the classes sorted.
    """
    objects: Counter[str] = Counter()
    background = 0
    for image_id in ids:
        found = labels.get(image_id) or []
        background += not found
        objects.update(lb.label for lb in found)
    return {"images": len(ids), "background": background, "objects": dict(sorted(objects.items()))}


def slot_warnings(
    key: dict[str, Any],
    ids: list[str],
    fraction: float,
    total: int,
    biggest: tuple[int, str],
    classes: list[str],
    labels: dict[str, list[Label]],
    available: Counter[str],
    wanted: int,
    groups: Counter[str] | None = None,
) -> list[dict[str, Any]]:
    """Warnings of one part: a part with a share above 0 is expected to have images and every class.

    A ``class_missing`` warning says how many images of the whole split have the class (``available``),
    in how many groups (``groups``, when known), how many parts are asked for (``parts``) and whether it
    could have been in every part (``avoidable``: at least one image and one group per wanted part; a group
    never splits, so a class in 4 groups misses at least 2 of 6 parts with any seed, #1935).

    Args:
        key: Where the part is (``{part}`` or ``{part: "fold", fold}``), copied into each warning.
        ids: The image ids of the part.
        fraction: The share asked for this part (0 to 1).
        total: Images in the whole split.
        biggest: Size and cause of the largest group of images that must stay together.
        classes: The classes found in the split.
        labels: The usable labels per image id.
        available: Images of the whole split that have each class.
        wanted: Number of parts asked to have images.
        groups: Groups of images that must stay together that have each class (``None``: not known).

    Returns:
        The warnings of the part.
    """
    if fraction <= 0 or not total:
        return []
    out: list[dict[str, Any]] = []
    present = {lb.label for i in ids for lb in labels.get(i) or []}
    out += [
        {
            "code": "class_missing",
            **key,
            "class": c,
            "available": available[c],
            "parts": wanted,
            **({} if groups is None else {"groups": groups[c]}),
            "avoidable": available[c] >= wanted and (groups is None or groups[c] >= wanted),
        }
        for c in classes
        if c not in present
    ]
    if len(ids) < MIN_IMAGES:
        out.append({"code": "few_images", **key, "images": len(ids)})
    target = total * fraction
    real = 100.0 * len(ids) / total
    drifted = abs(real - 100.0 * fraction) > DRIFT
    size, cause = biggest
    if size > max(1, target) and drifted:  # a big group only matters when it moved the proportions
        out.append(
            {"code": "group_too_big", **key, "images": size, "target": round(target, 1), "cause": cause}
        )
    if drifted:
        out.append(
            {"code": "ratio_drift", **key, "expected": round(100.0 * fraction, 1), "actual": round(real, 1)}
        )
    return out


def common_count(sizes: Iterable[int]) -> int | None:
    """The most frequent of the numbers of points of pose labels (None when there are none).

    Args:
        sizes: the number of points of each pose label (0 = no points, not counted).

    Returns:
        The most frequent non-zero number, or None when there is none.
    """
    found = Counter(n for n in sizes if n)
    return found.most_common(1)[0][0] if found else None


def value_bins(values: dict[str, float], count: int = VALUE_BINS) -> dict[str, int]:
    """The quantile bin of each value: ``count`` bins with about as many values each.

    There are fewer bins when there are fewer distinct values, or fewer than :data:`VALUES_PER_BIN` values per
    bin (each bin is spread over the parts like a class, so tiny bins would pull the proportions away from the
    ones asked for); equal values always share a bin.

    Args:
        values: image id -> value.
        count: how many bins at most.

    Returns:
        image id -> bin number, from 0 (smallest values).
    """
    ordered = sorted(values.values())
    bins = min(count, len(set(ordered)), len(ordered) // VALUES_PER_BIN)
    if bins <= 1:
        return dict.fromkeys(values, 0)
    edges = [ordered[len(ordered) * k // bins] for k in range(1, bins)]
    return {image_id: bisect_right(edges, value) for image_id, value in values.items()}


def regression_strata(
    labels: dict[str, list[Label]], targets: list[str]
) -> tuple[dict[str, set[str]], list[dict[str, Any]]]:
    """What the split balances in a regression project: the bin of the value of the first target.

    The first target of the project with values is cut into up to :data:`VALUE_BINS` quantile bins
    (:func:`value_bins`); each image gets the stratum ``"<target> #<bin>"``, so every part receives low,
    middle and high values like the classes of the other types. An image without a value of that target
    has no stratum. A target whose values are all the same is reported (``target_constant``): a model
    cannot learn anything from it.

    Args:
        labels: image id -> its usable labels (one value per target).
        targets: the targets of the project, in order (values of other targets come after them).

    Returns:
        image id -> its strata, and the warnings.
    """
    per_target: dict[str, dict[str, float]] = {}
    for image_id, items in labels.items():
        for lb in items:
            if lb.value is not None:
                per_target.setdefault(lb.label, {})[image_id] = float(lb.value)
    order = [t for t in targets if t in per_target] + [t for t in per_target if t not in targets]
    warnings = [
        {"code": "target_constant", "target": t, "value": next(iter(per_target[t].values()))}
        for t in order
        if len(set(per_target[t].values())) == 1
    ]
    strata: dict[str, set[str]] = {i: set() for i in labels}
    if order:
        first = order[0]
        for image_id, number in value_bins(per_target[first]).items():
            strata[image_id] = {f"{first} #{number}"}
    return strata, warnings


def usable_items(task: Task, items: list[Label], keypoints: int | None) -> list[Label]:
    """The labels of one image a task can train on (the per-image rule of :func:`usable_labels`).

    Args:
        task: the kind of task (project type).
        items: the labels of the image.
        keypoints: points a pose must have (None: no rule on the count).

    Returns:
        The usable labels: with the shape the task needs, only the first for classification, the first
        value of each target for regression.
    """
    good = [lb for lb in items if geometry_problem(task, lb, keypoints) is None]
    if task is Task.CLASSIFICATION:
        return good[:1]
    if task is Task.REGRESSION:
        return [lb for n, lb in enumerate(good) if all(o.label != lb.label for o in good[:n])]
    return good


def usable_labels(
    task: Task, labels: dict[str, list[Label]], keypoints: int | None = None
) -> tuple[dict[str, list[Label]], dict[str, Any]]:
    """Keep the labels a task can train on (see :func:`activelabel.labels.model.geometry_problem`).

    Labels without the shape the task needs, with a polygon of fewer than 3 points, with an invalid
    box or (pose) with another number of points than most are dropped; a classification image keeps
    only its first label (the class training uses), a regression image the first value of each target.
    Images left without labels are not in the result.

    Args:
        task: the kind of task (project type) that sets the shape a label needs.
        labels: image id -> its labels.
        keypoints: points a pose must have (the project's named points, #992); None takes the most common
            count among the labels.

    Returns:
        The usable labels per image and ``{"unusable": labels dropped, "keypoints": expected number of
        points or None, "warnings": [...]}`` with one warning per problem
        (``labels_without_geometry``, ``keypoints_count_mismatch``, ``multiple_classes``) giving ``count`` and
        up to 5 ``examples`` (image ids).
    """
    expected = keypoints or (
        common_count(len(lb.keypoints or []) for items in labels.values() for lb in items)
        if task is Task.KEYPOINTS
        else None
    )
    check = validate_labels(task, labels, None, expected)
    kept: dict[str, list[Label]] = {}
    for image_id, items in labels.items():
        good = usable_items(task, items, expected)
        if good:
            kept[image_id] = good
    shape = (NO_GEOMETRY, BOX_INVALID, POLYGON_TOO_FEW_POINTS)
    warnings: list[dict[str, Any]] = []
    missing = sum(check.counts[p] for p in shape)
    if missing:
        examples = [i for p in shape for i in check.examples.get(p, [])][:5]
        warnings.append({"code": "labels_without_geometry", "count": missing, "examples": examples})
    if check.counts[KEYPOINTS_COUNT_MISMATCH]:
        warnings.append(
            {
                "code": "keypoints_count_mismatch",
                "count": check.counts[KEYPOINTS_COUNT_MISMATCH],
                "examples": check.examples.get(KEYPOINTS_COUNT_MISMATCH, []),
                "expected": expected,
            }
        )
    if check.counts[MULTIPLE_CLASSES]:
        warnings.append(
            {
                "code": "multiple_classes",
                "count": check.counts[MULTIPLE_CLASSES],
                "examples": check.examples.get(MULTIPLE_CLASSES, []),
            }
        )
    unusable = missing + check.counts[KEYPOINTS_COUNT_MISMATCH]
    return kept, {"unusable": unusable, "keypoints": expected, "warnings": warnings}
