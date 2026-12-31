"""Summary of one cluster of the similarity map (#1289), or of a group drawn on it (#1290).

Its size, its annotations and a few of its images; a drawn group also says which clusters its images
come from.

Worked out from the saved map (``points``: ids, 2-D positions and groups) and the annotations, over the active
images only. The mix of classes counts images in a classification project (one class each) and objects in the
others; a regression project gives the minimum, mean and maximum of each target instead. The typical image is
the one the map saved for the cluster while it stays active, else the active image closest to the center of
the cluster on the map (the same rule finds one for the images without a cluster).
"""

from __future__ import annotations

import math
import threading
from collections import Counter
from dataclasses import dataclass
from typing import Any

from activelabel.images.similarity_index import NOISE
from activelabel.labels.model import AnnotationSet, Label, image_values
from activelabel.labels.tasks import Task
from activelabel.preannotate.run import annotated_ids, image_state

MIX_ROWS = 5  # classes shown by name; the rest add up to "others"
SAMPLE = 6  # images of the strip of the summary
CACHE_SIZE = 64  # summaries kept (a few clusters of a few projects)

#: Summaries already worked out: (project, points_version, cluster, active images) to the annotations they
#: read, a hash of the active ids and the summary. A new map, a regrouping, a change of the images or of the
#: annotations misses it. The ids themselves are not kept: 64 copies of 100,000 ids would stay in memory.
_cache: dict[tuple[str, str, int, int], tuple[AnnotationSet | None, int, dict[str, Any]]] = {}
_cache_lock = threading.Lock()  # requests run in a thread pool


@dataclass(frozen=True)
class Members:
    """The active images of one cluster, in the order of the map.

    Attributes:
        ids: Their ids.
        xy: Their positions on the map.
    """

    ids: list[str]
    xy: list[tuple[float, float]]


def members(data: dict[str, Any], group: int, active: set[str]) -> Members:
    """The active images of a cluster of the map.

    Args:
        data: The saved state of the map (with ``points``).
        group: The cluster (``-1``: the images without one).
        active: Ids of the active images.

    Returns:
        Their ids and positions (empty for a cluster that is not on the map).
    """
    points = data.get("points") or {}
    rows = zip(points.get("ids") or [], points.get("xy") or [], points.get("group") or [], strict=False)
    found = [(str(i), (float(p[0]), float(p[1]))) for i, p, g in rows if int(g) == group and str(i) in active]
    return Members([i for i, _ in found], [p for _, p in found])


def typical_image(data: dict[str, Any], group: int, found: Members) -> str | None:
    """The image that stands for a cluster.

    Args:
        data: The saved state of the map (with ``groups``).
        group: The cluster.
        found: Its active images.

    Returns:
        The typical image saved for the cluster while it is one of ``found``, else the image of ``found``
        closest to their center on the map; None without images.
    """
    if not found.ids:
        return None
    saved = next((g.get("typical") for g in data.get("groups") or [] if g.get("group") == group), None)
    if saved in found.ids:
        return str(saved)
    return central(found)


def central(found: Members) -> str | None:
    """The image closest to the center of some images on the map.

    Args:
        found: The images and their positions.

    Returns:
        Its id; None without images.
    """
    if not found.ids:
        return None
    cx = sum(x for x, _ in found.xy) / len(found.xy)
    cy = sum(y for _, y in found.xy) / len(found.xy)
    closest = min(
        range(len(found.ids)), key=lambda k: (found.xy[k][0] - cx) ** 2 + (found.xy[k][1] - cy) ** 2
    )
    return found.ids[closest]


def sample_ids(ids: list[str], typical: str | None) -> list[str]:
    """A few images spread over a cluster, apart from the typical one.

    Args:
        ids: The images of the cluster, in the order of the map.
        typical: The typical image (left out).

    Returns:
        Up to ``SAMPLE`` ids taken at even steps.
    """
    rest = [i for i in ids if i != typical]
    step = max(1, len(rest) // SAMPLE)
    return rest[::step][:SAMPLE]


def annotated_labels(images: dict[str, list[Label]], ids: list[str]) -> dict[str, list[Label]]:
    """The labels of the annotated images among ``ids``: what "annotated" means on every screen (#2720).

    An image a person reviewed and found empty is annotated, with no labels; an image with a pre-annotation
    still waiting for review is not, even when some of its labels were accepted (#1806).

    Args:
        images: Labels per image id (``AnnotationSet.images``).
        ids: The images to look at.

    Returns:
        image id -> its labels, only for the annotated images.
    """
    return {i: images[i] for i in annotated_ids(images, ids)}


def class_counts(task: Task, labels: dict[str, list[Label]], ids: list[str]) -> Counter[str]:
    """How many images (classification) or objects (the other types) of each class a cluster has.

    Args:
        task: The task of the project.
        labels: The labels of the annotated images of the cluster (see :func:`annotated_labels`).
        ids: The images of the cluster.

    Returns:
        The count of each class.
    """
    counts: Counter[str] = Counter()
    for image_id in ids:
        names = [lb.label for lb in labels.get(image_id, [])]
        counts.update(set(names) if task is Task.CLASSIFICATION else names)
    return counts


def mix_bits(counts: Counter[str]) -> float | None:
    """How mixed the classes of a cluster are: the entropy of their shares, in bits (#1412).

    Args:
        counts: The count of each class (see :func:`class_counts`).

    Returns:
        0 for one class, 1 for two classes in equal parts, more with more classes; None without any label.
    """
    total = sum(counts.values())
    if not total:
        return None
    return max(0.0, -sum(n / total * math.log2(n / total) for n in counts.values()))


def top_class(counts: Counter[str]) -> dict[str, Any] | None:
    """The dominant class of a cluster and its share of the classes counted (#1740).

    Args:
        counts: The count of each class (see :func:`class_counts`).

    Returns:
        ``{"name", "share"}`` (a tie goes to the first name in alphabetical order); None without a class.
    """
    total = sum(counts.values())
    if not total:
        return None
    name, n = min(counts.items(), key=lambda kv: (-kv[1], kv[0]))
    return {"name": name, "share": n / total}


def class_mix(task: Task, labels: dict[str, list[Label]], ids: list[str]) -> dict[str, Any]:
    """The share of each class in a cluster, the most frequent first.

    Every share is a fraction (0 to 1) of a count of one unit. A classification counts images: the classes,
    the images not annotated and the ones annotated with nothing share one base, the images. The other types
    count objects: the classes are fractions of the objects, and ``unlabelled`` and ``empty`` fractions of the
    images (an image without an object is not an object, #1744).

    Args:
        task: The task of the project (classification counts images, the other types count objects).
        labels: The labels of the annotated images of the cluster (see :func:`annotated_labels`).
        ids: The images of the cluster.

    Returns:
        ``{"unit", "classes": [{"name", "share"}], "others": {"count", "share"}, "unlabelled", "empty",
        "bits"}``: up to ``MIX_ROWS`` classes, the rest added up in ``others``, the images not annotated
        (``unlabelled``) and the ones a person found with no objects (``empty``, #2720). ``bits`` says how
        mixed the classes are (see :func:`mix_bits`; None without a label).
    """
    unit = "images" if task is Task.CLASSIFICATION else "objects"
    counts = class_counts(task, labels, ids)
    unlabelled = sum(1 for i in ids if i not in labels)
    empty = sum(1 for i in ids if i in labels and not labels[i])
    counted = sum(counts.values())
    total = (counted + unlabelled + empty if unit == "images" else counted) or 1
    images = (len(ids) if unit == "objects" else total) or 1
    ranked = sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))
    rest = ranked[MIX_ROWS:]
    return {
        "unit": unit,
        "classes": [{"name": name, "share": n / total} for name, n in ranked[:MIX_ROWS]],
        "others": {"count": len(rest), "share": sum(n for _, n in rest) / total},
        "unlabelled": unlabelled / images,
        "empty": empty / images,
        "bits": mix_bits(counts),
    }


def cluster_stats(
    data: dict[str, Any], active: set[str], annotations: AnnotationSet | None, task: Task
) -> list[dict[str, Any]]:
    """How much of each cluster of the map is annotated and how mixed its classes are (#1404, #1412).

    Args:
        data: The saved state of the map (``points`` and ``groups``).
        active: Ids of the active images of the project.
        annotations: The annotations of the project (None: none yet).
        task: The task of the project (a regression project has no classes to mix).

    Returns:
        ``[{"group", "size", "labelled", "annotated", "bits", "top"}]``, one per cluster of the map (a
        cluster without active images stays, with size 0) and a last one for the images without a cluster
        (``NOISE``) when there are some. ``labelled`` is how many images are annotated (a person's labels,
        or none found, see :func:`annotated_labels`), ``annotated`` that over ``size``, ``bits`` the
        entropy of the classes (see :func:`mix_bits`; None without a class) and ``top`` the dominant class,
        ``{"name", "share"}`` with its share of the classes counted (None without a class, #1740).
    """
    images = annotations.images if annotations else {}
    points = data.get("points") or {}
    found: dict[int, list[str]] = {}
    for image_id, group in zip(points.get("ids") or [], points.get("group") or [], strict=False):
        if str(image_id) in active:
            found.setdefault(int(group), []).append(str(image_id))
    groups = [int(g.get("group", -2)) for g in data.get("groups") or []]
    if found.get(NOISE):
        groups.append(NOISE)
    out = []
    for group in groups:
        ids = found.get(group, [])
        labels = annotated_labels(images, ids)
        labelled = len(labels)
        counts: Counter[str] = Counter() if task is Task.REGRESSION else class_counts(task, labels, ids)
        out.append(
            {
                "group": group,
                "size": len(ids),
                "labelled": labelled,
                "annotated": labelled / len(ids) if ids else 0.0,
                "bits": mix_bits(counts) if counts else None,
                "top": top_class(counts),
            }
        )
    return out


def image_marks(annotations: AnnotationSet | None, active: set[str], classes: list[str]) -> dict[str, Any]:
    """Which images are annotated and the class of each, to color the dots of the map (#1403).

    Args:
        annotations: The annotations of the project (None: none yet).
        active: Ids of the active images of the project.
        classes: The classes of the project, in order (they break a tie between two classes of one image).

    Returns:
        ``{"annotated": [ids], "classes": {name: [ids]}}``: the annotated active images (see
        :func:`annotated_labels`), and each of them with labels under the class it has most often (an image
        found with no objects, or of a regression project, has none).
    """
    images = annotations.images if annotations else {}
    annotated: list[str] = []
    by_class: dict[str, list[str]] = {}
    place = {name: n for n, name in enumerate(classes)}
    for image_id, labels in sorted(annotated_labels(images, sorted(active & images.keys())).items()):
        annotated.append(image_id)
        counts = Counter(lb.label for lb in labels if lb.label in place)
        if counts:
            top = min(counts, key=lambda name: (-counts[name], place[name]))
            by_class.setdefault(top, []).append(image_id)
    return {"annotated": annotated, "classes": by_class}


def point_marks(marks: dict[str, Any], ids: list[str]) -> dict[str, Any]:
    """The marks of :func:`image_marks` as one small number per point of the map, in its order (#1743).

    Args:
        marks: ``{"annotated": [ids], "classes": {name: [ids]}}``.
        ids: The ids of the points of the map, in their order.

    Returns:
        ``{"classes": [names], "codes": [n per point]}``: 0 not annotated, 1 annotated without a class, and
        ``2 + k`` annotated under ``classes[k]``.
    """
    names = list(marks["classes"])
    code = dict.fromkeys(marks["annotated"], 1)
    for k, name in enumerate(names):
        code.update(dict.fromkeys(marks["classes"][name], 2 + k))
    return {"classes": names, "codes": [code.get(image_id, 0) for image_id in ids]}


def value_ranges(labels: dict[str, list[Label]], ids: list[str], targets: list[str]) -> list[dict[str, Any]]:
    """Minimum, mean and maximum of each target of a regression project over a cluster.

    Args:
        labels: The labels of the annotated images of the cluster (see :func:`annotated_labels`).
        ids: The images of the cluster.
        targets: The targets of the project, in order.

    Returns:
        ``[{"name", "count", "min", "mean", "max"}]`` for the targets with a value in the cluster.
    """
    found: dict[str, list[float]] = {name: [] for name in targets}
    for image_id in ids:
        for name, value in image_values(labels.get(image_id, []))[0].items():
            found.setdefault(name, []).append(value)
    return [
        {"name": name, "count": len(v), "min": min(v), "mean": sum(v) / len(v), "max": max(v)}
        for name, v in found.items()
        if v
    ]


def cluster_summary(
    data: dict[str, Any], group: int, active: set[str], annotations: AnnotationSet | None, task: Task
) -> dict[str, Any]:
    """The summary of a cluster of the map.

    Args:
        data: The saved state of the map (``points`` and ``groups``).
        group: The cluster (``-1``: the images without one).
        active: Ids of the active images of the project.
        annotations: The annotations of the project (None: none yet).
        task: The task of the project.

    Returns:
        ``{"group", "size", "share", "annotated", "preannotated", "typical", "sample"}`` plus ``mix``
        (see :func:`class_mix`) or, in a regression project, ``values`` (see :func:`value_ranges`).
        ``share`` is the fraction of the active images, ``annotated`` the fraction of the cluster
        annotated (see :func:`annotated_labels`) and ``preannotated`` how many images wait for the
        review of a pre-annotation.
    """
    found = members(data, group, active)
    typical = typical_image(data, group, found)
    return {"group": group, **_summary(found.ids, typical, active, annotations, task)}


def group_summary(
    data: dict[str, Any], ids: list[str], active: set[str], annotations: AnnotationSet | None, task: Task
) -> dict[str, Any]:
    """The summary of a group drawn on the map, as the one of a cluster, with the clusters of its images.

    Args:
        data: The saved state of the map (``points``).
        ids: The images of the group.
        active: Ids of the active images of the project.
        annotations: The annotations of the project (None: none yet).
        task: The task of the project.

    Returns:
        ``{"size", "share", "annotated", "preannotated", "typical", "sample", "origin"}`` plus ``mix``
        or ``values`` (see :func:`cluster_summary`), over the active images of the group. ``typical``
        is the image closest to their center on the map; ``origin`` lists ``{"group", "count"}``, the
        clusters of the map (``-1``: none) with the images of the group in each, the largest first.
        Images not on the map count in ``size`` only.
    """
    wanted = {str(i) for i in ids} & active
    points = data.get("points") or {}
    rows = zip(points.get("ids") or [], points.get("xy") or [], points.get("group") or [], strict=False)
    on_map = [(str(i), (float(p[0]), float(p[1])), int(g)) for i, p, g in rows if str(i) in wanted]
    found = Members([i for i, _, _ in on_map], [p for _, p, _ in on_map])
    seen = set(found.ids)
    every = found.ids + sorted(wanted - seen)
    origin = Counter(g for _, _, g in on_map)
    out = _summary(every, central(found), active, annotations, task)
    ranked = sorted(origin.items(), key=lambda kv: (-kv[1], kv[0]))
    out["origin"] = [{"group": g, "count": n} for g, n in ranked]
    return out


def _summary(
    ids: list[str], typical: str | None, active: set[str], annotations: AnnotationSet | None, task: Task
) -> dict[str, Any]:
    """The numbers, labels and images of a summary.

    Args:
        ids: The active images summed up, in the order of the map.
        typical: The image that stands for them.
        active: Ids of the active images of the project.
        annotations: The annotations of the project (None: none yet).
        task: The task of the project.

    Returns:
        See :func:`cluster_summary` (without ``group``).
    """
    images = annotations.images if annotations else {}
    labels = annotated_labels(images, ids)
    size = len(ids)
    out: dict[str, Any] = {
        "size": size,
        "share": size / len(active) if active else 0.0,
        "annotated": len(labels) / size if size else 0.0,
        "preannotated": sum(1 for i in ids if image_state(images, i) == "pre"),
        "typical": typical,
        "sample": sample_ids(ids, typical),
    }
    if task is Task.REGRESSION:
        out["values"] = value_ranges(labels, ids, annotations.classes if annotations else [])
    else:
        out["mix"] = class_mix(task, labels, ids)
    return out


def cached_summary(
    key: str,
    data: dict[str, Any],
    group: int,
    active: set[str],
    annotations: AnnotationSet | None,
    task: Task,
) -> dict[str, Any]:
    """:func:`cluster_summary`, kept per version of the points of the map.

    Args:
        key: What tells the project apart (its folder).
        data: The saved state of the map (``points_version`` names the points).
        group: The cluster.
        active: Ids of the active images.
        annotations: The shared annotation set (a change of the file gives a new object: a miss).
        task: The task of the project.

    Returns:
        The summary (shared: not to be modified).
    """
    slot = (key, str(data.get("points_version") or ""), group, len(active))
    digest = hash(frozenset(active))  # the same images, whatever the order
    with _cache_lock:
        hit = _cache.get(slot)
    if hit and hit[0] is annotations and hit[1] == digest:
        return hit[2]
    out = cluster_summary(data, group, active, annotations, task)
    with _cache_lock:
        while len(_cache) >= CACHE_SIZE:
            del _cache[next(iter(_cache))]
        _cache[slot] = (annotations, digest, out)
    return out
