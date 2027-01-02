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
from activelabel.core.storage import (
    PROJECT_FILE,
    RACY_NANOSECONDS,
    cached_read,
    file_stamp,
    read_json,
    read_json_object,
)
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
from activelabel.labels.provenance import person_boxes_win, teaches
from activelabel.labels.tasks import Task

FRESH = {"changed_images": 0, "added": 0, "removed": 0, "excluded": 0, "restored": 0, "outside": 0}
LEFT_OUT = "left_out_at_creation"  # the images a version left out when made, with their labels' hash (#4494)
TASKS_FILE = "tasks.json"  # the tasks of a project and their images (``TaskStore``)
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
        tasks: the tasks the version was made from (empty: every task of the project).
        gap_spans: for a version made before ``left_out_at_creation`` was kept, video id -> first and last
            frame of each video it cut, whose frames it left out for the safety gap; None for a newer one.
    """

    type: str
    points: int | None
    ids: frozenset[str]
    hashes: dict[str, bytes]
    excluded_at_creation: tuple[str, ...]
    left_out_at_creation: dict[str, bytes] = field(default_factory=dict)
    tasks: frozenset[int] = frozenset()
    gap_spans: dict[str, tuple[int, int]] | None = None


@dataclass
class _Current:
    """The current state of a project, as long as its labels and images keep their stamps.

    Attributes:
        stamps: the stamps of ``annotations.json``, ``images.json``, ``in_progress.json``, ``tasks.json`` and
            ``project.json`` this state was built from.
        trusted: False when one of them had just changed (see :func:`_racy`): the state is used once only.
        status: image id -> ``active`` / ``excluded``.
        drawing: the images in progress in the annotator: not counted until they are complete (#3671).
        tasks: task id -> its images (empty when the project has no ``tasks.json``).
        batch_teaches: the project lets the labels accepted in a batch teach (else the split leaves them out).
        frames: image id -> (video id, frame number) for the frames of videos.
        hashes: (task, points) -> image id -> hash of its usable labels now.
        counts: version number -> (stamp of the version file, its counts).
    """

    stamps: tuple[Stamp, ...]
    trusted: bool
    status: dict[str, str]
    drawing: frozenset[str] = frozenset()
    tasks: dict[int, frozenset[str]] = field(default_factory=dict)
    batch_teaches: bool = False
    frames: dict[str, tuple[str, int]] = field(default_factory=dict)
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
        tasks=frozenset((data.get("options") or {}).get("tasks") or ()),
        gap_spans=None if LEFT_OUT in data else _gap_spans(data.get("videos") or []),
    )


def _gap_spans(videos: list[dict[str, Any]]) -> dict[str, tuple[int, int]]:
    """The frames each cut video of a version spans, from its ``videos`` report.

    Args:
        videos: the ``videos`` of the version (``split``, and ``first_frame`` / ``last_frame`` per segment).

    Returns:
        Video id -> (first frame, last frame), for the videos the version cut.
    """
    spans: dict[str, tuple[int, int]] = {}
    for video in videos:
        segments = video.get("segments") or []
        if video.get("split") and segments:
            first = min(int(s["first_frame"]) for s in segments)
            spans[str(video["video"])] = (first, max(int(s["last_frame"]) for s in segments))
    return spans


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
        file_stamp(project_dir / TASKS_FILE),
        file_stamp(project_dir / PROJECT_FILE),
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
    records = manifest.all_readonly()
    state = _Current(
        stamps,
        not _racy(stamps),
        {r.id: r.status for r in records},
        drawing,
        _tasks_of(project_dir),
        bool(read_json_object(project_dir / PROJECT_FILE).get("batch_teaches")),
        {r.id: (r.video, r.frame) for r in records if r.video and r.frame is not None},
    )
    if not state.trusted:
        return state, labels
    with _GUARD:
        _PROJECTS[key] = state
        _PROJECTS.move_to_end(key)
        while len(_PROJECTS) > MAX_PROJECTS:
            _PROJECTS.popitem(last=False)
    return state, labels


def _tasks_of(project_dir: Path) -> dict[int, frozenset[str]]:
    """The images of each task of a project, as saved (read only: a project without tasks.json stays so).

    Args:
        project_dir: the project's folder.

    Returns:
        Task id -> its image ids; empty when the project has no ``tasks.json``.
    """
    data = cached_read(project_dir / TASKS_FILE, read_json)
    if not isinstance(data, dict):
        return {}
    return {int(t["id"]): frozenset(t.get("images") or ()) for t in data.get("tasks") or []}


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
    by its own rules counts only once its labels change (#4494). The rules of the split apply as when it was
    made again (#4527): only the images of the tasks the version chose, without those with a label accepted
    in a batch and not checked when the project keeps them out. A version made before it kept what it left
    out also leaves out the frames inside the videos it cut (the safety gap).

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
    chosen = _chosen(frozen, state)
    return [
        image_id
        for image_id in labels
        if state.status.get(image_id) == ACTIVE
        and image_id not in skipped
        and (chosen is None or image_id in chosen)  # another task: not in the version made again (#4527)
        and image_id not in state.drawing  # not complete yet: the split leaves it out (#3671)
        and not has_pending(labels[image_id])  # a suggestion waiting for review is not ground truth yet
        and teaches(labels[image_id], state.batch_teaches)  # accepted in a batch, kept out (#4072, #4527)
        and not _in_gap(frozen, state, image_id)
        and (after := _hash_now(hashes, task, labels, image_id, points))
        and left.get(image_id) != after
    ]


def _chosen(frozen: Frozen, state: _Current) -> frozenset[str] | None:
    """The images a version made again would take from: those of the tasks it chose (#4527).

    Args:
        frozen: what the version froze (its chosen tasks; none: every task).
        state: the project now (its tasks).

    Returns:
        Their ids, or None when the version took every task (every image counts: an image of no task yet
        joins one when the tasks are read, #4527).
    """
    if not frozen.tasks:
        return None
    return frozenset().union(*(state.tasks.get(t, frozenset()) for t in frozen.tasks))


def _in_gap(frozen: Frozen, state: _Current, image_id: str) -> bool:
    """Whether a frame lies inside a video the version cut, for a version that did not keep what it left out.

    Args:
        frozen: what the version froze (``gap_spans``: None for a version that kept them).
        state: the project now (the frames of videos).
        image_id: the image.

    Returns:
        True for a frame between the first and last frames of a cut video of an older version.
    """
    if not frozen.gap_spans or image_id not in state.frames:
        return False
    video, frame = state.frames[image_id]
    span = frozen.gap_spans.get(video)
    return span is not None and span[0] <= frame <= span[1]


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
        tasks=frozenset((data.get("options") or {}).get("tasks") or ()),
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
