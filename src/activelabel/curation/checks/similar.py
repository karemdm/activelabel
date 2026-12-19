"""The groups of similar images: alike on the similarity map, but not copies of each other.

Near duplicates (:func:`.issues.flag_issues`) are images within ``Thresholds.embedding_distance`` of each
other; they are decided in the Curation step. Similar images are listed in Explore to be looked at and, if
wanted, thinned out by hand.

How close is "similar" depends on the network that made the embeddings (a text-image network such as SigLIP
puts every photo of a flower close to the others, a small CNN spreads them out). So the cut-off is not a fixed
number: by default it is a low percentile (:data:`DEFAULT_PERCENTILE`) of each image's distance to its
nearest neighbour, and it can be moved (between :data:`MIN_PERCENTILE` and :data:`MAX_PERCENTILE`) with the
count of groups shown at once.

Groups are not chains of pairs (A near B, B near C, so A with C): each group has a centre image and only the
images within the cut-off of that centre, so a group never spreads over a whole class. The densest images are
centres first; an image belongs to one group at most; a group keeps at most :data:`NEIGHBOURS` images.
"""

from __future__ import annotations

import hashlib
import math
import threading
from collections import OrderedDict
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

from activelabel.images.curation_record import load_duplicate_of
from activelabel.images.similarity_index import PAIR_BLOCK, SimilarityStore

NEIGHBOURS = 50  # nearest neighbours of each image looked at: the most images a group may have
DEFAULT_PERCENTILE = 10  # default cut-off: this percentile of the nearest-neighbour distances
MIN_PERCENTILE = 1  # the lowest cut-off offered
MAX_PERCENTILE = 60  # the highest cut-off offered
PAGE = 12  # groups per page
CACHED = 2  # neighbourhoods kept in memory (one per map and set of images)


@dataclass(frozen=True)
class Neighbourhood:
    """The nearest neighbours of every image of a map.

    Attributes:
        ids: Image id of each row.
        near: Row numbers of the neighbours of each row, nearest first (``rows x k``).
        distance: Cosine distance to each of those neighbours (``rows x k``).
        model: The network that made the embeddings.
    """

    ids: list[str]
    near: np.ndarray
    distance: np.ndarray
    model: str


_cache: OrderedDict[str, Neighbourhood] = OrderedDict()
_cache_guard = threading.Lock()


def neighbourhood(ids: list[str], vectors: np.ndarray, model: str, k: int = NEIGHBOURS) -> Neighbourhood:
    """Find the ``k`` nearest neighbours of each image (cosine distance), a block of rows at a time.

    Args:
        ids: Image id of each row.
        vectors: Embeddings, one row per image.
        model: The network that made them.
        k: How many neighbours per image (fewer when there are fewer other images).

    Returns:
        The neighbourhood; with fewer than two images it has no neighbours.
    """
    rows = len(ids)
    k = max(0, min(k, rows - 1))
    near = np.zeros((rows, k), dtype=np.int64)
    distance = np.zeros((rows, k), dtype=np.float32)
    if k:
        unit = vectors.astype(np.float32)
        unit /= np.maximum(np.linalg.norm(unit, axis=1, keepdims=True), 1e-12)
        chunk = max(1, PAIR_BLOCK // rows)
        for start in range(0, rows, chunk):
            stop = min(rows, start + chunk)
            block = np.maximum(1.0 - unit[start:stop] @ unit.T, 0.0)
            block[np.arange(stop - start), np.arange(start, stop)] = np.inf  # not its own neighbour
            columns = np.argpartition(block, k - 1, axis=1)[:, :k]
            values = np.take_along_axis(block, columns, axis=1)
            order = np.argsort(values, axis=1, kind="stable")
            near[start:stop] = np.take_along_axis(columns, order, axis=1)
            distance[start:stop] = np.take_along_axis(values, order, axis=1)
    return Neighbourhood(ids=list(ids), near=near, distance=distance, model=model)


def _key(store: SimilarityStore, active: set[str]) -> str:
    """The key of a neighbourhood in the cache: the embeddings file as it is now and the active images.

    Args:
        store: The similarity files of the project.
        active: Ids of the active images.

    Returns:
        A hexadecimal digest.
    """
    stat = store.vectors_path.stat()
    digest = hashlib.sha256(f"{store.vectors_path}|{stat.st_mtime_ns}|{stat.st_size}".encode())
    for image_id in sorted(active):
        digest.update(b"\0" + image_id.encode())
    return digest.hexdigest()


def map_neighbourhood(project_dir: Path, active: set[str]) -> Neighbourhood | None:
    """The neighbourhood of the active images on the project's similarity map, kept in memory while it holds.

    Args:
        project_dir: Folder of the project.
        active: Ids of the active images; others are left out.

    Returns:
        The neighbourhood, or None without the map's embeddings.
    """
    store = SimilarityStore(project_dir)
    if not store.vectors_path.exists():
        return None
    key = _key(store, active)
    with _cache_guard:
        if key in _cache:
            _cache.move_to_end(key)
            return _cache[key]
    saved = store.load_map_vectors()
    if saved is None:
        return None
    ids, vectors, model = saved
    rows = [n for n, image_id in enumerate(ids) if image_id in active]
    found = neighbourhood([ids[n] for n in rows], vectors[rows], model)
    with _cache_guard:
        _cache[key] = found
        while len(_cache) > CACHED:
            _cache.popitem(last=False)
    return found


def _up(distance: float) -> float:
    """A distance rounded up to 4 decimals, so the image it was measured on stays within it.

    Args:
        distance: A cosine distance.

    Returns:
        The distance rounded up.
    """
    return math.ceil(round(distance * 10_000, 6)) / 10_000


def cutoffs(hood: Neighbourhood, near: float) -> dict[str, float]:
    """The cut-offs offered: the default and the range, from the nearest-neighbour distances of the map.

    Distances at or below the near-duplicate limit are left out of the percentiles: those images are copies.

    Args:
        hood: The neighbourhood of the map.
        near: The near-duplicate limit (``Thresholds.embedding_distance``).

    Returns:
        ``{"default", "min", "max"}`` cosine distances rounded up to 4 decimals (all equal to ``near`` when no
        image has a neighbour farther than it).
    """
    nearest = hood.distance[:, 0] if hood.distance.size else np.zeros(0)
    apart = nearest[nearest > near]
    if not apart.size:
        return {"default": _up(near), "min": _up(near), "max": _up(near)}
    percentiles = (MIN_PERCENTILE, DEFAULT_PERCENTILE, MAX_PERCENTILE)
    low, default, high = (float(np.percentile(apart, p)) for p in percentiles)
    return {"default": _up(default), "min": _up(low), "max": _up(max(high, default))}


def group_images(hood: Neighbourhood, cutoff: float, duplicate_of: dict[str, str]) -> list[dict[str, Any]]:
    """Group the images around centres, each image within ``cutoff`` of its group's centre.

    The image with the most neighbours within the cut-off is a centre first and takes those that are in no
    group yet; then the next one. A group needs images of at least two different duplicate groups (two copies
    of one photo are a near duplicate, not a group of similar images).

    Args:
        hood: The neighbourhood of the map.
        cutoff: The largest cosine distance between an image and its group's centre.
        duplicate_of: Duplicate id -> id of the image it repeats (:func:`load_duplicate_of`).

    Returns:
        ``[{"ids": [centre, ...nearest first], "distance": farthest from the centre}]``, the biggest groups
        first, then the closest.
    """
    within = hood.distance <= cutoff
    order = np.lexsort((np.arange(len(hood.ids)), -within.sum(axis=1)))
    taken = np.zeros(len(hood.ids), dtype=bool)
    groups: list[dict[str, Any]] = []
    for row in order:
        if taken[row]:
            continue
        taken[row] = True
        columns = np.flatnonzero(within[row])
        columns = columns[~taken[hood.near[row, columns]]]
        ids = [hood.ids[row], *(hood.ids[int(c)] for c in hood.near[row, columns])]
        if len(ids) < 2 or len({duplicate_of.get(i, i) for i in ids}) < 2:
            continue
        taken[hood.near[row, columns]] = True
        groups.append({"ids": ids, "distance": round(float(hood.distance[row, columns].max()), 4)})
    groups.sort(key=lambda g: (-len(g["ids"]), g["distance"], g["ids"][0]))
    return groups


def similar_groups(
    project_dir: Path,
    near: float,
    active: set[str],
    distance: float | None = None,
    offset: int = 0,
    limit: int = PAGE,
) -> dict[str, Any]:
    """One page of the groups of similar images of the map, with the cut-off used and the ones offered.

    Args:
        project_dir: Folder of the project.
        near: The near-duplicate limit (``Thresholds.embedding_distance``).
        active: Ids of the active images; others are left out.
        distance: The cut-off asked for (None: the default of the map); kept within the range offered.
        offset: The first group of the page.
        limit: How many groups per page.

    Returns:
        ``{"ready", "groups", "total", "images", "distance", "default", "min", "max", "near", "model",
        "offset"}``: ``ready`` is False (and the rest empty) without the map's embeddings; ``groups`` is
        the page (see :func:`group_images`), ``total`` the number of groups and ``images`` how many images
        they hold.
    """
    hood = map_neighbourhood(project_dir, active)
    if hood is None:
        return {"ready": False, "groups": [], "total": 0, "images": 0, "near": near, "offset": 0}
    offered = cutoffs(hood, near)
    cutoff = offered["default"] if distance is None else min(max(distance, offered["min"]), offered["max"])
    groups = group_images(hood, cutoff, load_duplicate_of(project_dir))
    start = max(0, min(offset, max(0, len(groups) - 1)))
    return {
        "ready": True,
        "groups": groups[start : start + max(1, limit)],
        "total": len(groups),
        "images": sum(len(g["ids"]) for g in groups),
        "distance": round(cutoff, 4),
        **offered,
        "near": near,
        "model": hood.model,
        "offset": start,
    }
