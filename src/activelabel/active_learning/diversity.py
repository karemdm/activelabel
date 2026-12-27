"""Picks that are not alike: a batch of images spread over the embeddings of the similarity map.

Three ways (:data:`METHODS`), all deterministic for a given seed:

- ``typical`` (typical images of the map's clusters, as TypiClust): the batch is shared among the clusters
  the person sees on the similarity map (about the square root of their size, at least one each, none for the
  noise of HDBSCAN) and each cluster gives its most typical images, the ones in the densest part of it;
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

from activelabel.core.lazy import LazyName
from activelabel.images.similarity_index import NOISE

# scikit-learn takes seconds to import: it loads on the first suggestion, not when the server starts
KMeans = LazyName("sklearn.cluster", "KMeans")
PCA = LazyName("sklearn.decomposition", "PCA")

METHODS = ("typical", "kcenter", "clusters", "none")
REDUCED_DIMS = 50
BLOCK = 2048  # rows of distances computed at once, to bound the memory
DENSITY_BLOCK = 512  # rows of the all-pairs distances computed at once for the density
DENSITY_NEIGHBOURS = 20  # neighbors (inside the cluster) whose mean distance gives the density of a point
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
        seed: Seed of the PCA (its randomized solver on big sets).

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

    A group gives its most uncertain image; without uncertainty, the image closest to the center of the group.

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


def density(points: np.ndarray) -> np.ndarray:
    """How typical each point is: the inverse of its mean distance to its nearest neighbors (TypiClust).

    Args:
        points: One row per point (the members of one cluster).

    Returns:
        One value per point, higher in the dense part of the set (all 1 for a single point).
    """
    count = len(points)
    if count < 2:
        return np.ones(count)
    neighbours = min(DENSITY_NEIGHBOURS, count - 1)
    norms = (points**2).sum(axis=1)
    mean = np.empty(count)
    for start in range(0, count, DENSITY_BLOCK):
        rows = slice(start, start + DENSITY_BLOCK)
        squared = np.maximum(norms[rows, None] - 2 * points[rows] @ points.T + norms[None, :], 0.0)
        nearest = np.sort(np.partition(squared, neighbours, axis=1)[:, : neighbours + 1], axis=1)
        mean[rows] = np.sqrt(nearest[:, 1:]).mean(axis=1)  # column 0 is the point itself
    return 1.0 / (mean + 1e-12)


def shares(sizes: list[int], count: int) -> list[int]:
    """Share ``count`` picks among clusters in proportion to the square root of their size.

    Every cluster gets at least one pick and none gets more than its size; with fewer picks than clusters, the
    biggest clusters get one each.

    Args:
        sizes: Size of each cluster, the biggest first.
        count: How many picks to share (at most the sum of the sizes).

    Returns:
        The picks of each cluster, in the order of ``sizes``, adding up to ``count``.
    """
    if count <= len(sizes):
        return [1] * count + [0] * (len(sizes) - count)
    roots = np.sqrt(np.asarray(sizes, dtype=np.float64))
    ideal = count * roots / roots.sum()
    given = np.clip(np.floor(ideal).astype(int), 1, sizes)
    while given.sum() != count:
        if given.sum() < count:
            open_ = [k for k in range(len(sizes)) if given[k] < sizes[k]]
            given[max(open_, key=lambda k: (ideal[k] - given[k], -k))] += 1
        else:
            open_ = [k for k in range(len(sizes)) if given[k] > 1]
            given[min(open_, key=lambda k: (ideal[k] - given[k], k))] -= 1
    return [int(x) for x in given]


def typical_in_cluster(points: np.ndarray, count: int) -> list[int]:
    """The ``count`` most typical points of one cluster, not alike each other.

    The first is the densest point; each next one is the densest weighed by its distance to those already
    picked, so a cluster asked for several picks does not give a handful of neighbors.

    Args:
        points: The members of the cluster, one row each.
        count: How many to pick (at most the number of members).

    Returns:
        Indices into ``points``, in the order picked.
    """
    typicality = density(points)
    picks: list[int] = []
    for _ in range(min(count, len(points))):
        weight = typicality if not picks else typicality * nearest_distance(points, points[picks])
        weight[picks] = -1.0
        picks.append(int(np.argmax(weight)))
    return picks


def typical_by_cluster(points: np.ndarray, groups: np.ndarray, count: int) -> list[int]:
    """Pick the most typical images of the clusters of the map, more from the bigger ones.

    Args:
        points: Candidates, one row each.
        groups: Cluster of each candidate on the map; ``NOISE`` (-1, HDBSCAN) is never picked.
        count: How many to pick (at most the number of candidates in a cluster).

    Returns:
        Indices of the picked candidates, one per cluster first (the biggest cluster first), then the second
        of each cluster that has one, and so on.
    """
    labels = sorted({int(g) for g in groups} - {NOISE})
    members = {g: np.flatnonzero(groups == g) for g in labels}
    order = sorted(labels, key=lambda g: (-len(members[g]), g))
    count = min(count, sum(len(members[g]) for g in order))
    if count <= 0:
        return []
    given = shares([len(members[g]) for g in order], count)
    picked = {
        g: [int(members[g][k]) for k in typical_in_cluster(points[members[g]], quota)]
        for g, quota in zip(order, given, strict=True)
        if quota
    }
    rounds = max(len(p) for p in picked.values())
    return [picked[g][r] for r in range(rounds) for g in order if g in picked and r < len(picked[g])]
