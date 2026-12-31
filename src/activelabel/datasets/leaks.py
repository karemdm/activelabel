"""Leaks between the parts of a split (#609): near-identical images that fall in different parts.

An image of the validation or test part that is almost the same as an image the model trained on makes the
metrics optimistic. The check uses what the curation already knows, with its thresholds
(:class:`activelabel.images.curation_record.Thresholds`), so "near-identical" means the same as a near
duplicate of the curation:

- ``exact``: the same file content. The id of an image is the start of the SHA-256 of its content already;
  only video frames, stored apart even when identical (#620), have their files read, and only when their
  size matches an image of another part;
- ``phash``: perceptual hashes within ``phash_distance`` bits (images measured by the curation);
- ``map``: embeddings of the similarity map within ``embedding_distance`` (cosine), each image against its
  nearest neighbors in the other parts (the idea of FiftyOne's ``compute_leaky_splits``, on the saved
  embeddings, so the preview needs neither FiftyOne nor its database).

The split keeps the curation's near duplicates together, so pairs found here come from frames of a video cut
into segments, from images added after the curation ran, or from a curation that never ran.
"""

from __future__ import annotations

import hashlib
import threading
from collections import Counter
from collections.abc import Iterable
from pathlib import Path
from typing import Any

from activelabel.core.safe_paths import inside
from activelabel.images.curation_record import hash_pairs, load_thresholds
from activelabel.images.manifest import ImageRecord
from activelabel.images.similarity_index import SimilarityStore, near_pairs

KINDS = ("exact", "phash", "map")  # strongest first: a pair found several ways keeps the first
MAX_EXAMPLES = 100  # pairs kept in a report (the counts cover every pair)
MAX_COPIES = 1000  # groups of near-copies kept in a report, for the Leaks tile of Curation (#4117)
_BLOCK = 1 << 20
_DIGESTS: dict[tuple[Path, int, int], str] = {}  # (file, mtime, size) -> SHA-256: files never change in place
_DIGESTS_LOCK = threading.Lock()
MAX_DIGESTS = 200_000


def file_digest(path: Path) -> str:
    """The SHA-256 of a file's content (remembered while the file keeps its time and size).

    Args:
        path: The file.

    Returns:
        The hex digest, or an empty string when the file cannot be read.
    """
    try:
        info = path.stat()
    except OSError:
        return ""
    key = (path, info.st_mtime_ns, info.st_size)
    with _DIGESTS_LOCK:
        if key in _DIGESTS:
            return _DIGESTS[key]
    digest = hashlib.sha256()
    try:
        with path.open("rb") as handle:
            for block in iter(lambda: handle.read(_BLOCK), b""):
                digest.update(block)
    except OSError:
        return ""
    with _DIGESTS_LOCK:
        if len(_DIGESTS) >= MAX_DIGESTS:
            _DIGESTS.clear()
        _DIGESTS[key] = digest.hexdigest()
    return _DIGESTS[key]


def _content_key(project_dir: Path, record: ImageRecord) -> str:
    """What tells two images with the same content apart from the others (see :func:`exact_pairs`).

    Args:
        project_dir: Folder of the project (the record's ``file`` is relative to it).
        record: The image.

    Returns:
        The image id for an image (it is the start of the SHA-256 of its content: nothing is read); for a
        video frame the start of the SHA-256 of its file, or an empty string when it cannot be read.
    """
    if not record.video:
        return record.id
    path = inside(project_dir, record.file)
    return file_digest(path)[: len(record.id)] if path is not None else ""


def exact_pairs(
    project_dir: Path, records: list[ImageRecord], where: dict[str, str]
) -> list[tuple[str, str]]:
    """Pairs of images of different parts whose files have the same content.

    The id of an image is the start of the SHA-256 of its content, so two images can only be equal to a
    video frame (its id also covers the video, frame and task, #620). Only the frames whose size is the
    size of an image of another part are read (#1951).

    Args:
        project_dir: Folder of the project (the records' ``file`` is relative to it).
        records: The images to compare.
        where: Image id -> its part.

    Returns:
        ``(id, id)`` per pair of images with the same content in different parts.
    """
    by_size: dict[int, list[ImageRecord]] = {}
    for record in records:
        by_size.setdefault(record.size_bytes, []).append(record)
    out: list[tuple[str, str]] = []
    for same_size in by_size.values():
        if len({where[r.id] for r in same_size}) < 2 or not any(r.video for r in same_size):
            continue
        by_content: dict[str, list[str]] = {}
        for record in same_size:
            key = _content_key(project_dir, record)
            if key:
                by_content.setdefault(key, []).append(record.id)
        for ids in by_content.values():
            out += [(a, b) for n, a in enumerate(ids) for b in ids[n + 1 :] if where[a] != where[b]]
    return out


def _phash_pairs(
    records: list[ImageRecord], where: dict[str, str], bits: int
) -> list[tuple[str, str, float]]:
    """Pairs of measured images of different parts whose perceptual hashes are within ``bits``.

    Args:
        records: The images to compare (those without a hash are skipped).
        where: Image id -> its part.
        bits: The largest Hamming distance kept.

    Returns:
        ``(id, id, bits)`` per pair.
    """
    hashed = [r for r in records if r.phash]
    out: dict[tuple[str, str], float] = {}
    for a, b, distance in hash_pairs([r.phash for r in hashed], bits):
        ia, ib = hashed[a].id, hashed[b].id
        if where[ia] != where[ib]:
            out[(ia, ib)] = float(distance)
    return [(a, b, d) for (a, b), d in out.items()]


def _map_pairs(
    project_dir: Path, where: dict[str, str], limit: float
) -> tuple[list[tuple[str, str, float]], int]:
    """Pairs of images of different parts whose embeddings are within ``limit`` (cosine distance).

    Args:
        project_dir: Folder of the project.
        where: Image id -> its part.
        limit: The largest distance kept.

    Returns:
        The pairs ``(id, id, distance)`` and how many images of ``where`` have an embedding (0 = no map).
    """
    saved = SimilarityStore(project_dir).load_vectors()
    if saved is None or limit <= 0:
        return [], 0
    ids, vectors, _ = saved
    rows = [n for n, i in enumerate(ids) if i in where]
    if not rows:
        return [], 0
    kept = [ids[n] for n in rows]
    pairs = near_pairs(kept, vectors[rows], limit, apart=[where[i] for i in kept])
    return [(str(a), str(b), float(d)) for a, b, d in pairs], len(rows)


def _ordered(a: str, b: str, where: dict[str, str], order: dict[str, int]) -> tuple[str, str]:
    """A pair with the image of the earlier part first (train, val, test, then the folds).

    Args:
        a: One image id.
        b: The other image id.
        where: Image id -> its part.
        order: Part -> its rank.

    Returns:
        The two ids, the one of the earlier part (then the smaller id) first.
    """
    return (a, b) if (order.get(where[a], 99), a) <= (order.get(where[b], 99), b) else (b, a)


def _root(root: dict[str, str], i: str) -> str:
    """The image that stands for the group of ``i`` so far, shortening the path on the way.

    See :func:`copy_groups`.

    Args:
        root: Image id -> the image it was joined to (itself for the one that stands for its group).
        i: An image id (added on its own when new).

    Returns:
        The id that stands for its group.
    """
    while root.setdefault(i, i) != i:
        root[i] = root[root[i]]
        i = root[i]
    return i


def copy_groups(pairs: Iterable[tuple[str, str]]) -> list[list[str]]:
    """The groups of near-copies the pairs make: images joined by a chain of pairs fall in one group (#4117).

    Args:
        pairs: ``(id, id)`` per pair of near-identical images.

    Returns:
        Each group as its sorted image ids, the largest groups first (then by their first id).
    """
    root: dict[str, str] = {}
    for a, b in pairs:
        ra, rb = _root(root, a), _root(root, b)
        if ra != rb:
            root[max(ra, rb)] = min(ra, rb)
    groups: dict[str, list[str]] = {}
    for i in list(root):
        groups.setdefault(_root(root, i), []).append(i)
    return sorted((sorted(ids) for ids in groups.values()), key=lambda ids: (-len(ids), ids[0]))


def find_leaks(
    project_dir: Path, records: dict[str, ImageRecord], where: dict[str, str], parts: Iterable[str]
) -> dict[str, Any]:
    """The near-identical images that sit in different parts of a split.

    Args:
        project_dir: Folder of the project.
        records: Image id -> its manifest record (every image of ``where`` must be there).
        where: Image id -> its part (``train``, ``val``, ``test`` or ``fold<N>``).
        parts: The parts in display order (train, val, test, or test and the folds).

    Returns:
        ``{checked, unchecked, thresholds, pairs, images, by_kind, by_parts, examples, copies}``: the ways of
        checking that ran (``exact`` always; ``phash`` with measured images; ``map`` with a similarity map),
        how many images each of the other two could not check, the thresholds used, how many pairs (each
        counted once, with its strongest kind) and distinct images are involved, the pairs per kind and per
        pair of parts, and up to :data:`MAX_EXAMPLES` pairs ``{a, b, parts, kind, distance, video}`` (exact
        ones first, then by distance; ``video`` is true for two frames of the same video), and up to
        :data:`MAX_COPIES` groups of near-copies made by every pair (:func:`copy_groups`), for the Leaks tile
        of Curation (#4117).
    """
    thresholds = load_thresholds(project_dir)
    order = {p: n for n, p in enumerate(parts)}
    chosen = [records[i] for i in where]
    found: dict[tuple[str, str], tuple[str, float]] = {}
    map_pairs, mapped = _map_pairs(project_dir, where, thresholds.embedding_distance)
    every = [
        *[(a, b, "exact", 0.0) for a, b in exact_pairs(project_dir, chosen, where)],
        *[(a, b, "phash", d) for a, b, d in _phash_pairs(chosen, where, thresholds.phash_distance)],
        *[(a, b, "map", d) for a, b, d in map_pairs],
    ]
    for a, b, kind, distance in every:  # in KINDS order: a pair keeps its strongest kind
        found.setdefault(_ordered(a, b, where, order), (kind, distance))
    hashed = sum(1 for r in chosen if r.phash)
    checked = ["exact"] + ["phash"] * bool(hashed) + ["map"] * bool(mapped)
    by_parts: Counter[tuple[str, str]] = Counter((where[a], where[b]) for a, b in found)
    ranked = sorted(found.items(), key=lambda item: (KINDS.index(item[1][0]), item[1][1], item[0]))
    return {
        "checked": checked,
        "unchecked": {"phash": len(chosen) - hashed, "map": len(chosen) - mapped},
        "thresholds": {
            "phash_distance": thresholds.phash_distance,
            "embedding_distance": thresholds.embedding_distance,
        },
        "pairs": len(found),
        "images": len({i for pair in found for i in pair}),
        "by_kind": {k: sum(1 for kind, _ in found.values() if kind == k) for k in KINDS},
        "by_parts": [
            {"parts": list(key), "pairs": n}
            for key, n in sorted(by_parts.items(), key=lambda kv: [order.get(x, 99) for x in kv[0]])
        ],
        "examples": [
            {
                "a": a,
                "b": b,
                "parts": [where[a], where[b]],
                "kind": kind,
                "distance": round(distance, 4),
                "video": bool(records[a].video) and records[a].video == records[b].video,
            }
            for (a, b), (kind, distance) in ranked[:MAX_EXAMPLES]
        ],
        "copies": copy_groups(found)[:MAX_COPIES],
    }
