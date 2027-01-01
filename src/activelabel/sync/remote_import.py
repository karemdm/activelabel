"""Importing a remote task as a local one, with its video and the link between both sides."""

from __future__ import annotations

import contextlib
import hashlib
import shutil
import tempfile
import uuid
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any, BinaryIO

from activelabel.annotations import links
from activelabel.core.constants import EXCLUDED
from activelabel.core.storage import DamagedFile
from activelabel.images.ingest import ingest_files
from activelabel.images.manifest import ImageRecord, Manifest
from activelabel.images.video import VideoStore, probe
from activelabel.jobs.jobs import Cancelled
from activelabel.labels.model import Label
from activelabel.sync import diff as diffing
from activelabel.sync.constants import log
from activelabel.sync.contract import ToolError, ToolSettings
from activelabel.sync.remote import RemoteInfo, RemoteItem, RemoteProject, match_by_name
from activelabel.workspace.origin import read_origin
from activelabel.workspace.projects import Project, ProjectStore
from activelabel.workspace.tasks_store import ImageTask, TaskStore


def clean_project_labels(project: Project, labels: list[Label]) -> list[Label]:
    """Labels cleaned like any pulled labels (classes and geometry of the project).

    Args:
        project: The project whose classes and task apply.
        labels: The labels to clean.

    Returns:
        The labels that are valid in the project (the problems found are dropped).
    """
    return diffing.clean_labels(project, labels)[0]


def key_task(key: str) -> str:
    """Remote task of an item key (``"<task>:<frame>"`` in CVAT).

    Args:
        key: Key of a remote item.

    Returns:
        The part of the key before the colon.
    """
    return str(key).partition(":")[0]


def key_frame(key: str) -> int:
    """Frame number of an item key (``"<task>:<frame>"`` in CVAT).

    Args:
        key: Key of a remote item.

    Returns:
        The part of the key after the colon (0 when there is none).
    """
    return int(str(key).partition(":")[2] or 0)


def video_of(project_dir: Path, task: ImageTask) -> tuple[Path, dict[str, Any]] | None:
    """The original video and selection of a task made from a video (None for an image task).

    Args:
        project_dir: Folder of the project.
        task: The local task.

    Returns:
        ``(video file, selection with the video name)``, or None when the task is not made from a
        video, the video is no longer there, or frames nearly equal to the one before them were left out
        (``skipped``: the frames are no longer one every ``step``, so they are sent as images).
    """
    source = task.source or {}
    if not source.get("video") or source.get("skipped"):
        return None
    store = VideoStore(project_dir)
    try:
        info = store.get(str(source["video"]))
        path = store.file(info)
    except KeyError:
        return None  # video gone: send the frames as images
    except DamagedFile:
        log.warning(
            "Video store of %s is damaged: sending the frames of task %s as images",
            project_dir,
            task.id,
            exc_info=True,
        )
        return None
    return (path, {**source, "name": info.name}) if path.exists() else None


def new_task_items(
    remote: RemoteProject, settings: ToolSettings, project: Project, rt: str, items: list[RemoteItem]
) -> list[dict[str, Any]]:
    """Frames of a task added in the tool, in order, deleted ones included (flagged ``deleted``).

    Deleted frames are brought too, as excluded images, so the task keeps the tool's positions and
    its jobs match one to one.

    Args:
        remote: The tool's remote adapter.
        settings: Login of the tool.
        project: The project (its task and classes clean the labels).
        rt: Id of the remote task.
        items: The remote items read now.

    Returns:
        ``{key, name, labels, deleted?}`` of every frame of the task, in frame order.
    """
    out: list[dict[str, Any]] = [
        {
            "key": it.key,
            "name": it.file_name,
            "labels": [lb.as_dict() for lb in clean_project_labels(project, it.labels)],
        }
        for it in items
        if key_task(it.key) == rt
    ]
    present = {x["key"] for x in out}
    for frame, (name, deleted) in enumerate(remote.frames(settings, rt)):
        key = f"{rt}:{frame}"
        if deleted and key not in present:
            out.append({"key": key, "name": name, "labels": [], "deleted": True})
    return sorted(out, key=lambda x: key_frame(x["key"]))


def import_remote_task(
    store: ProjectStore,
    project_id: int,
    tool: str,
    settings: ToolSettings,
    remote: RemoteProject,
    spec: dict[str, Any],
    new_items: list[dict[str, Any]],
    items: dict[str, dict[str, Any]],
    tmap: dict[str, Any],
    remote_jobs: dict[str, str] | None = None,
    warnings: list[str] | None = None,
    on_frame: Callable[[], None] | None = None,
    as_images: list[str] | None = None,
    rejected: list[dict[str, str]] | None = None,
) -> int:
    """A task added in the tool becomes a local task: download its frames, labels, link. Returns 1 or 0.

    ``remote_jobs`` is ``{job number: remote job id}`` for the link's tasks mapping. A video task also
    brings its original video (``remote.video_source``): the local task is then made from the video
    (docs/VIDEO.md); when that is not possible the task stays as images and ``warnings`` gets a note.

    Args:
        store: projects.
        project_id: the project.
        tool: ``cvat``.
        settings: login of the tool.
        remote: the tool's remote adapter.
        spec: the planned task (``remote_task``, ``name``, ``job_size``).
        new_items: the frames of the remote task (see :func:`new_task_items`).
        items: the ``items`` of the link; receives the entries of the imported images.
        tmap: the ``tasks`` of the link; receives the new local task.
        remote_jobs: ``{job number: remote job id}`` of the task.
        warnings: list that receives notes about problems that do not stop the import.
        on_frame: called after each frame is downloaded (the job's progress).
        as_images: list that receives the name of the task when its video was expected but not used.
        rejected: list that receives the frames that are not readable images (``{name, reason}``).

    Returns:
        1 when a local task was created, 0 when there was nothing to import.
    """
    project_dir = store.dir(project_id)
    manifest = Manifest(project_dir)
    tstore = TaskStore(project_dir)
    ordered = sorted(new_items, key=lambda x: key_frame(x["key"]))
    if not ordered:
        return 0
    scratch = Path(tempfile.mkdtemp(prefix="activelabel-frames-"))
    try:
        paths = _download_frames(remote, settings, spec["remote_task"], ordered, scratch, on_frame)
        with tstore.locked():
            tstore.ensure()  # a project without tasks.json would put the new images in a "Task 1" of its own
            report = ingest_files(manifest, _open_frames(ordered, paths))
            if rejected is not None:
                rejected.extend(report.rejected)
            ids = list(report.ids)
            if not ids:
                return 0
            task = tstore.create(str(spec["name"] or "") or None, spec.get("job_size"), ids)
            placed = _placed(ordered, report.per_file)
            _attach_video(
                project_dir, tstore, manifest, remote, settings, spec, task, ids, placed, warnings, as_images
            )
    finally:
        shutil.rmtree(scratch, ignore_errors=True)
    pulled: dict[str, list[Label]] = {}
    removed: list[str] = []
    for image_id, x in placed.items():
        if image_id not in ids:  # a frame identical to an image the project already has: linked, not pulled
            if image_id not in items and not x.get("deleted"):
                items[image_id] = links.base_entry(str(x["key"]), [Label.from_dict(lb) for lb in x["labels"]])
            continue
        if x.get("deleted"):
            removed.append(image_id)
            items[image_id] = links.base_entry(str(x["key"]), [], removed=True)
            continue
        pulled[image_id] = [Label.from_dict(lb) for lb in x["labels"]]
        items[image_id] = links.base_entry(str(x["key"]), pulled[image_id])
    if removed:  # deleted frames stay in the task (same positions, same jobs) as excluded images
        manifest.set_status(removed, EXCLUDED, f"deleted in {tool}")
    if any(pulled.values()):
        diffing.apply(store, project_id, manifest, list(pulled), pulled, "sync")
    tmap[str(task.id)] = {
        "remote_task": str(spec["remote_task"]),
        "name": task.name,
        "jobs": dict(remote_jobs or {}),
    }
    return 1


def _download_frames(
    remote: RemoteProject,
    settings: ToolSettings,
    remote_task: str,
    ordered: list[dict[str, Any]],
    folder: Path,
    on_frame: Callable[[], None] | None,
) -> list[Path]:
    """Download every frame of a remote task to a folder, one at a time (memory stays at one frame).

    All frames are on disk before anything is written to the project, so a failed download leaves
    the project untouched.

    Args:
        remote: the tool's remote adapter.
        settings: login of the tool.
        remote_task: the remote task.
        ordered: the remote items of the task, in frame order.
        folder: where the frames are written.
        on_frame: called after each frame is downloaded.

    Returns:
        The path of each frame, same order as ``ordered``.
    """
    paths: list[Path] = []
    for index, x in enumerate(ordered):
        path = folder / f"{index}.frame"
        path.write_bytes(remote.frame(settings, remote_task, key_frame(x["key"])))
        paths.append(path)
        if on_frame is not None:
            on_frame()
    return paths


def _open_frames(ordered: list[dict[str, Any]], paths: list[Path]) -> Iterator[tuple[str, BinaryIO]]:
    """The downloaded frames as ``(name, stream)`` pairs, each file open only while it is stored.

    Args:
        ordered: The remote items of the task, in frame order.
        paths: The downloaded file of each item.

    Yields:
        The name of the frame and its open stream.
    """
    for x, path in zip(ordered, paths, strict=True):
        with path.open("rb") as stream:
            yield str(x["name"]), stream


def _placed(ordered: list[dict[str, Any]], per_file: list[str | None]) -> dict[str, dict[str, Any]]:
    """Remote items by the image each one became (items are paired by position, never by file name).

    Two frames with the same base name in different folders stay apart, and a frame identical to an
    image the project already has is paired with that image. When two items give the same image the
    first one wins.

    Args:
        ordered: The remote items of the task, in frame order.
        per_file: The image id each item became (None when it was not stored), same order.

    Returns:
        ``{image_id: item}``.
    """
    placed: dict[str, dict[str, Any]] = {}
    for item, image_id in zip(ordered, per_file, strict=True):
        if image_id:
            placed.setdefault(image_id, item)
    return placed


def _attach_video(
    project_dir: Path,
    tstore: TaskStore,
    manifest: Manifest,
    remote: RemoteProject,
    settings: ToolSettings,
    spec: dict[str, Any],
    task: ImageTask,
    ids: list[str],
    placed: dict[str, dict[str, Any]],
    warnings: list[str] | None,
    as_images: list[str] | None = None,
) -> None:
    """Bring the original video of a remote video task and make the local task a task from a video.

    Never fails the import: without the video (not a video task, tool without the feature, download or
    probe problem, selection that does not fit) the task stays as images, with a warning when a video
    was expected. Only a canceled job stops here.

    Args:
        project_dir: Folder of the project.
        tstore: Tasks of the project.
        manifest: Images of the project.
        remote: The tool's remote adapter.
        settings: Login of the tool.
        spec: The planned task (``remote_task``, ``name``).
        task: The local task that was created.
        ids: Ids of the images of that task.
        placed: The remote item of every image (see :func:`_placed`).
        warnings: List that receives notes when the video is not used; None to skip them.
        as_images: List that receives the task name when the video was expected but not used (the import
            report turns it into the ``video_as_images`` problem); None to skip it.

    Raises:
        Cancelled: the job was canceled while the tool was preparing the video.
    """
    name = str(spec.get("name") or spec["remote_task"])
    folder = Path(tempfile.mkdtemp(prefix="activelabel-video-"))
    tmp: Path | None = None
    try:
        try:
            found = remote.video_source(settings, str(spec["remote_task"]), folder)
        except Cancelled:
            raise  # the person stopped the job: not a missing video
        except Exception as err:  # noqa: BLE001 - the frames are already imported
            log.warning("video of remote task %s not downloaded: %s", spec["remote_task"], err)
            found = None
            if as_images is not None:
                as_images.append(name)
            if warnings is not None:
                warnings.append(
                    f"The original video of task '{name}' could not be downloaded: it stays as images."
                )
        if found is None:
            return
        path, sel = found
        try:
            start, stop, step = int(sel["start"]), int(sel["stop"]), max(1, int(sel["step"]))
            fps, frames, _, _ = probe(path)
            if not 0 <= start <= stop < frames:
                raise ValueError("selection outside the video")
            digest = hashlib.sha256()
            with path.open("rb") as stream:
                for chunk in iter(lambda: stream.read(1 << 20), b""):
                    digest.update(chunk)
            video_id = digest.hexdigest()[:16]
            videos = VideoStore(project_dir)
            videos.folder.mkdir(parents=True, exist_ok=True)
            tmp = videos.folder / f".upload-{uuid.uuid4().hex}{path.suffix}"
            shutil.copyfile(path, tmp)
            info = videos.add(path.name, path.suffix.lower() or ".mp4", tmp, video_id, path.stat().st_size)
        except (ValueError, KeyError, TypeError, OSError, ZeroDivisionError) as err:
            if tmp is not None:
                with contextlib.suppress(OSError):
                    tmp.unlink(missing_ok=True)  # the copy that ``videos.add`` did not take over
            log.warning("video of remote task %s not usable: %s", spec["remote_task"], err)
            if as_images is not None:
                as_images.append(name)
            if warnings is not None:
                warnings.append(f"The original video of task '{name}' could not be used: it stays as images.")
            return
    finally:
        shutil.rmtree(folder, ignore_errors=True)
    changes: dict[str, dict[str, Any]] = {}
    for image_id in ids:
        x = placed.get(image_id)
        if x is None:
            continue
        index = start + key_frame(x["key"]) * step
        changes[image_id] = {"video": info.id, "frame": index, "time": index / info.fps}
    manifest.update(changes)
    tstore.set_source(
        task.id, {"video": info.id, "start": start, "stop": stop, "step": step, "fps": info.fps}
    )


# -- links made by send and import ------------------------------------------------
def link_from_items(
    store: ProjectStore,
    project_id: int,
    tool: str,
    info: RemoteInfo,
    items: list[RemoteItem],
    only: list[str] | None = None,
) -> int:
    """Create (or extend) the link with ``info``, mapping project images to remote items by file name.

    Args:
        store: projects.
        project_id: the project.
        tool: ``cvat``.
        info: the remote project.
        items: its items right now.
        only: image ids to map (every image when None).

    Returns:
        How many images were mapped. The base of each is the hash of the remote labels now (cleaned like
        a pull), so anything the tool did not keep shows up as a change in the next comparison.
    """
    project_dir = store.dir(project_id)
    records: list[ImageRecord] = Manifest(project_dir).all()
    if only is not None:
        wanted = set(only)
        records = [r for r in records if r.id in wanted]
    project = store.get(project_id)
    pairs = match_by_name(records, items)
    old = links.get_link(project_dir, tool)
    keep = old is not None and str(old["remote_id"]) == str(info.id)
    entries: dict[str, dict[str, Any]] = dict(old["items"]) if old and keep else {}
    for image_id, item in pairs.items():
        entries[image_id] = links.base_entry(item.key, clean_project_labels(project, item.labels))
    record = links.new_link(info.url, info.id, info.name, entries)
    record["local_name"] = (old or {}).get("local_name", project.name) if keep else project.name
    if old and keep:
        record["created"] = old.get("created", record["created"])
    links.save_link(project_dir, tool, record)
    return len(pairs)


def link_after_import(
    store: ProjectStore, project_id: int, tool: str, settings: ToolSettings, remote: RemoteProject
) -> bool:
    """Link an imported project to the remote project (or task) it came from; returns whether it did.

    Args:
        store: projects.
        project_id: the imported project.
        tool: ``cvat``.
        settings: login of the tool.
        remote: the tool's remote adapter.

    Returns:
        True when a link was made; False when the project has no origin in that tool or
        no image could be matched.
    """
    project = store.get(project_id)
    origin = read_origin(store.dir(project_id))
    if not origin or origin.get("tool") != tool:
        return False
    rid = str(origin["remote_id"])
    try:
        info = remote.get(settings, rid)
    except ToolError:
        info = RemoteInfo(rid, str(origin.get("name", "")), str(origin.get("url", "")), 0)
    items = remote.items(settings, rid, project.task)
    return link_from_items(store, project_id, tool, info, items) > 0
