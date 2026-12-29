"""Filters of the image list by annotation, class, number of objects and object size, with facets (#901).

One filter object serves the gallery, the selection by filter and the viewer. It has five groups, combined
with AND; the values inside a group are combined with OR:

* ``annotated``: the state of the image, ``yes`` (annotated: labels marked complete, or reviewed with no
  objects), ``progress`` (shapes drawn in the annotator, not marked complete yet, #3671), ``no`` or ``pre``
  (a pre-annotation to review);
* ``classes``: class names; the image has at least one label of one of them;
* ``objects_min`` / ``objects_max``: the number of labels of the image, both ends included;
* ``size``: keys of :data:`AREA_BUCKETS` (``tiny``, ``small``, ``medium``,
  ``large``); the image has at least one box of one of these sizes (relative area, as the distributions
  count it). With classes picked too, the same box must have one of the classes and one of the sizes, as
  FiftyOne filters the objects (#3133);
* ``tags``: tags of the image itself (``Apply tag…``, kept in ``tags.json``); at least one of them.

:func:`facets` counts, for each group, the images per value among the images the *other* groups keep (as
FiftyOne ``count_values`` next to its filters): picking a value of one group never hides the other values of
that group; with classes and sizes picked, the classes count the boxes of the picked sizes and the sizes the
boxes of the picked classes. A classification image counts its first label only, as the distributions do.
"""

from __future__ import annotations

import threading
from collections import Counter, OrderedDict
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, field, replace

from activelabel.core.errors import CodedError
from activelabel.labels.model import AnnotationSet, Label, is_preannotation
from activelabel.labels.tasks import Task

ANNOTATED = ("yes", "progress", "no", "pre")  # "pre": a pre-annotation waits for review (#1806)
#: Buckets of the number of objects in an image: ``(key, first, last)``, ``last`` None = no limit.
COUNT_BUCKETS: tuple[tuple[str, int, int | None], ...] = (
    ("0", 0, 0),
    ("1", 1, 1),
    ("2-3", 2, 3),
    ("4-10", 4, 10),
    ("11+", 11, None),
)

#: Buckets of the area of a box relative to its image: ``(key, upper limit)``; a box is in the first bucket
#: whose limit is above its area, the last one has no limit. ``tiny`` is under 1% of the image, ``small``
#: under 5%, ``medium`` under 25% and ``large`` the rest.
AREA_BUCKETS: tuple[tuple[str, float | None], ...] = (
    ("tiny", 0.01),
    ("small", 0.05),
    ("medium", 0.25),
    ("large", None),
)

SIZES = tuple(key for key, _ in AREA_BUCKETS)
GROUPS = ("annotated", "classes", "objects", "size", "tags")


class FilterError(CodedError):
    """A filter value that is not known (the API answers a coded 400)."""


@dataclass(frozen=True)
class Facts:
    """What the filters look at in one image.

    Attributes:
        objects: Number of labels.
        classes: Class names of its labels.
        sizes: Size keys of its boxes.
        reviewed: In the annotations with no objects (confirmed empty), not just not annotated yet.
        pending: Number of pre-annotations waiting for review; while there is one, the image has no objects,
            classes nor sizes (a suggestion is not ground truth, #1806).
        tags: Tags of the image itself. Not set by :func:`facts_of` (the memo follows the labels and the tags
            change on their own): :func:`with_tags` adds them.
        boxes: ``(class, size key)`` of each box, so classes and sizes can be matched on the same box (#3133).
        drawing: In progress: shapes drawn in the annotator, not marked complete yet (#3671). Not set by
            :func:`facts_of` (it lives in ``in_progress.json``): :func:`with_drawing` adds it.
    """

    objects: int = 0
    classes: frozenset[str] = frozenset()
    sizes: frozenset[str] = frozenset()
    reviewed: bool = False
    pending: int = 0
    tags: frozenset[str] = frozenset()
    boxes: frozenset[tuple[str, str]] = frozenset()
    drawing: bool = False

    @property
    def status(self) -> str:
        """The value of :data:`ANNOTATED` the image has.

        Returns:
            ``pre`` with a pre-annotation to review, ``progress`` while it is in progress (#3671), ``yes``
            with objects or reviewed with none (#2720), else ``no``.
        """
        if self.pending:
            return "pre"
        if self.drawing:
            return "progress"
        return "yes" if self.objects or self.reviewed else "no"


@dataclass(frozen=True)
class ImageFilter:
    """The filter of the image list; an empty one keeps every image.

    Attributes:
        annotated: States of :data:`ANNOTATED` (any of them; none: no condition).
        classes: Class names (any of them).
        objects_min: Fewest labels, or None.
        objects_max: Most labels, or None.
        size: Size keys (any of them).
        tags: Tags of the image (any of them).
    """

    annotated: frozenset[str] = field(default_factory=frozenset)
    classes: frozenset[str] = field(default_factory=frozenset)
    objects_min: int | None = None
    objects_max: int | None = None
    size: frozenset[str] = field(default_factory=frozenset)
    tags: frozenset[str] = field(default_factory=frozenset)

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
            or self.tags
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
    tags: str = "",
) -> ImageFilter:
    """Build a filter from the query parameters of the image list.

    Args:
        annotated: Comma-separated states of :data:`ANNOTATED` (``yes``, ``progress``, ``no``, ``pre``).
        classes: Comma-separated class names.
        objects_min: Fewest labels (0 or more), or None.
        objects_max: Most labels (0 or more), or None.
        size: Comma-separated size keys.
        tags: Comma-separated tags of the image.

    Returns:
        The filter.

    Raises:
        FilterError: an unknown ``annotated`` or ``size`` value, or ``objects_min`` above ``objects_max``.
    """
    states = split_list(annotated)
    wrong = sorted(states - set(ANNOTATED))
    if wrong:
        raise FilterError(
            "image_filter_annotated",
            "annotated must be yes, progress, no or pre.",
            value=", ".join(wrong)[:40],
        )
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
    return ImageFilter(states, split_list(classes), objects_min, objects_max, sizes, split_list(tags))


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
        labels: Its labels (None: not in the annotations; an empty list: confirmed without objects).
        task: The task of the project; classification counts the first label only, regression has no
            classes nor sizes (its labels are values).

    Returns:
        The facts (only the pending count for an image with a pre-annotation to review).
    """
    pending = sum(1 for lb in labels or [] if is_preannotation(lb))
    if pending:
        return Facts(pending=pending)
    found = list(labels or [])
    reviewed = labels is not None and not found
    if task is Task.CLASSIFICATION:
        found = found[:1]
    if task is Task.REGRESSION:
        return Facts(objects=len(found), reviewed=reviewed)
    boxes = frozenset((lb.label, size) for lb in found if (size := size_of(lb)))
    classes = frozenset(lb.label for lb in found)
    return Facts(len(found), classes, frozenset(size for _, size in boxes), reviewed, boxes=boxes)


_MEMO_SIZE = 6  # projects whose facts are kept
_MEMO: OrderedDict[int, tuple[AnnotationSet, dict[str, Facts]]] = OrderedDict()
_MEMO_GUARD = threading.Lock()


def facts_memo(annotations: AnnotationSet) -> dict[str, Facts]:
    """The facts of the images of a shared, cached annotation set, kept while that set is the current one.

    ``load_annotations_readonly`` hands out the same object until the file changes, so the facts of an image
    are worked out once per version of the labels, not on every page of the image list (#1009). A new set
    starts with the facts of the images whose list of labels it shares with a set seen before (saving one
    image keeps the other lists, #1957), so a save works out the facts of that image only (#3646);
    :func:`facts_for` fills in the rest.

    Args:
        annotations: The shared set (never a copy that is being edited).

    Returns:
        Image id to its facts, for the images asked for so far.
    """
    with _MEMO_GUARD:
        hit = _MEMO.get(id(annotations))
        if hit and hit[0] is annotations:
            _MEMO.move_to_end(id(annotations))
            return hit[1]
        memo = _carried(annotations)
        _MEMO[id(annotations)] = (annotations, memo)  # the set is held, so its id is not given to another
        while len(_MEMO) > _MEMO_SIZE:
            _MEMO.popitem(last=False)
        return memo


def _carried(annotations: AnnotationSet) -> dict[str, Facts]:
    """The facts kept for earlier sets that still hold for a new one (call with ``_MEMO_GUARD`` held).

    Facts depend only on the list of labels and the task, and a shared set is never changed, so the facts of
    an image carry over when the new set holds the very same list object (or, for both, none). They come
    from the latest set of the same task that shares a list: the version saved just before.

    Args:
        annotations: The new shared set.

    Returns:
        Image id to its facts, for the images whose list is shared with that set.
    """
    labels_of = annotations.images
    for earlier, known in reversed(_MEMO.values()):
        if earlier.task is not annotations.task:
            continue
        before = earlier.images
        memo = {i: fact for i, fact in known.items() if labels_of.get(i) is before.get(i)}
        if len(memo) > sum(1 for i in memo if i not in labels_of):  # it shares a list: the same project
            return memo
    return {}


def facts_for(annotations: AnnotationSet | None, ids: Iterable[str]) -> dict[str, Facts]:
    """The facts of some images, from the memo of their annotation set (see :func:`facts_memo`).

    Args:
        annotations: The shared annotation set of the project, or None when it has no labels.
        ids: The images.

    Returns:
        Image id to its facts.
    """
    if annotations is None:
        return dict.fromkeys(ids, Facts())
    memo, labels_of, task = facts_memo(annotations), annotations.images, annotations.task
    out = {}
    for image_id in ids:
        found = memo.get(image_id)
        if found is None:
            found = memo[image_id] = facts_of(labels_of.get(image_id), task)
        out[image_id] = found
    return out


def with_tags(facts: Mapping[str, Facts], tags: Mapping[str, Sequence[str]]) -> dict[str, Facts]:
    """The facts with the tags of each image, so the filters and facets can count them.

    Args:
        facts: Facts of the images (from :func:`facts_for`; not changed).
        tags: Tags by image id (:func:`activelabel.images.tags.load_tags`).

    Returns:
        New facts for the same images, each with its ``tags`` (an image without tags keeps its facts: copying
        every one cost about half a second per list of 20,000 images, #3140).
    """
    out = dict(facts)
    for image_id, found in tags.items():
        fact = out.get(image_id)
        if fact is not None and found:
            out[image_id] = replace(fact, tags=frozenset(found))
    for image_id, fact in facts.items():
        if fact.tags and not tags.get(image_id):
            out[image_id] = replace(fact, tags=frozenset())
    return out


def with_drawing(facts: Mapping[str, Facts], drawing: Iterable[str]) -> dict[str, Facts]:
    """The facts with the images in progress marked, so the filters and facets count them apart (#3671).

    Args:
        facts: Facts of the images (from :func:`facts_for`; not changed).
        drawing: Ids of the images in progress
            (:func:`activelabel.labels.in_progress.in_progress_ids`).

    Returns:
        New facts for the same images; only the images in progress are copied.
    """
    out = dict(facts)
    for image_id in drawing:
        fact = out.get(image_id)
        if fact is not None and not fact.drawing:
            out[image_id] = replace(fact, drawing=True)
    return out


def _objects_keep(flt: ImageFilter, facts: Facts) -> bool:
    """Whether the number of objects of an image is in the range of the filter.

    An image not annotated yet has no objects but is in no range: "no objects" is confirmed empty (#1680).

    Args:
        flt: The filter.
        facts: The facts of the image.

    Returns:
        True when the filter has no range, or the image has a count in it.
    """
    low, high = flt.objects_min, flt.objects_max
    if low is None and high is None:
        return True
    if not facts.objects and not facts.reviewed:
        return False
    return (low is None or facts.objects >= low) and (high is None or facts.objects <= high)


def sizes_looked_at(flt: ImageFilter, facts: Facts) -> frozenset[str]:
    """The sizes the size group looks at in an image (#3133).

    Args:
        flt: The filter.
        facts: The facts of the image.

    Returns:
        The sizes of the boxes of the picked classes, or of every box when no class is picked.
    """
    if not flt.classes:
        return facts.sizes
    return frozenset(size for name, size in facts.boxes if name in flt.classes)


def classes_looked_at(flt: ImageFilter, facts: Facts) -> frozenset[str]:
    """The classes the classes group looks at in an image (#3133).

    Args:
        flt: The filter.
        facts: The facts of the image.

    Returns:
        The classes of the boxes of the picked sizes, or every class of the image when no size is picked.
    """
    if not flt.size:
        return facts.classes
    return frozenset(name for name, size in facts.boxes if size in flt.size)


def _rejected_by(flt: ImageFilter, facts: Facts) -> list[str]:
    """The groups of :data:`GROUPS` that leave an image out.

    Args:
        flt: The filter.
        facts: The facts of the image.

    Returns:
        The names of the groups whose values the image does not match, each group on its own (a picked class
        and a picked size found on different boxes is left to :func:`counted_groups`).
    """
    out = []
    if flt.annotated and facts.status not in flt.annotated:
        out.append("annotated")
    if flt.classes and not flt.classes & facts.classes:
        out.append("classes")
    if not _objects_keep(flt, facts):
        out.append("objects")
    if flt.size and not flt.size & facts.sizes:
        out.append("size")
    if flt.tags and not flt.tags & facts.tags:
        out.append("tags")
    return out


def keeps(flt: ImageFilter, facts: Facts, skip: str = "") -> bool:
    """Whether a filter keeps an image.

    Args:
        flt: The filter.
        facts: The facts of the image.
        skip: A group of :data:`GROUPS` to leave out (for its facet).

    Returns:
        True when every group (but ``skip``) keeps it. With classes and sizes picked, one box must match both
        (#3133); skipping one of the two groups, the other one looks at every box again.
    """
    if skip != "annotated" and flt.annotated and facts.status not in flt.annotated:
        return False
    if skip != "classes" and flt.classes:
        names = facts.classes if skip == "size" else classes_looked_at(flt, facts)
        if not flt.classes & names:
            return False
    if skip != "objects" and not _objects_keep(flt, facts):
        return False
    if skip != "size" and flt.size:
        sizes = facts.sizes if skip == "classes" else sizes_looked_at(flt, facts)
        if not flt.size & sizes:
            return False
    return skip == "tags" or not flt.tags or bool(flt.tags & facts.tags)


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


def counted_groups(flt: ImageFilter, facts: Facts) -> tuple[str, ...]:
    """The groups of :data:`GROUPS` whose facets count an image.

    Args:
        flt: The filter.
        facts: The facts of the image.

    Returns:
        Every group when the filter keeps the image; the one group that leaves it out; ``classes`` and
        ``size`` when a picked class and a picked size are only on different boxes (#3133); none when two
        groups leave it out.
    """
    if not flt.active:
        return GROUPS
    rejected = _rejected_by(flt, facts)
    if not rejected and flt.classes and flt.size and not flt.classes & classes_looked_at(flt, facts):
        return ("classes", "size")
    if len(rejected) > 1:
        return ()
    return tuple(rejected) or GROUPS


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
        ``{"annotated": {"yes", "progress", "no", "pre"}, "classes": {name: images},
        "objects": {bucket: images}, "size": {key: images}, "tags": {tag: images}}`` (``tags`` lists only
        the tags some image has). With classes picked, ``size`` counts the boxes of those classes; with sizes
        picked, ``classes`` counts the boxes of those sizes (#3133).
    """
    out: dict[str, Counter[str]] = {
        "annotated": Counter(dict.fromkeys(ANNOTATED, 0)),
        "classes": Counter(dict.fromkeys(classes, 0)),
        "objects": Counter({key: 0 for key, _, _ in COUNT_BUCKETS}),
        "size": Counter(dict.fromkeys(SIZES, 0)),
        "tags": Counter(),
    }
    empty = Facts()
    annotated, by_class, by_count, by_size = out["annotated"], out["classes"], out["objects"], out["size"]
    by_tag = out["tags"]
    for image_id in ids:
        fact = facts.get(image_id, empty)
        counted = counted_groups(flt, fact)  # left out by one group: only that group's facet counts it
        if "annotated" in counted:
            annotated[fact.status] += 1
        if "classes" in counted:
            for name in classes_looked_at(flt, fact):
                by_class[name] += 1
        if "objects" in counted:
            if fact.objects or fact.reviewed:  # an image not annotated yet is in no bucket (#1680)
                by_count[count_bucket(fact.objects)] += 1
        if "size" in counted:
            for key in sizes_looked_at(flt, fact):
                by_size[key] += 1
        if "tags" in counted:
            for tag in fact.tags:
                by_tag[tag] += 1
    return {group: dict(counts) for group, counts in out.items()}
