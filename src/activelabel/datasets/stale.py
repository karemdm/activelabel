"""How far a dataset version is from the project now (its ``stale`` counts), kept between requests.

A version froze the labels of its images. The counts compare them with the project's current labels by a
hash per image. The work is kept between requests (#1953):

- what a version froze (its ids and one hash per image) is read once per version file (:func:`cached_read`),
  from its digest (:mod:`~activelabel.datasets.version_digest`);
- the hash of the current labels of an image is computed once while ``annotations.json`` and ``images.json``
  keep their stamp, and shared by every version of the project;
- the counts of a version are kept under the stamps of the three files, so any write of the labels, of the
  image list or of the version makes them count again.
"""

from __future__ import annotations

import threading
import time
from collections import OrderedDict
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from activelabel.core.constants import ACTIVE
from activelabel.core.storage import RACY_NANOSECONDS, cached_read, file_stamp
from activelabel.datasets.plan import common_count, usable_items
from activelabel.datasets.version_digest import label_hash, read_digest
from activelabel.images.manifest import Manifest
from activelabel.labels.in_progress import in_progress_ids, in_progress_path
from activelabel.labels.model import (
    Label,
    annotations_path,
    has_pending,
    is_preannotation,
    load_annotations_readonly,
)
from activelabel.labels.provenance import person_boxes_win
from activelabel.labels.tasks import Task

FRESH = {"changed_images": 0, "added": 0, "removed": 0, "excluded": 0, "restored": 0, "outside": 0}
LEFT_OUT = "left_out_at_creation"  # the images a version left out when made, with their labels' hash (#4494)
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
        left_out_at_creation: image id -> hash of its usable labels, for the active images with labels the
            split left out by its own rules (the safety gap of a cut video, a task not chosen, a label
            accepted in a batch): they count as ``outside`` only once their labels change (#4494).
    """

    type: str
    points: int | None
    ids: frozenset[str]
    hashes: dict[str, bytes]
    excluded_at_creation: tuple[str, ...]
    left_out_at_creation: dict[str, bytes] = field(default_factory=dict)


@dataclass
class _Current:
    """The current state of a project, as long as its labels and images keep their stamps.

    Attributes:
        stamps: the stamps of ``annotations.json``, ``images.json`` and ``in_progress.json`` this state was
            built from.
        trusted: False when one of them had just changed (see :func:`_racy`): the state is used once only.
        status: image id -> ``active`` / ``excluded``.
        drawing: the images in progress in the annotator: not counted until they are complete (#3671).
        hashes: (task, points) -> image id -> hash of its usable labels now.
        counts: version number -> (stamp of the version file, its counts).
    """

    stamps: tuple[Stamp, Stamp, Stamp]
    trusted: bool
    status: dict[str, str]
    drawing: frozenset[str] = frozenset()
    hashes: dict[tuple[str, int | None], dict[str, bytes]] = field(default_factory=dict)
    counts: dict[int, tuple[Stamp, dict[str, int]]] = field(default_factory=dict)


_GUARD = threading.Lock()
_PROJECTS: OrderedDict[Path, _Current] = OrderedDict()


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
    found = read_digest(path)  # not the 16 MB file of a large version at each start (#3140)
    if found is None:
        return None
    data = found.data
    return Frozen(
        type=data["type"],
        points=len((data.get("keypoints") or {}).get("names") or []) or None,  # the split's rule (#992)
        ids=frozenset(version_ids(data)),
        hashes=found.hashes,
        excluded_at_creation=tuple(data.get("excluded_at_creation") or []),
        left_out_at_creation={i: bytes.fromhex(h) for i, h in (data.get(LEFT_OUT) or {}).items()},
    )


def _people(labels: dict[str, list[Label]], image_id: str) -> list[Label]:
    """The human labels of an image now, as the split takes them (pre-annotations left out).

    Args:
        labels: image id -> its labels, as saved.
        image_id: the image.

    Returns:
        Its labels that are not pre-annotations, a box of a person beating a filled box of its track (#4495).
    """
    return person_boxes_win([lb for lb in labels.get(image_id, []) if not is_preannotation(lb)])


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
    stamps = (  # before reading
        file_stamp(annotations_path(project_dir)),
        file_stamp(manifest.path),
        file_stamp(in_progress_path(project_dir)),
    )
    annotations = load_annotations_readonly(project_dir)
    labels = annotations.images if annotations else {}
    key = project_dir.resolve()
    with _GUARD:
        state = _PROJECTS.get(key)
        if state is not None and state.trusted and state.stamps == stamps:
            _PROJECTS.move_to_end(key)
            return state, labels
    drawing = frozenset(in_progress_ids(project_dir, labels, labels))
    state = _Current(stamps, not _racy(stamps), {r.id: r.status for r in manifest.all_readonly()}, drawing)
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
    for kind in _changes(frozen, state, labels).values():
        counts[kind] += 1
    return counts


def _changes(frozen: Frozen, state: _Current, labels: dict[str, list[Label]]) -> dict[str, str]:
    """Each image that differs from what a version froze, with how it differs.

    Args:
        frozen: what the version froze.
        state: the project now.
        labels: image id -> labels now.

    Returns:
        Image id -> one key of :data:`FRESH` (``changed_images``, ``added``, ``removed``, ``excluded``,
        ``restored`` or ``outside``).
    """
    status = state.status
    found: dict[str, str] = {}
    gone_or_out = {i for i in frozen.ids if status.get(i) != ACTIVE}
    found.update((i, "excluded") for i in gone_or_out if i in status)
    found.update((i, "restored") for i in frozen.excluded_at_creation if status.get(i) == ACTIVE)
    ids = set(frozen.ids) - gone_or_out
    task = Task(frozen.type)
    points = _expected_points(frozen, labels, ids)
    hashes = state.hashes.setdefault((frozen.type, points), {})
    for image_id in ids - state.drawing:  # an image in progress counts once it is complete (#3671)
        after = _hash_now(hashes, task, labels, image_id, points)
        before = frozen.hashes.get(image_id, b"")
        if before != after:
            found[image_id] = "added" if not before else "removed" if not after else "changed_images"
    found.update((i, "outside") for i in _outside(frozen, state, labels))
    return found


def _hash_now(
    hashes: dict[str, bytes], task: Task, labels: dict[str, list[Label]], image_id: str, points: int | None
) -> bytes:
    """The hash of the usable labels of an image now, kept in ``hashes`` for the next count.

    Args:
        hashes: image id -> hash, for this task and number of points (updated).
        task: the task of the version.
        labels: image id -> labels now.
        image_id: the image.
        points: the points a pose must have.

    Returns:
        The hash (empty when the image has no usable label).
    """
    found = hashes.get(image_id)
    if found is None:
        good = usable_items(task, _people(labels, image_id), points)
        found = hashes[image_id] = label_hash([lb.as_dict() for lb in good])
    return found


def _outside(frozen: Frozen, state: _Current, labels: dict[str, list[Label]]) -> list[str]:
    """The active images with usable labels now that the version does not have (#2944).

    These are images imported after the version, or left out of it for having no labels and annotated since.
    An image excluded when the version was made counts as ``restored`` instead, and one the split left out
    by its own rules counts only once its labels change (#4494).

    Args:
        frozen: what the version froze.
        state: the project now.
        labels: image id -> labels now.

    Returns:
        Their ids.
    """
    task = Task(frozen.type)
    points = _expected_points(frozen, labels, {i for i in frozen.ids if state.status.get(i) == ACTIVE})
    skipped = frozen.ids.union(frozen.excluded_at_creation)
    hashes = state.hashes.setdefault((frozen.type, points), {})
    left = frozen.left_out_at_creation
    return [
        image_id
        for image_id in labels
        if state.status.get(image_id) == ACTIVE
        and image_id not in skipped
        and image_id not in state.drawing  # not complete yet: the split leaves it out (#3671)
        and not has_pending(labels[image_id])  # a suggestion waiting for review is not ground truth yet
        and (after := _hash_now(hashes, task, labels, image_id, points))
        and left.get(image_id) != after
    ]


def left_out_now(project_dir: Path, data: dict[str, Any]) -> dict[str, str]:
    """The active images with usable labels that a new version leaves out, with the hash of their labels.

    Stored in the version (``left_out_at_creation``) so that a version is not stale when it is made (#4494).

    Args:
        project_dir: the project's folder.
        data: the new version (``type``, ``keypoints``, ``parts``, ``folds``, ``excluded_at_creation``).

    Returns:
        Image id -> hex hash of its usable labels now.
    """
    frozen = Frozen(
        type=data["type"],
        points=len((data.get("keypoints") or {}).get("names") or []) or None,
        ids=frozenset(version_ids(data)),
        hashes={},
        excluded_at_creation=tuple(data.get("excluded_at_creation") or []),
    )
    state, labels = _current(project_dir)
    points = _expected_points(frozen, labels, {i for i in frozen.ids if state.status.get(i) == ACTIVE})
    hashes = state.hashes.setdefault((frozen.type, points), {})
    return {i: hashes[i].hex() for i in _outside(frozen, state, labels)}


def stale_images(project_dir: Path, path: Path) -> dict[str, str] | None:
    """Which images make a version stale and how each differs: the images behind its ``stale`` counts (#4134).

    Args:
        project_dir: the project's folder.
        path: the version file.

    Returns:
        Image id -> one key of :data:`FRESH` (see :func:`versions_stale`), or None when the file is gone.
    """
    frozen = cached_read(path, _frozen_in)
    if frozen is None:
        return None
    state, labels = _current(project_dir)
    return _changes(frozen, state, labels)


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
