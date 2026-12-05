"""Filters of the image list by annotation, class, number of objects and object size, with facets (#901).

One filter object serves the gallery, the selection by filter and the viewer. It has four groups, combined
with AND; the values inside a group are combined with OR:

* ``annotated``: ``yes`` (the image has at least one label) or ``no``;
* ``classes``: class names; the image has at least one label of one of them;
* ``objects_min`` / ``objects_max``: the number of labels of the image, both ends included;
* ``size``: keys of :data:`activelabel.curation.distributions.AREA_BUCKETS` (``tiny``, ``small``, ``medium``,
  ``large``); the image has at least one box of one of these sizes (relative area, as the distributions
  count it).

:func:`facets` counts, for each group, the images per value among the images the *other* groups keep (as
FiftyOne ``count_values`` next to its filters): picking a value of one group never hides the other values of
that group. A classification image counts its first label only, as the distributions do.
"""

from __future__ import annotations

from collections import Counter
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, field

from activelabel.curation.distributions import AREA_BUCKETS, COUNT_BUCKETS
from activelabel.errors import CodedError
from activelabel.labels import Label
from activelabel.tasks import Task

ANNOTATED = ("yes", "no")
SIZES = tuple(key for key, _ in AREA_BUCKETS)
GROUPS = ("annotated", "classes", "objects", "size")


class FilterError(CodedError):
    """A filter value that is not known (the API answers a coded 400)."""


@dataclass(frozen=True)
class Facts:
    """What the filters look at in one image.

    Attributes:
        objects: Number of labels.
        classes: Class names of its labels.
        sizes: Size keys of its boxes.
    """

    objects: int = 0
    classes: frozenset[str] = frozenset()
    sizes: frozenset[str] = frozenset()


@dataclass(frozen=True)
class ImageFilter:
    """The filter of the image list; an empty one keeps every image.

    Attributes:
        annotated: ``yes``, ``no`` or None (no condition).
        classes: Class names (any of them).
        objects_min: Fewest labels, or None.
        objects_max: Most labels, or None.
        size: Size keys (any of them).
    """

    annotated: str | None = None
    classes: frozenset[str] = field(default_factory=frozenset)
    objects_min: int | None = None
    objects_max: int | None = None
    size: frozenset[str] = field(default_factory=frozenset)

    @property
    def active(self) -> bool:
        """Whether any group has a condition.

        Returns:
            True when the filter can leave an image out.
        """
        return bool(
            self.annotated
            or self.classes
            or self.size
            or self.objects_min is not None
            or self.objects_max is not None
        )


def split_list(text: str) -> frozenset[str]:
    """The values of a comma-separated parameter.

    Args:
        text: ``a,b,c`` (spaces around the values are dropped; empty values ignored).

    Returns:
        The values.
    """
    return frozenset(part.strip() for part in text.split(",") if part.strip())


def parse(
    annotated: str = "",
    classes: str = "",
    objects_min: int | None = None,
    objects_max: int | None = None,
    size: str = "",
) -> ImageFilter:
    """Build a filter from the query parameters of the image list.

    Args:
        annotated: ``yes``, ``no`` or empty.
        classes: Comma-separated class names.
        objects_min: Fewest labels (0 or more), or None.
        objects_max: Most labels (0 or more), or None.
        size: Comma-separated size keys.

    Returns:
        The filter.

    Raises:
        FilterError: an unknown ``annotated`` or ``size`` value, or ``objects_min`` above ``objects_max``.
    """
    if annotated and annotated not in ANNOTATED:
        raise FilterError("image_filter_annotated", "annotated must be yes or no.", value=annotated[:40])
    sizes = split_list(size)
    unknown = sorted(sizes - set(SIZES))
    if unknown:
        raise FilterError(
            "image_filter_size",
            f"Unknown object size {', '.join(unknown)}: use {', '.join(SIZES)}.",
            value=", ".join(unknown)[:80],
            sizes=", ".join(SIZES),
        )
    if objects_min is not None and objects_max is not None and objects_min > objects_max:
        raise FilterError(
            "image_filter_range", "objects_min is above objects_max.", min=objects_min, max=objects_max
        )
    return ImageFilter(annotated or None, split_list(classes), objects_min, objects_max, sizes)


def size_of(label: Label) -> str | None:
    """The size key of a label's box.

    Args:
        label: The label.

    Returns:
        The key of :data:`AREA_BUCKETS` its relative area falls in, or None without a box.
    """
    if not label.bbox or len(label.bbox) < 4:
        return None
    area = max(0.0, label.bbox[2]) * max(0.0, label.bbox[3])
    for key, below in AREA_BUCKETS:
        if below is None or area < below:
            return key
    return None  # unreachable: the last bucket has no limit


def facts_of(labels: Sequence[Label] | None, task: Task | None) -> Facts:
    """The facts of one image.

    Args:
        labels: Its labels (None or empty: not annotated).
        task: The task of the project; classification counts the first label only, regression has no
            classes nor sizes (its labels are values).

    Returns:
        The facts.
    """
    found = list(labels or [])
    if task is Task.CLASSIFICATION:
        found = found[:1]
    if task is Task.REGRESSION:
        return Facts(objects=len(found))
    sizes = {size_of(lb) for lb in found}
    return Facts(len(found), frozenset(lb.label for lb in found), frozenset(s for s in sizes if s))


def keeps(flt: ImageFilter, facts: Facts, skip: str = "") -> bool:
    """Whether a filter keeps an image.

    Args:
        flt: The filter.
        facts: The facts of the image.
        skip: A group of :data:`GROUPS` to leave out (for its facet).

    Returns:
        True when every group (but ``skip``) keeps it.
    """
    if skip != "annotated" and flt.annotated and (facts.objects > 0) != (flt.annotated == "yes"):
        return False
    if skip != "classes" and flt.classes and not flt.classes & facts.classes:
        return False
    if skip != "objects":
        if flt.objects_min is not None and facts.objects < flt.objects_min:
            return False
        if flt.objects_max is not None and facts.objects > flt.objects_max:
            return False
    return skip == "size" or not flt.size or bool(flt.size & facts.sizes)


def count_bucket(objects: int) -> str:
    """The key of :data:`COUNT_BUCKETS` a number of objects falls in.

    Args:
        objects: Number of labels of an image.

    Returns:
        The bucket key (``0``, ``1``, ``2-3``, ``4-10``, ``11+``).
    """
    for key, low, high in COUNT_BUCKETS:
        if objects >= low and (high is None or objects <= high):
            return key
    return COUNT_BUCKETS[-1][0]  # unreachable: the last bucket has no limit


def facets(
    flt: ImageFilter, facts: Mapping[str, Facts], ids: Iterable[str], classes: Sequence[str] = ()
) -> dict[str, dict[str, int]]:
    """Images per value of each group, among the images the other groups keep.

    Args:
        flt: The filter.
        facts: Facts of every image by id.
        ids: The images the other filters of the list (status, task, dataset...) keep.
        classes: Classes of the project, listed even with no image.

    Returns:
        ``{"annotated": {"yes", "no"}, "classes": {name: images}, "objects": {bucket: images},
        "size": {key: images}}``.
    """
    out: dict[str, Counter[str]] = {
        "annotated": Counter(dict.fromkeys(ANNOTATED, 0)),
        "classes": Counter(dict.fromkeys(classes, 0)),
        "objects": Counter({key: 0 for key, _, _ in COUNT_BUCKETS}),
        "size": Counter(dict.fromkeys(SIZES, 0)),
    }
    empty = Facts()
    for image_id in ids:
        fact = facts.get(image_id, empty)
        if keeps(flt, fact, "annotated"):
            out["annotated"]["yes" if fact.objects else "no"] += 1
        if keeps(flt, fact, "classes"):
            out["classes"].update(fact.classes)
        if keeps(flt, fact, "objects"):
            out["objects"][count_bucket(fact.objects)] += 1
        if keeps(flt, fact, "size"):
            out["size"].update(fact.sizes)
    return {group: dict(counts) for group, counts in out.items()}
