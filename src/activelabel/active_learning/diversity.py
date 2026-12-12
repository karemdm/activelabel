"""Picks that are not alike: a batch of images spread over the embeddings of the similarity map.

Two ways (:data:`METHODS`), both deterministic for a given seed:

- ``kcenter`` (k-center greedy, the *core-set* choice): each pick is the image farthest from everything
  already annotated or picked, so the batch covers the parts of the data the annotations do not cover yet;
- ``clusters`` (cluster-balanced sampling): the candidates are split into as many groups (k-means) as images
  to pick, and each group gives its most uncertain image (without uncertainty: its most typical one).

``none`` keeps the plain ranking. :func:`one_per_group` keeps a single image of each group of near
duplicates (the first round, before any model, would otherwise spend several picks on copies of one image).

The embeddings have length 1 (cosine distance and Euclidean distance then order the images alike); above
:data:`REDUCED_DIMS` dimensions they are first reduced with PCA, which keeps the distances that matter and
makes the computation fast on a CPU.
"""

from __future__ import annotations

import numpy as np
from sklearn.cluster import KMeans
from sklearn.decomposition import PCA

METHODS = ("kcenter", "clusters", "none")
REDUCED_DIMS = 50
BLOCK = 2048  # rows of distances computed at once, to bound the memory
SEED = 0


def one_per_group(ids: list[str], duplicate_of: dict[str, str]) -> list[str]:
    """Keep the first image of each group of near duplicates.

    Args:
        ids: Candidate image ids, in order of preference.
        duplicate_of: Duplicate image id -> id of the image it repeats (the curation's ``duplicate_of``).

    Returns:
        ``ids`` without the later members of a group, in the same order (images in no group stay).
    """
    seen: set[str] = set()
    out = []
    for image_id in ids:
        group = duplicate_of.get(image_id, image_id)
        if group not in seen:
            seen.add(group)
            out.append(image_id)
    return out


def reduce(vectors: np.ndarray, seed: int = SEED) -> np.ndarray:
    """The embeddings with at most :data:`REDUCED_DIMS` dimensions (PCA), as float64.

    Args:
        vectors: Embeddings, one row per image.
        seed: Seed of the PCA (its randomised solver on big sets).

    Returns:
        The reduced embeddings (the same ones when they are already small enough).
    """
    data = np.asarray(vectors, dtype=np.float64)
    dims = min(REDUCED_DIMS, len(data))
    if data.ndim != 2 or data.shape[1] <= REDUCED_DIMS or dims < 2:
        return data
    return np.asarray(PCA(n_components=dims, random_state=seed).fit_transform(data))


def nearest_distance(points: np.ndarray, centers: np.ndarray) -> np.ndarray:
    """Distance from each point to its nearest center.

    Args:
        points: One row per point.
        centers: One row per center (same number of columns).

    Returns:
        One distance per point (``inf`` for every point when there is no center).
    """
    out = np.full(len(points), np.inf)
    if not len(centers):
        return out
    squared_centers = (centers**2).sum(axis=1)
    for start in range(0, len(points), BLOCK):
        block = points[start : start + BLOCK]
        squared = (block**2).sum(axis=1)[:, None] - 2 * block @ centers.T + squared_centers[None, :]
        out[start : start + BLOCK] = np.sqrt(np.maximum(squared.min(axis=1), 0.0))
    return out


def k_center_greedy(points: np.ndarray, count: int, centers: np.ndarray | None = None) -> list[int]:
    """Pick ``count`` points, each the farthest from the centers and the points picked before it.

    Without centers the first pick is the first point (give the points in order of preference: the most
    uncertain first); ties go to the earlier point.

    Args:
        points: Candidates, one row each.
        count: How many to pick (at most the number of candidates).
        centers: Points already covered (the annotated images), or None.

    Returns:
        Indices of the picked candidates, in the order they were picked.
    """
    count = min(count, len(points))
    if count <= 0:
        return []
    distance = nearest_distance(points, centers if centers is not None else points[:0])
    picks: list[int] = []
    for _ in range(count):
        best = 0 if not picks and np.isinf(distance).all() else int(np.argmax(distance))
        picks.append(best)
        distance = np.minimum(distance, nearest_distance(points, points[best : best + 1]))
        distance[picks] = -1.0  # never picked twice
    return picks


def cluster_balanced(
    points: np.ndarray, count: int, uncertainty: np.ndarray | None = None, seed: int = SEED
) -> list[int]:
    """Split the candidates into ``count`` groups (k-means) and take one image from each.

    A group gives its most uncertain image; without uncertainty, the image closest to the centre of the group.

    Args:
        points: Candidates, one row each.
        count: How many to pick (the number of groups; at most the number of candidates).
        uncertainty: Uncertainty of each candidate, or None.
        seed: Seed of k-means.

    Returns:
        Indices of the picked candidates, one per group, the biggest group first.
    """
    count = min(count, len(points))
    if count <= 0:
        return []
    if count == len(points):
        return list(range(count))
    model = KMeans(n_clusters=count, n_init=3, random_state=seed).fit(points)
    groups = np.asarray(model.labels_)
    closeness = -np.linalg.norm(points - model.cluster_centers_[groups], axis=1)
    preference = closeness if uncertainty is None else np.asarray(uncertainty, dtype=np.float64)
    sizes = np.bincount(groups, minlength=count)
    picks = []
    for group in sorted(range(count), key=lambda g: (-sizes[g], g)):
        members = np.flatnonzero(groups == group)
        if len(members):
            picks.append(int(members[np.argmax(preference[members])]))
    return picks
