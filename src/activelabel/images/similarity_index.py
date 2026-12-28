"""Similarity map of the curation: embeddings of the images, a 2-D map of them and groups of similar images.

The embeddings are computed in the training environment (``training/workers/embed.py``); everything here
runs in the app with NumPy and scikit-learn (dependencies of FiftyOne), so the light install needs no
PyTorch. Files of a project:

- ``<project>/similarity.npz``: ``ids`` (image ids) and ``vectors`` (one embedding per image, length 1),
  with the ``backbone`` that made them (a key of ``embedding_models``, also kept in the state: the features
  that use the embeddings read them with :meth:`SimilarityStore.load_map_vectors`, which refuses
  embeddings of another model than the map's);
- ``<project>/similarity.json``: the state of the last computation (``status``, progress, ``error``) and
  its result: the ``method`` of the map, the ``groups`` (size and most typical image of each) and the
  ``points`` (``ids``, ``xy`` scaled to 0..1, ``group`` of each image), and the ``near_pairs``: pairs of
  images whose embeddings are almost the same (``[id, id, cosine distance]``, see :func:`near_pairs`),
  which the curation adds to its near duplicates (#608), and the ``grouping`` that made the groups now
  (see :func:`grouping_entry`).
"""

from __future__ import annotations

import hashlib
import os
import tempfile
import threading
from collections import OrderedDict
from pathlib import Path
from typing import Any

import numpy as np

from activelabel.core.errors import CodedError
from activelabel.core.lazy import LazyName
from activelabel.core.locks import folder_lock_registry
from activelabel.core.storage import cached_read, read_json, read_json_object, write_json

# scikit-learn takes seconds to import: it loads on the first map or grouping, not when the server starts
HDBSCAN = LazyName("sklearn.cluster", "HDBSCAN")
KMeans = LazyName("sklearn.cluster", "KMeans")
PCA = LazyName("sklearn.decomposition", "PCA")
TSNE = LazyName("sklearn.manifold", "TSNE")
silhouette_score = LazyName("sklearn.metrics", "silhouette_score")
NearestNeighbors = LazyName("sklearn.neighbors", "NearestNeighbors")

STATE_FILE = "similarity.json"
VECTORS_FILE = "similarity.npz"
MAX_GROUPS = 20  # most groups the automatic grouping tries (k-means with k from 2 to this)
MIN_IMAGES_PER_GROUP = 4  # the automatic grouping tries at most one group per this many images (n / 4)
MIN_GROUP_SIZE = 3  # the automatic grouping sends a smaller group to the atypical images (#3198)
TSNE_LIMIT = 3000  # above this many images t-SNE is slow on a CPU: the map uses PCA
REDUCED_DIMS = 50  # the groups are found on the embeddings reduced to this many dimensions
SILHOUETTE_SAMPLE = 500  # images used to compare the numbers of groups (the silhouette costs n squared)
SEED = 0
#: Ways to regroup the map (#614): ``auto`` (k-means, best silhouette), ``kmeans`` (a given number of
#: groups) and ``hdbscan`` (groups of free size; images that fit no group are noise, group -1).
CLUSTER_METHODS = ("auto", "kmeans", "hdbscan")
MAX_CHOSEN_GROUPS = 50  # most groups a person may ask k-means for
NOISE = -1  # the group of the images of no cluster (HDBSCAN's noise, the atypical images)
OUTLIER_FENCE = 3.0  # an image is atypical past Q3 + this many IQRs of the kNN distances (Tukey's "far out")
OUTLIER_MAX_SHARE = 0.1  # never more than this share of the images is called atypical
OUTLIER_NEIGHBOURS = 5  # neighbors whose mean distance gives the kNN density of an image
OUTLIER_MIN_IMAGES = 20  # below this many images no image is called atypical
#: Pairs of images farther apart than this cosine distance are not kept (the curation threshold,
#: ``Thresholds.embedding_distance``, can only be set below it).
PAIR_LIMIT = 0.1
PAIR_NEIGHBOURS = 5  # nearest neighbors of each image looked at for near pairs
PAIR_BLOCK = 4_000_000  # distances computed at once (rows x images), to bound the memory
INSTANT_KEPT = 4  # provisional layouts kept in memory (one per map key)

_lock = folder_lock_registry()
_instant: OrderedDict[str, np.ndarray] = OrderedDict()
_instant_guard = threading.Lock()


def map_key(backbone: str, ids: Any) -> str:
    """The key of a map: a hash of the network that made the embeddings and of the images on the map.

    Two maps have the same key only when the same network embedded the same images, whatever their order.

    Args:
        backbone: The network (a key of ``embedding_models``).
        ids: Image ids on the map.

    Returns:
        A hexadecimal digest.
    """
    digest = hashlib.sha256(str(backbone).encode())
    for image_id in sorted(str(i) for i in ids):
        digest.update(b"\0" + image_id.encode())
    return digest.hexdigest()[:32]


def project_points(vectors: np.ndarray) -> tuple[np.ndarray, str]:
    """Place every embedding on a 2-D map: similar images end up close together.

    t-SNE keeps neighborhoods (groups stand out); PCA, used for very small or very large sets, keeps the
    main directions and is fast.

    Args:
        vectors: Embeddings, one row per image.

    Returns:
        The points (``N x 2``, each axis scaled to 0..1) and the method used (``tsne``, ``pca`` or ``none``
        for fewer than two images).
    """
    count = len(vectors)
    if count < 2:
        return np.full((count, 2), 0.5), "none"
    if 5 <= count <= TSNE_LIMIT:
        perplexity = float(min(30.0, (count - 1) / 3))
        points = TSNE(n_components=2, perplexity=perplexity, init="pca", random_state=SEED).fit_transform(
            vectors
        )
        method = "tsne"
    else:
        points = PCA(n_components=min(2, vectors.shape[1]), random_state=SEED).fit_transform(vectors)
        if points.shape[1] < 2:
            points = np.hstack([points, np.zeros((count, 1))])
        method = "pca"
    low, high = points.min(axis=0), points.max(axis=0)
    span = np.where(high > low, high - low, 1.0)
    return (points - low) / span, method


def instant_layout(key: str, vectors: np.ndarray) -> np.ndarray:
    """A quick provisional layout (PCA), remembered for the same map key.

    It is what is shown while the saved map is missing or outdated and the t-SNE job runs; it is never saved.
    It has no groups: the clusters belong to a computed map, so none are shown on a provisional one.

    Args:
        key: The map key of these embeddings (see :func:`map_key`).
        vectors: Embeddings, one row per image.

    Returns:
        The points (``N x 2``, each axis scaled to 0..1).
    """
    with _instant_guard:
        kept = _instant.get(key)
        if kept is not None:
            _instant.move_to_end(key)
            return kept
    count = len(vectors)
    points = np.full((count, 2), 0.5)
    if count >= 2:
        raw = PCA(n_components=min(2, vectors.shape[1]), random_state=SEED).fit_transform(vectors)
        points[:, : raw.shape[1]] = raw
        low, high = points.min(axis=0), points.max(axis=0)
        points = (points - low) / np.where(high > low, high - low, 1.0)
    with _instant_guard:
        _instant[key] = points
        while len(_instant) > INSTANT_KEPT:
            _instant.popitem(last=False)
    return points


def _vectors_in(path: Path) -> tuple[list[str], np.ndarray, str]:
    """The embeddings of an embeddings file.

    Args:
        path: The ``.npz`` file.

    Returns:
        ``(ids, vectors, backbone)``, the vectors not writable (shared by :func:`cached_read`).
    """
    with np.load(path) as data:
        vectors = np.asarray(data["vectors"])
        vectors.flags.writeable = False
        return [str(x) for x in data["ids"]], vectors, str(data["backbone"])


def provisional_map(store: SimilarityStore, active_ids: set[str]) -> dict[str, Any] | None:
    """The instant map of the active images, from the embeddings kept for the map (None without them).

    Args:
        store: The similarity files of the project.
        active_ids: Ids of the active images now.

    Returns:
        ``{"method": "pca", "provisional": True, "fresh": False, "points", "groups"}`` (the points as in the
        saved state: every image without a group, as there are no clusters yet, and no typical images), or
        None when there are fewer than two embedded active images.
    """
    saved = store.load_map_vectors()
    if saved is None:
        return None
    ids, vectors, backbone = saved
    rows = [k for k, image_id in enumerate(ids) if image_id in active_ids]
    if len(rows) < 2:
        return None
    kept = [ids[k] for k in rows]
    xy = instant_layout(map_key(backbone, kept), vectors[rows])
    return {
        "method": "pca",
        "provisional": True,
        "fresh": False,
        "points": {
            "ids": kept,
            "xy": [[round(float(x), 4), round(float(y), 4)] for x, y in xy],
            "group": [NOISE] * len(kept),
        },
        "groups": [],
    }


def points_of(state: dict[str, Any], keep: set[str]) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """The points of a map restricted to some images, with the size of each cluster counted among them.

    Args:
        state: The saved state of a finished map (``points`` and ``groups``).
        keep: Ids of the images to keep.

    Returns:
        The points (same coordinates and clusters) and the groups, each with its ``size`` among the kept
        images (a cluster with none stays, with size 0).
    """
    shown = state.get("points") or {}
    rows = [n for n, image_id in enumerate(shown.get("ids") or []) if image_id in keep]
    points = {key: [shown[key][n] for n in rows] for key in ("ids", "xy", "group") if key in shown}
    sizes: dict[int, int] = {}
    for group in points.get("group") or []:
        sizes[int(group)] = sizes.get(int(group), 0) + 1
    return points, [{**g, "size": sizes.get(int(g.get("group", -2)), 0)} for g in state.get("groups") or []]


def without_removed(
    state: dict[str, Any], active_ids: set[str], backbone: str | None = None
) -> dict[str, Any] | None:
    """The saved map without the images that left the project, when that is the only way it is outdated.

    The coordinates, clusters and outlines drawn on the map stay valid, so the map keeps being shown (marked
    outdated by the caller) until it is computed again.

    Args:
        state: The saved state of a finished map.
        active_ids: Ids of the active images now.
        backbone: The network asked for now (None: the one of the saved map).

    Returns:
        The state with the points of the images still active and a ``points_version`` of its own; None when
        an active image is not on the map (one was added), the network changed, or no image of the map is
        left.
    """
    points = state.get("points") or {}
    made_by = str(state.get("backbone") or "")
    if backbone not in (None, made_by):
        return None
    on_map = set(points.get("ids") or [])
    if not active_ids - set(state.get("unreadable") or []) <= on_map:
        return None
    kept, groups = points_of(state, active_ids)
    if not kept.get("ids"):
        return None
    version = f"{state.get('points_version') or ''}:kept{len(kept['ids'])}"
    return {**state, "points": kept, "groups": groups, "points_version": version}


def unit_vectors(vectors: np.ndarray) -> np.ndarray:
    """Rows scaled to length 1, as float32 (a zero row stays zero), for cosine distances.

    Args:
        vectors: Embeddings, one row per image.

    Returns:
        A new array of the normalized rows.
    """
    unit = vectors.astype(np.float32)
    unit /= np.maximum(np.linalg.norm(unit, axis=1, keepdims=True), 1e-12)
    return unit


def find_groups(vectors: np.ndarray) -> np.ndarray:
    """Groups of similar images: k-means, with the number of groups of best silhouette.

    The number of groups goes from 2 to ``MAX_GROUPS``, and to at most one group per
    :data:`MIN_IMAGES_PER_GROUP` images (#3198): with all-different images the silhouette keeps rising with k.
    The silhouette is computed on a sample of :data:`SILHOUETTE_SAMPLE` images (the same one for every number
    of groups), so a wide range of group counts costs little more than a narrow one.

    Args:
        vectors: Embeddings, one row per image.

    Returns:
        The group of each image (0, 1, …); a single group 0 when there are fewer than four images or the
        images are all the same.
    """
    count = len(vectors)
    if count < 4 or np.allclose(vectors, vectors[0]):
        return np.zeros(count, dtype=int)
    reduced = _reduced(vectors)
    best_labels, best_score = np.zeros(count, dtype=int), -1.0
    distinct = len(np.unique(reduced, axis=0))  # copies of an image: never more groups than different rows
    most = max(2, count // MIN_IMAGES_PER_GROUP)
    for k in range(2, min(MAX_GROUPS, most, count - 1, distinct) + 1):
        labels = KMeans(n_clusters=k, n_init="auto", random_state=SEED).fit_predict(reduced)
        if len(set(labels.tolist())) < 2:
            continue
        score = float(
            silhouette_score(reduced, labels, sample_size=min(SILHOUETTE_SAMPLE, count), random_state=SEED)
        )
        if score > best_score:
            best_labels, best_score = labels, score
    return _by_size(best_labels)


def auto_groups(vectors: np.ndarray) -> np.ndarray:
    """The automatic grouping of the map: :func:`find_groups`, the atypical images, no tiny groups (#3198).

    Images of a group smaller than :data:`MIN_GROUP_SIZE` go to :data:`NOISE` (the "Atypical" scope). When no
    group reaches that size (a handful of images) the groups are kept as they are.

    Args:
        vectors: Embeddings, one row per image.

    Returns:
        The group of each image, 0 the largest, :data:`NOISE` on the atypical images.
    """
    labels = mark_outliers(vectors, find_groups(vectors))
    groups, sizes = np.unique(labels[labels != NOISE], return_counts=True)
    small = groups[sizes < MIN_GROUP_SIZE]
    if not len(small) or len(small) == len(groups):
        return labels
    out = labels.copy()
    out[np.isin(labels, small)] = NOISE
    kept = out != NOISE
    out[kept] = _by_size(out[kept])
    return out


def _reduced(vectors: np.ndarray) -> np.ndarray:
    """The embeddings reduced to at most ``REDUCED_DIMS`` dimensions (PCA), as the groups are found on them.

    Args:
        vectors: Embeddings, one row per image.

    Returns:
        The reduced rows (the embeddings themselves when they are already small).
    """
    dims = min(REDUCED_DIMS, len(vectors), vectors.shape[1])
    if dims >= vectors.shape[1]:
        return vectors
    return np.asarray(PCA(n_components=dims, random_state=SEED).fit_transform(vectors))


def check_grouping(method: str, groups: int, min_size: int) -> None:
    """Refuse a grouping method or a number out of range before anything is queued (#614, #1505).

    Args:
        method: The method asked for.
        groups: The number of groups asked for (``kmeans``).
        min_size: The smallest group asked for (``hdbscan``).

    Raises:
        CodedError: ``cluster_method_unknown`` (with ``methods``), ``cluster_groups_range`` (with ``min`` and
            ``max``) or ``cluster_min_size_small`` (with ``min``), each translated in the interface.
    """
    if method not in CLUSTER_METHODS:
        methods = ", ".join(CLUSTER_METHODS)
        raise CodedError("cluster_method_unknown", f"The method must be one of: {methods}.", methods=methods)
    if method == "kmeans" and not 2 <= groups <= MAX_CHOSEN_GROUPS:
        top = MAX_CHOSEN_GROUPS
        raise CodedError(
            "cluster_groups_range", f"The number of groups must be from 2 to {top}.", min=2, max=top
        )
    if method == "hdbscan" and min_size < 2:
        raise CodedError("cluster_min_size_small", "The smallest group must have at least 2 images.", min=2)


def grouping_entry(method: str = "auto", groups: int = 0, min_size: int = 5) -> dict[str, Any]:
    """The grouping that made the groups of the map, as the state keeps it and the header shows it (#1739).

    Args:
        method: ``auto``, ``kmeans`` or ``hdbscan``.
        groups: With ``kmeans``: how many groups were asked for.
        min_size: With ``hdbscan``: the smallest group.

    Returns:
        ``{"method"}`` plus ``groups`` (``kmeans``) or ``min_size`` (``hdbscan``).
    """
    if method == "kmeans":
        return {"method": method, "groups": int(groups)}
    if method == "hdbscan":
        return {"method": method, "min_size": int(min_size)}
    return {"method": "auto"}


def cluster(vectors: np.ndarray, method: str = "auto", groups: int = 0, min_size: int = 5) -> np.ndarray:
    """Group the images again with a chosen method (#614).

    Args:
        vectors: Embeddings, one row per image.
        method: ``auto``, ``kmeans`` or ``hdbscan`` (see :data:`CLUSTER_METHODS`).
        groups: With ``kmeans``: how many groups (2 to :data:`MAX_CHOSEN_GROUPS`, at most one per image).
        min_size: With ``hdbscan``: the smallest group (2 or more).

    Returns:
        The group of each image, 0 the largest; ``hdbscan`` gives :data:`NOISE` to images of no group.

    Raises:
        CodedError: unknown method, or a number out of range (see :func:`check_grouping`).
    """
    check_grouping(method, groups, min_size)
    count = len(vectors)
    if method == "auto":
        return auto_groups(vectors)
    if count < 4 or np.allclose(vectors, vectors[0]):
        return np.zeros(count, dtype=int)
    reduced = _reduced(vectors)
    if method == "kmeans":
        labels = KMeans(n_clusters=min(groups, count), n_init="auto", random_state=SEED).fit_predict(reduced)
        return mark_outliers(vectors, _by_size(labels))
    labels = HDBSCAN(min_cluster_size=min(min_size, count), copy=True).fit_predict(reduced)
    kept = labels != NOISE
    out = np.full(count, NOISE, dtype=int)
    if kept.any():
        out[kept] = _by_size(labels[kept])
    return out


def mark_outliers(vectors: np.ndarray, labels: np.ndarray) -> np.ndarray:
    """Give :data:`NOISE` (the "Atypical" scope of the map) to the images much less dense than the rest.

    The density of an image is the inverse of its mean distance to its nearest neighbors. An image is
    atypical when that distance is past Tukey's far-out fence of all of them (Q3 + :data:`OUTLIER_FENCE`
    IQRs): clean data may have none, and never more than :data:`OUTLIER_MAX_SHARE` of the images (the
    farthest first). HDBSCAN finds its own noise, so only ``auto`` and ``kmeans`` use this. Identical
    embeddings (copies of an image) count once: many copies would make the spread of most images 0 and every
    other image atypical (#1744).

    Args:
        vectors: Embeddings, one row per image.
        labels: The group of each image.

    Returns:
        The groups again, renumbered from the largest, with :data:`NOISE` on the atypical images; unchanged
        under :data:`OUTLIER_MIN_IMAGES` distinct embeddings or when no image is atypical.
    """
    count = len(vectors)
    distinct, row_of = np.unique(_reduced(vectors), axis=0, return_inverse=True)
    if len(distinct) < OUTLIER_MIN_IMAGES:
        return labels
    neighbours = min(OUTLIER_NEIGHBOURS, len(distinct) - 1)
    distances, _ = NearestNeighbors(n_neighbors=neighbours + 1).fit(distinct).kneighbors()
    spread = distances[:, :neighbours].mean(axis=1)[row_of.ravel()]
    low, high = np.percentile(spread, [25, 75])
    far = np.flatnonzero(spread > high + OUTLIER_FENCE * (high - low))
    if not len(far):
        return labels
    sparse = far[np.argsort(-spread[far], kind="stable")][: int(count * OUTLIER_MAX_SHARE)]
    kept = np.ones(count, dtype=bool)
    kept[sparse] = False
    out = np.full(count, NOISE, dtype=int)
    out[kept] = _by_size(labels[kept])
    return out


def _by_size(labels: np.ndarray) -> np.ndarray:
    """Renumber the groups from the largest (0) to the smallest.

    Args:
        labels: The group of each image.

    Returns:
        The same partition, group 0 being the largest (ties: the lower old number first).
    """
    groups, sizes = np.unique(labels, return_counts=True)
    order = sorted(range(len(groups)), key=lambda i: (-sizes[i], groups[i]))
    renumber = {int(groups[i]): new for new, i in enumerate(order)}
    return np.array([renumber[int(x)] for x in labels], dtype=int)


def typical_images(ids: list[str], vectors: np.ndarray, labels: np.ndarray) -> list[dict[str, Any]]:
    """Size and most typical image (the closest to the mean of the group) of every group.

    Args:
        ids: Image id of each row.
        vectors: Embeddings, one row per image.
        labels: Group of each image.

    Returns:
        ``[{"group", "size", "typical"}]`` ordered by group number (the noise of HDBSCAN is not a group).
    """
    out = []
    for group in sorted(set(labels.tolist()) - {NOISE}):
        rows = np.flatnonzero(labels == group)
        centre = vectors[rows].mean(axis=0)
        closest = rows[int(np.argmin(np.linalg.norm(vectors[rows] - centre, axis=1)))]
        out.append({"group": int(group), "size": int(len(rows)), "typical": ids[int(closest)]})
    return out


def near_pairs(
    ids: list[str], vectors: np.ndarray, limit: float = PAIR_LIMIT, apart: list[str] | None = None
) -> list[list[Any]]:
    """Pairs of images whose embeddings are almost the same: crops, brightness changes, video frames.

    The perceptual hash of the curation misses these. Each image is compared with its
    :data:`PAIR_NEIGHBOURS` nearest neighbors (cosine distance of the normalized embeddings), a block of
    rows at a time. With ``apart`` (the part of a split each image is in, #609), only images of different
    parts are paired: each image's nearest neighbors are looked for in the other parts.

    Args:
        ids: Image id of each row.
        vectors: Embeddings, one row per image.
        limit: The largest cosine distance kept.
        apart: A label per row; two rows with the same label are never paired (None = pair any rows).

    Returns:
        ``[id, id, distance]`` per pair (each pair once, the smaller row first), the distance rounded to
        4 decimals, sorted by distance.
    """
    rows = len(ids)
    if rows < 2:
        return []
    unit = unit_vectors(vectors)
    # the parts as integers: comparing a million pairs of labels as text takes twice as long (#3124)
    labels = None if apart is None else np.unique(np.asarray(apart), return_inverse=True)[1]
    k = min(PAIR_NEIGHBOURS, rows - 1)
    found: dict[tuple[int, int], float] = {}
    chunk = max(1, PAIR_BLOCK // rows)
    for start in range(0, rows, chunk):
        stop = min(rows, start + chunk)
        distances = 1.0 - unit[start:stop] @ unit.T
        distances[np.arange(stop - start), np.arange(start, stop)] = np.inf  # not its own neighbor
        if labels is not None:
            distances[labels[start:stop, None] == labels[None, :]] = np.inf  # same part: not a pair
        nearest = np.argpartition(distances, k - 1, axis=1)[:, :k]
        for offset, columns in enumerate(nearest):
            row = start + offset
            for column in columns:
                distance = float(max(distances[offset, column], 0.0))
                if distance <= limit:
                    found[(min(row, int(column)), max(row, int(column)))] = distance
    pairs = [[ids[a], ids[b], round(d, 4)] for (a, b), d in found.items()]
    return sorted(pairs, key=lambda p: (p[2], p[0], p[1]))


def similar_to(ids: list[str], vectors: np.ndarray, image_id: str, limit: int) -> list[tuple[str, float]]:
    """The images whose embeddings are closest to one image's, nearest first (#613).

    Args:
        ids: Image id of each row.
        vectors: Embeddings, one row per image.
        image_id: The image to compare with.
        limit: How many images to return at most (the image itself not counted).

    Returns:
        ``(id, cosine distance)`` per image, nearest first, the distance rounded to 4 decimals.

    Raises:
        KeyError: ``image_id`` is not on the map.
    """
    row = ids.index(image_id) if image_id in ids else -1
    if row < 0:
        raise KeyError(image_id)
    unit = unit_vectors(vectors)
    distances = np.clip(1.0 - unit @ unit[row], 0.0, 2.0)
    distances[row] = np.inf
    count = max(0, min(limit, len(ids) - 1))
    if not count:
        return []
    nearest = np.argpartition(distances, count - 1)[:count]  # only the nearest are sorted (#1744)
    order = nearest[np.lexsort((nearest, distances[nearest]))]
    return [(ids[int(i)], round(float(distances[int(i)]), 4)) for i in order]


def without_images(state: dict[str, Any], gone: set[str]) -> dict[str, Any]:
    """The saved map without images deleted for good: their points, pairs and typical-image marks.

    The coordinates and clusters of the other images stay valid. The points get a ``points_version`` of
    their own (the one :func:`without_removed` gives the same points), so a cached copy is read again.

    Args:
        state: The saved state (see :class:`SimilarityStore`).
        gone: Ids of the deleted images.

    Returns:
        The state itself when none of them is in it, else a pruned copy.
    """
    points = state.get("points") or {}
    on_map = set(points.get("ids") or [])
    unreadable = state.get("unreadable") or []
    if not gone & (on_map | set(unreadable)):
        return state
    kept, groups = points_of(state, on_map - gone)
    alive = set(kept.get("ids") or [])
    for group in groups:
        if group.get("typical") in gone:
            rows = [n for n, g in enumerate(kept.get("group") or []) if int(g) == int(group.get("group", -2))]
            group["typical"] = kept["ids"][rows[0]] if rows else None
    pairs = [p for p in state.get("near_pairs") or [] if p[0] in alive and p[1] in alive]
    version = f"{state.get('points_version') or ''}:kept{len(alive)}"
    return {
        **state,
        "points": kept,
        "groups": groups,
        "near_pairs": pairs,
        "unreadable": [i for i in unreadable if i not in gone],
        "points_version": version,
    }


def build_map(ids: list[str], vectors: np.ndarray) -> dict[str, Any]:
    """The map and the groups of a set of embeddings.

    Args:
        ids: Image id of each row.
        vectors: Embeddings, one row per image.

    Returns:
        ``{"method", "groups", "points": {"ids", "xy", "group"}, "near_pairs"}`` (see the module docstring).
    """
    points, method = project_points(vectors)
    labels = auto_groups(vectors)
    return {
        "method": method,
        "groups": typical_images(ids, vectors, labels),
        "points": {
            "ids": list(ids),
            "xy": [[round(float(x), 4), round(float(y), 4)] for x, y in points],
            "group": [int(g) for g in labels],
        },
        "near_pairs": near_pairs(ids, vectors),
    }


class SimilarityStore:
    """The similarity files of one project."""

    def __init__(self, project_dir: Path) -> None:
        """Bind the store to a project folder.

        Args:
            project_dir: Folder of the project.
        """
        self.project_dir = Path(project_dir)
        self.state_path = self.project_dir / STATE_FILE
        self.vectors_path = self.project_dir / VECTORS_FILE
        self.lock = _lock(self.state_path)  # held by whoever reads, changes and writes the state together

    def read(self) -> dict[str, Any]:
        """The state of the last computation.

        Returns:
            The saved state; ``{}`` when the map was never computed.
        """
        return read_json_object(self.state_path)

    def update(self, **fields: Any) -> dict[str, Any]:
        """Change some fields of the state and save it.

        Args:
            **fields: The fields to set.

        Returns:
            The whole state after the change.
        """
        with self.lock:
            data = {**self.read(), **fields}
            write_json(self.state_path, data, indent=None)
        return data

    def save_vectors(self, ids: list[str], vectors: np.ndarray, backbone: str) -> None:
        """Keep the embeddings for the next features that use them (duplicates, leaks, similar images).

        The file is written beside (under a name of its own) and then moved into place, so a reader (the
        instant map read while the map is computed) never opens a half-written one.

        Args:
            ids: Image id of each row.
            vectors: Embeddings, one row per image.
            backbone: The network that made them.
        """
        handle, name = tempfile.mkstemp(prefix=self.vectors_path.name, suffix=".tmp", dir=self.project_dir)
        partial = Path(name)  # a name of its own: two writers never write into the same file (#1744)
        try:
            with os.fdopen(handle, "wb") as out:
                np.savez_compressed(
                    out, ids=np.array(ids), vectors=vectors.astype(np.float32), backbone=backbone
                )
            os.replace(partial, self.vectors_path)
        finally:
            partial.unlink(missing_ok=True)

    def load_vectors(self) -> tuple[list[str], np.ndarray, str] | None:
        """The saved embeddings, read again only when the file changed (#1743).

        Returns:
            ``(ids, vectors, backbone)``, or None when there are none (shared by every caller: read-only,
            the vectors cannot be written).
        """
        if not self.vectors_path.exists():
            return None
        return cached_read(self.vectors_path, _vectors_in)

    def load_map_vectors(self) -> tuple[list[str], np.ndarray, str] | None:
        """The embeddings of the map that is shown, never those of another model.

        A computation with a new model saves its embeddings before it replaces the map; if it stops there
        (an error, a cancel), the embeddings and the map disagree. Then there are no embeddings to use: the
        map has to be computed again.

        Returns:
            ``(ids, vectors, backbone)``, or None when there are none or they were made by a different
            model than the map's (``backbone`` of the state).
        """
        saved = self.load_vectors()
        recorded = self.read().get("backbone")
        if saved is None or (recorded and recorded != saved[2]):
            return None
        return saved

    def drop_images(self, ids: list[str]) -> None:
        """Take deleted images out of the saved embeddings and of the saved map (#1828).

        The files are read, filtered and written under the lock: two deletions at once both leave them
        (#1744).

        Args:
            ids: The images that no longer exist.
        """
        gone = set(ids)
        with self.lock:
            state = self.read()
            pruned = without_images(state, gone)
            if pruned is not state:
                write_json(self.state_path, pruned, indent=None)
            saved = self.load_vectors()
            if saved is None:
                return
            saved_ids, vectors, backbone = saved
            keep = [n for n, image_id in enumerate(saved_ids) if image_id not in gone]
            if len(keep) < len(saved_ids):
                self.save_vectors([saved_ids[n] for n in keep], vectors[keep], backbone)

    def clear(self) -> None:
        """Delete the map and the embeddings."""
        self.state_path.unlink(missing_ok=True)
        self.vectors_path.unlink(missing_ok=True)


def _groups_in(path: Path) -> dict[str, int]:
    """The group of each image in a similarity state file.

    Args:
        path: The file.

    Returns:
        Image id to group, empty when the points are missing or their lists do not match (shared by
        :func:`cached_read`: read-only).
    """
    data: Any = read_json(path, {})
    points = data.get("points") if isinstance(data, dict) else None
    if not isinstance(points, dict):
        return {}
    ids, groups = points.get("ids") or [], points.get("group") or []
    if len(ids) != len(groups):
        return {}
    return {str(i): int(g) for i, g in zip(ids, groups, strict=True)}


def map_groups(project_dir: Path) -> dict[str, int]:
    """The group of each image on the similarity map, read again only when the map changes.

    Args:
        project_dir: Folder of the project.

    Returns:
        Image id to group (:data:`NOISE` for an image of no cluster); empty without a map. The dict is
        shared between callers: read it, never change it.
    """
    return cached_read(SimilarityStore(project_dir).state_path, _groups_in)


def is_outdated(state: dict[str, Any], active_ids: set[str], backbone: str | None = None) -> bool:
    """Whether the map no longer matches the images or the network.

    An image added, excluded or deleted, or another network chosen, makes it outdated:
    the map key (:func:`map_key`) of the saved map is compared with the one it would have now.

    Args:
        state: The saved state (see :class:`SimilarityStore`).
        active_ids: Ids of the active images of the project now.
        backbone: The network asked for now (None: the one of the saved map).

    Returns:
        True when a finished map was not made by that network from exactly the active images (``False``
        without a map).
    """
    points = state.get("points") or {}
    if not points.get("ids"):
        return False
    made_by = str(state.get("backbone") or "")
    wanted = made_by if backbone is None else backbone
    expected = active_ids - set(state.get("unreadable") or [])
    return map_key(made_by, points["ids"]) != map_key(wanted, expected)
