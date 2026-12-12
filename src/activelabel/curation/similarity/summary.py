"""Summary of one cluster of the similarity map (#1289): its size, its annotations and a few of its images.

Worked out from the saved map (``points``: ids, 2-D positions and groups) and the annotations, over the active
images only. The mix of classes counts images in a classification project (one class each) and objects in the
others; a regression project gives the minimum, mean and maximum of each target instead. The typical image is
the one the map saved for the cluster while it stays active, else the active image closest to the centre of
the cluster on the map (the same rule finds one for the images without a cluster).
"""

from __future__ import annotations

from collections import Counter
from dataclasses import dataclass
from typing import Any

from activelabel.labels.model import AnnotationSet, Label, image_values, is_preannotation
from activelabel.labels.tasks import Task

NO_GROUP = -1  # the images HDBSCAN left without a cluster
MIX_ROWS = 5  # classes shown by name; the rest add up to "others"
SAMPLE = 6  # images of the strip of the summary
CACHE_SIZE = 64  # summaries kept (a few clusters of a few projects)

#: Summaries already worked out: (project, points_version, cluster, active images) to the annotations they
#: read and the summary. A new map, a regrouping, a change of the images or of the annotations misses it.
_cache: dict[tuple[str, str, int, int], tuple[AnnotationSet | None, frozenset[str], dict[str, Any]]] = {}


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
        closest to their centre on the map; None without images.
    """
    if not found.ids:
        return None
    saved = next((g.get("typical") for g in data.get("groups") or [] if g.get("group") == group), None)
    if saved in found.ids:
        return str(saved)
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


def reviewed(labels: list[Label]) -> list[Label]:
    """The labels a person gave or accepted (pre-annotations waiting for review are left out).

    Args:
        labels: The labels of an image.

    Returns:
        The reviewed ones.
    """
    return [lb for lb in labels if not is_preannotation(lb)]


def class_mix(task: Task, labels: dict[str, list[Label]], ids: list[str]) -> dict[str, Any]:
    """The share of each class in a cluster, the most frequent first.

    Args:
        task: The task of the project (classification counts images, the other types count objects).
        labels: The reviewed labels of each image of the cluster.
        ids: The images of the cluster.

    Returns:
        ``{"unit", "classes": [{"name", "share"}], "others": {"count", "share"}, "unlabelled"}``: up to
        ``MIX_ROWS`` classes, the rest added up in ``others``, and the share of the images without a label.
    """
    unit = "images" if task is Task.CLASSIFICATION else "objects"
    counts: Counter[str] = Counter()
    for image_id in ids:
        names = [lb.label for lb in labels.get(image_id, [])]
        counts.update(set(names) if unit == "images" else names)
    total = sum(counts.values()) or 1
    ranked = sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))
    rest = ranked[MIX_ROWS:]
    unlabelled = sum(1 for i in ids if not labels.get(i))
    return {
        "unit": unit,
        "classes": [{"name": name, "share": n / total} for name, n in ranked[:MIX_ROWS]],
        "others": {"count": len(rest), "share": sum(n for _, n in rest) / total},
        "unlabelled": unlabelled / len(ids) if ids else 0.0,
    }


def value_ranges(labels: dict[str, list[Label]], ids: list[str], targets: list[str]) -> list[dict[str, Any]]:
    """Minimum, mean and maximum of each target of a regression project over a cluster.

    Args:
        labels: The reviewed labels of each image of the cluster.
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
        ``{"group", "size", "share", "annotated", "typical", "sample"}`` plus ``mix`` (see :func:`class_mix`)
        or, in a regression project, ``values`` (see :func:`value_ranges`). ``share`` is the fraction of the
        active images, ``annotated`` the fraction of the cluster with a reviewed label.
    """
    found = members(data, group, active)
    images = annotations.images if annotations else {}
    labels = {i: reviewed(images.get(i, [])) for i in found.ids}
    size = len(found.ids)
    typical = typical_image(data, group, found)
    out: dict[str, Any] = {
        "group": group,
        "size": size,
        "share": size / len(active) if active else 0.0,
        "annotated": sum(1 for i in found.ids if labels[i]) / size if size else 0.0,
        "typical": typical,
        "sample": sample_ids(found.ids, typical),
    }
    if task is Task.REGRESSION:
        out["values"] = value_ranges(labels, found.ids, annotations.classes if annotations else [])
    else:
        out["mix"] = class_mix(task, labels, found.ids)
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
    hit = _cache.get(slot)
    if hit and hit[0] is annotations and hit[1] == active:
        return hit[2]
    out = cluster_summary(data, group, active, annotations, task)
    if len(_cache) >= CACHE_SIZE:
        _cache.pop(next(iter(_cache)))
    _cache[slot] = (annotations, frozenset(active), out)
    return out
