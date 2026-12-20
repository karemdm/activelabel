"""Classes that the embeddings mix up (#969): pairs of classes whose images look alike.

Everything comes from the embeddings of the similarity map (:mod:`activelabel.images.similarity_index`): no
new model runs. For a classification project, each image with exactly one class is compared with every other
such image (cosine distance of the normalised embeddings, a block of rows at a time, as
:func:`~activelabel.images.similarity_index.near_pairs` does). Two measures per pair of classes A and B:

- the neighbour share: the fraction of the images of A whose nearest image is one of B (and of B whose
  nearest is one of A), which says how often a nearest-neighbour classifier would answer the other class;
- the centroid similarity: the cosine of the mean embeddings of A and B.

The border of a pair are its images whose nearest image is in the other class, most similar first (#1740):
those are the images to look at when the two classes are confused (a wrong label, an unclear class
definition). A pair no image confuses is left out.
"""

from __future__ import annotations

from dataclasses import dataclass
from itertools import combinations
from typing import Any

import numpy as np

MAX_PAIRS = 10  # pairs shown, the most confused first
BORDER_LIMIT = 60  # images of the border of a pair the gallery shows
BLOCK = 4_000_000  # distances computed at once (rows x images), to bound the memory


@dataclass(frozen=True)
class Neighbours:
    """The nearest image of each row, overall and in each class.

    Attributes:
        classes: The class names, sorted; ``labels`` holds indices into it.
        labels: The class index of each row.
        nearest: The row of the nearest image of each row (another row, of any class).
        to_class: ``rows x classes``: cosine distance from each row to the nearest image of each class
            (``inf`` for a class with no other image).
    """

    classes: list[str]
    labels: np.ndarray
    nearest: np.ndarray
    to_class: np.ndarray


def single_labels(ids: list[str], label_sets: dict[str, list[str]]) -> tuple[list[int], list[str]]:
    """The rows of the map whose image has exactly one class.

    Args:
        ids: Image id of each row of the map.
        label_sets: The classes of each image (images without labels may be missing).

    Returns:
        The kept rows and the class of each of them.
    """
    rows, names = [], []
    for row, image_id in enumerate(ids):
        found = set(label_sets.get(image_id) or [])
        if len(found) == 1:
            rows.append(row)
            names.append(next(iter(found)))
    return rows, names


def neighbours(vectors: np.ndarray, names: list[str]) -> Neighbours:
    """Find, for each image, its nearest image and its nearest image of every class.

    Args:
        vectors: Embeddings, one row per image (at least two rows).
        names: The class of each row.

    Returns:
        The :class:`Neighbours` of the rows.
    """
    classes = sorted(set(names))
    place = {name: k for k, name in enumerate(classes)}
    labels = np.array([place[n] for n in names], dtype=int)
    unit = vectors.astype(np.float32)
    unit /= np.maximum(np.linalg.norm(unit, axis=1, keepdims=True), 1e-12)
    rows = len(unit)
    # the columns grouped by class: the nearest of each class is a minimum over a slice, with no copy (#1743)
    order = np.argsort(labels, kind="stable")
    column = np.empty(rows, dtype=int)
    column[order] = np.arange(rows)
    starts = np.searchsorted(labels[order], np.arange(len(classes)))
    grouped = unit[order]
    nearest = np.zeros(rows, dtype=int)
    to_class = np.full((rows, len(classes)), np.inf, dtype=np.float32)
    chunk = max(1, BLOCK // rows)
    for start in range(0, rows, chunk):
        stop = min(rows, start + chunk)
        distances = unit[start:stop] @ grouped.T
        np.subtract(1.0, distances, out=distances)
        np.clip(distances, 0.0, 2.0, out=distances)
        distances[np.arange(stop - start), column[start:stop]] = np.inf  # not its own neighbour
        nearest[start:stop] = order[np.argmin(distances, axis=1)]
        to_class[start:stop] = np.minimum.reduceat(distances, starts, axis=1)
    return Neighbours(classes, labels, nearest, to_class)


def _pair(found: Neighbours, ids: list[str], a: int, b: int) -> dict[str, Any]:
    """The measures and the border of one pair of classes.

    Args:
        found: The neighbours of the rows.
        ids: Image id of each row.
        a: Index of the first class.
        b: Index of the second class.

    Returns:
        ``{a, b, size_a, size_b, count_ab, count_ba, share_ab, share_ba, share, border}``: ``count_ab``
        images of A have their nearest image in B (``share_ab`` of A), ``share`` is the share of both classes
        together and ``border`` the ids of the images of A whose nearest image is in B and of B whose
        nearest is in A, the closest to the other class first.
    """
    in_a, in_b = found.labels == a, found.labels == b
    near_labels = found.labels[found.nearest]
    count_ab = int(np.sum(in_a & (near_labels == b)))
    count_ba = int(np.sum(in_b & (near_labels == a)))
    size_a, size_b = int(in_a.sum()), int(in_b.sum())
    other = np.where(in_a, found.to_class[:, b], np.where(in_b, found.to_class[:, a], np.inf))
    confused = (in_a & (near_labels == b)) | (in_b & (near_labels == a))
    rows = np.flatnonzero(confused & np.isfinite(other))
    closeness = np.round(other[rows], 6)  # two images nearest to each other tie, whatever the float rounding
    order = rows[np.argsort(closeness, kind="stable")][:BORDER_LIMIT]
    return {
        "a": found.classes[a],
        "b": found.classes[b],
        "size_a": size_a,
        "size_b": size_b,
        "count_ab": count_ab,
        "count_ba": count_ba,
        "share_ab": round(count_ab / size_a, 4),
        "share_ba": round(count_ba / size_b, 4),
        "share": round((count_ab + count_ba) / (size_a + size_b), 4),
        "border": [ids[int(r)] for r in order],
    }


def centroid_similarity(vectors: np.ndarray, labels: np.ndarray, a: int, b: int) -> float:
    """Cosine similarity of the mean (normalised) embeddings of two classes.

    Args:
        vectors: Embeddings, one row per image, normalised to length 1.
        labels: The class index of each row.
        a: Index of the first class.
        b: Index of the second class.

    Returns:
        The cosine, rounded to 4 decimals (0 when a mean is the zero vector).
    """
    first, second = vectors[labels == a].mean(axis=0), vectors[labels == b].mean(axis=0)
    norm = float(np.linalg.norm(first) * np.linalg.norm(second))
    return round(float(first @ second) / norm, 4) if norm > 0 else 0.0


def confusable_pairs(
    ids: list[str], vectors: np.ndarray, label_sets: dict[str, list[str]], limit: int = MAX_PAIRS
) -> dict[str, Any]:
    """The pairs of classes the embeddings mix up the most.

    Args:
        ids: Image id of each row of the map.
        vectors: Embeddings, one row per image.
        label_sets: The classes of each image; only the images with exactly one class are compared.
        limit: How many pairs to return at most.

    Returns:
        ``{"images", "classes", "pairs"}``: the images compared, the classes they have and the pairs some
        image confuses (see :func:`_pair`, plus ``centroid``), the highest ``share`` first, then the closest
        centroids. No pair below two classes.
    """
    rows, names = single_labels(ids, label_sets)
    if len(set(names)) < 2:
        return {"images": len(rows), "classes": len(set(names)), "pairs": []}
    kept = vectors[rows].astype(np.float32)
    kept_ids = [ids[r] for r in rows]
    found = neighbours(kept, names)
    unit = kept / np.maximum(np.linalg.norm(kept, axis=1, keepdims=True), 1e-12)
    pairs = []
    for a, b in combinations(range(len(found.classes)), 2):
        pair = _pair(found, kept_ids, a, b)
        if not pair["share"]:
            continue  # no image of A or B has its nearest image in the other class (#1740)
        pair["centroid"] = centroid_similarity(unit, found.labels, a, b)
        pairs.append(pair)
    pairs.sort(key=lambda p: (-p["share"], -p["centroid"], p["a"], p["b"]))
    return {"images": len(rows), "classes": len(found.classes), "pairs": pairs[:limit]}
