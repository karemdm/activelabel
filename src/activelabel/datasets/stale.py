"""How far a dataset version is from the project now (its ``stale`` counts), kept between requests.

A version froze the labels of its images. The counts compare them with the project's current labels by a
hash per image. The work is kept between requests (#1953):

- what a version froze (its ids and one hash per image) is read once per version file (:func:`cached_read`);
- the hash of the current labels of an image is computed once while ``annotations.json`` and ``images.json``
  keep their stamp, and shared by every version of the project;
- the counts of a version are kept under the stamps of the three files, so any write of the labels, of the
  image list or of the version makes them count again.
"""

from __future__ import annotations

import hashlib
import json
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from activelabel.core.constants import ACTIVE
from activelabel.core.storage import RACY_NANOSECONDS, cached_read, file_stamp, read_json
from activelabel.datasets.plan import common_count, usable_items
from activelabel.images.manifest import Manifest
from activelabel.labels.model import (
    Label,
    annotations_path,
    has_pending,
    is_preannotation,
    load_annotations_readonly,
)
from activelabel.labels.tasks import Task

FRESH = {"changed_images": 0, "added": 0, "removed": 0, "excluded": 0, "restored": 0, "outside": 0}
MAX_PROJECTS = 8  # projects whose current label hashes are kept (the least recently used leaves first)

Stamp = tuple[int, int] | None


@dataclass(frozen=True)
class Frozen:
    """What a version froze, as the counts need it.

    Attributes:
        type: the task of the version.
        points: the points a pose must have (None: the most common count, as the split did).
        ids: every image of the version (parts and folds).
        hashes: image id -> hash of its frozen labels (images without labels left out).
        excluded_at_creation: images that were excluded when the version was made.
    """

    type: str
    points: int | None
    ids: frozenset[str]
    hashes: dict[str, bytes]
    excluded_at_creation: tuple[str, ...]


@dataclass
class _Current:
    """The current state of a project, as long as its labels and images keep their stamps.

    Attributes:
        stamps: the stamps of ``annotations.json`` and ``images.json`` this state was built from.
        trusted: False when one of them had just changed (see :func:`_racy`): the state is used once only.
        status: image id -> ``active`` / ``excluded``.
        hashes: (task, points) -> image id -> hash of its usable labels now.
        counts: version number -> (stamp of the version file, its counts).
    """

    stamps: tuple[Stamp, Stamp]
    trusted: bool
    status: dict[str, str]
    hashes: dict[tuple[str, int | None], dict[str, bytes]] = field(default_factory=dict)
    counts: dict[int, tuple[Stamp, dict[str, int]]] = field(default_factory=dict)


_GUARD = threading.Lock()
_PROJECTS: OrderedDict[Path, _Current] = OrderedDict()


def label_hash(items: list[dict[str, Any]] | None) -> bytes:
    """Hash of the labels of one image.

    Args:
        items: The labels of the image as dicts, or None.

    Returns:
        The SHA-256 of the labels, or empty bytes for an image without labels.
    """
    if not items:
        return b""
    return hashlib.sha256(json.dumps(items, sort_keys=True, separators=(",", ":")).encode("utf-8")).digest()


def version_ids(data: dict[str, Any]) -> set[str]:
    """Every image of a version: its parts and its folds.

    Args:
        data: the stored version (``parts`` and ``folds``).

    Returns:
        The image ids.
    """
    return {i for v in data["parts"].values() for i in v} | {i for f in data.get("folds") or [] for i in f}


def _frozen_in(path: Path) -> Frozen | None:
    """What a version file froze (see :class:`Frozen`).

    Args:
        path: the version file.

    Returns:
        The frozen facts, or None when the file is gone or empty.
    """
    data = read_json(path)
    if not data:
        return None
    labels = data.get("labels") or {}
    return Frozen(
        type=data["type"],
        points=len((data.get("keypoints") or {}).get("names") or []) or None,  # the split's rule (#992)
        ids=frozenset(version_ids(data)),
        hashes={i: h for i, items in labels.items() if (h := label_hash(items))},
        excluded_at_creation=tuple(data.get("excluded_at_creation") or []),
    )


def _people(labels: dict[str, list[Label]], image_id: str) -> list[Label]:
    """The human labels of an image now (pre-annotations left out).

    Args:
        labels: image id -> its labels, as saved.
        image_id: the image.

    Returns:
        Its labels that are not pre-annotations.
    """
    return [lb for lb in labels.get(image_id, []) if not is_preannotation(lb)]


def _expected_points(frozen: Frozen, labels: dict[str, list[Label]], ids: set[str]) -> int | None:
    """The number of points a pose must have to count, as the split decides it (see ``usable_labels``).

    Args:
        frozen: the version.
        labels: image id -> its labels now.
        ids: the images of the version still active.

    Returns:
        The version's points, else for a pose the most common count among the current labels; None otherwise.
    """
    if frozen.points or Task(frozen.type) is not Task.KEYPOINTS:
        return frozen.points
    return common_count(len(lb.keypoints or []) for i in ids for lb in _people(labels, i))


def _current(project_dir: Path) -> tuple[_Current, dict[str, list[Label]]]:
    """The cached current state of a project, built again when its labels or images changed.

    Args:
        project_dir: the project's folder.

    Returns:
        The state, and image id -> labels now (shared: do not change them).
    """
    manifest = Manifest(project_dir)
    stamps = (file_stamp(annotations_path(project_dir)), file_stamp(manifest.path))  # before reading
    annotations = load_annotations_readonly(project_dir)
    labels = annotations.images if annotations else {}
    key = project_dir.resolve()
    with _GUARD:
        state = _PROJECTS.get(key)
        if state is not None and state.trusted and state.stamps == stamps:
            _PROJECTS.move_to_end(key)
            return state, labels
    state = _Current(stamps, not _racy(stamps), {r.id: r.status for r in manifest.all_readonly()})
    if not state.trusted:
        return state, labels
    with _GUARD:
        _PROJECTS[key] = state
        _PROJECTS.move_to_end(key)
        while len(_PROJECTS) > MAX_PROJECTS:
            _PROJECTS.popitem(last=False)
    return state, labels


def _racy(stamps: tuple[Stamp, ...]) -> bool:
    """Whether a file changed so recently that its stamp cannot tell a second write apart.

    Args:
        stamps: ``(mtime_ns, size)`` of each file, or None for a missing one.

    Returns:
        True when one of them changed in the last ``RACY_NANOSECONDS``.
    """
    recent = time.time_ns() - RACY_NANOSECONDS
    return any(s is not None and s[0] > recent for s in stamps)


def _count(frozen: Frozen, state: _Current, labels: dict[str, list[Label]]) -> dict[str, int]:
    """The ``stale`` counts of a version against the current state (see :func:`versions_stale`).

    Args:
        frozen: what the version froze.
        state: the project now.
        labels: image id -> labels now.

    Returns:
        The counts.
    """
    counts = dict(FRESH)
    status = state.status
    gone_or_out = {i for i in frozen.ids if status.get(i) != ACTIVE}
    counts["excluded"] = sum(1 for i in gone_or_out if i in status)
    counts["restored"] = sum(1 for i in frozen.excluded_at_creation if status.get(i) == ACTIVE)
    ids = set(frozen.ids) - gone_or_out
    task = Task(frozen.type)
    points = _expected_points(frozen, labels, ids)
    hashes = state.hashes.setdefault((frozen.type, points), {})
    for image_id in ids:
        after = hashes.get(image_id)
        if after is None:
            good = usable_items(task, _people(labels, image_id), points)
            after = hashes[image_id] = label_hash([lb.as_dict() for lb in good])
        before = frozen.hashes.get(image_id, b"")
        if before == after:
            continue
        counts["added" if not before else "removed" if not after else "changed_images"] += 1
    counts["outside"] = _outside(frozen, state, labels)
    return counts


def _outside(frozen: Frozen, state: _Current, labels: dict[str, list[Label]]) -> int:
    """The active images with usable labels now that the version does not have (#2944).

    These are images imported after the version, or left out of it for having no labels and annotated since.
    An image excluded when the version was made counts as ``restored`` instead.

    Args:
        frozen: what the version froze.
        state: the project now.
        labels: image id -> labels now.

    Returns:
        How many such images there are.
    """
    task = Task(frozen.type)
    points = _expected_points(frozen, labels, {i for i in frozen.ids if state.status.get(i) == ACTIVE})
    skipped = frozen.ids.union(frozen.excluded_at_creation)
    return sum(
        1
        for image_id in labels
        if state.status.get(image_id) == ACTIVE
        and image_id not in skipped
        and not has_pending(labels[image_id])  # a suggestion waiting for review is not ground truth yet
        and usable_items(task, _people(labels, image_id), points)
    )


def versions_stale(project_dir: Path, files: dict[int, Path]) -> dict[int, dict[str, int]]:
    """How the images and current labels of some versions differ from what each froze.

    The labels compared are the usable ones (the same rule the split uses), per image, by hash. Images left
    out or put back since a version was made count too. Images that left the project are not counted here:
    they make the version ``incomplete``.

    Args:
        project_dir: the project's folder.
        files: version number -> its stored file.

    Returns:
        Version number -> ``{changed_images, added, removed, excluded, restored, outside}``:
        images whose labels changed, that had no labels in the version and have some now, that had labels
        and have none now;
        images of the version that are excluded now, images that were excluded when the version was made
        and are active now, and active images with labels that the version does not have. A version whose
        file is gone is left out.
    """
    state, labels = _current(project_dir)
    out: dict[int, dict[str, int]] = {}
    for number, path in files.items():
        stamp = file_stamp(path)
        frozen = cached_read(path, _frozen_in)
        if frozen is None:
            continue
        with _GUARD:
            kept = state.counts.get(number)
        if kept is None or kept[0] != stamp:
            kept = (stamp, _count(frozen, state, labels))
            if not _racy((stamp,)):
                with _GUARD:
                    state.counts[number] = kept
        out[number] = dict(kept[1])
    return out
