"""Sending images to CVAT: new tasks with their images or video, and their labels."""

from __future__ import annotations

import mimetypes
import time
from pathlib import Path
from typing import Any

from activelabel.images.manifest import ImageRecord
from activelabel.jobs.jobs import check_cancelled
from activelabel.labels.model import Label
from activelabel.sync.contract import ToolError, ToolSettings
from activelabel.sync.cvat.api import (
    BATCH,
    MAX_POLLS,
    POLL_INTERVAL,
    UPLOAD_TIMEOUT,
    Api,
    log,
    wait_between_checks,
)
from activelabel.sync.cvat.attributes import AttributeMap
from activelabel.sync.cvat.http import RemoteNotFound
from activelabel.sync.cvat.remote_base import CvatBase
from activelabel.sync.cvat.shapes import labels_to_cvat, skeleton_parts
from activelabel.sync.remote import RemoteTask
from activelabel.workspace.projects import Project


def whole_selection(batch: list[tuple[ImageRecord, Path, list[Label]]], selection: dict[str, Any]) -> bool:
    """Whether the images of a video task are still every frame of its selection, in order.

    CVAT makes one frame per selected frame of the video; a task that lost a frame (deleted for good)
    would not match it, so its frames are sent as images.

    Args:
        batch: For each image its record (``frame``: index in the video, when known), file and labels.
        selection: The selection of the video ``{start, stop, step}`` (video frame indices, stop included).

    Returns:
        True when the frames of the records are exactly the selected ones (or, when a record does not
        know its frame, when there are as many images as selected frames).
    """
    start, stop = int(selection.get("start") or 0), int(selection["stop"])
    wanted = list(range(start, stop + 1, max(int(selection.get("step") or 1), 1)))
    frames = [rec.frame for rec, _, _ in batch]
    if any(f is None for f in frames):
        return len(frames) == len(wanted)
    return frames == wanted


class CvatUpload(CvatBase):
    """Uploads to a CVAT project: tasks created with their images (or a video) and their first labels."""

    # -- add --
    def add(
        self,
        settings: ToolSettings,
        remote_id: str,
        project: Project,
        images: list[tuple[ImageRecord, Path, list[Label]]],
    ) -> dict[str, str]:
        """Upload the images in tasks of ``BATCH``, then write their labels; return ``{image_id: key}``.

        Args:
            settings: Address and login of the CVAT server.
            remote_id: The CVAT project id.
            project: The ActiveLabel project (its id is part of the task names).
            images: For each image its record, the file to upload and its labels (relative 0..1).

        Returns:
            The key ``"<task_id>:<frame>"`` of each image id.
        """
        api = self._api(settings)
        classes = [lb.label for _, _, labels in images for lb in labels]
        ids = self._ensure(api, remote_id, classes, project)
        attrs = self._attribute_map(api, remote_id, ids, project.attribute_specs(), classes)
        keys: dict[str, str] = {}
        for n, start in enumerate(range(0, len(images), BATCH), 1):
            name = f"ActiveLabel {project.id} added {n} ({time.strftime('%Y-%m-%d')})"
            _, added = self._create_task(
                api, remote_id, name, None, images[start : start + BATCH], ids, None, attrs
            )
            keys.update(added)
        return keys

    def add_task(
        self,
        settings: ToolSettings,
        remote_id: str,
        project: Project,
        name: str,
        job_size: int | None,
        images: list[tuple[ImageRecord, Path, list[Label]]],
        video: tuple[Path, dict[str, Any]] | None = None,
    ) -> tuple[RemoteTask, dict[str, str]]:
        """One CVAT task with these images in this order, ``segment_size = job_size``, and their labels.

        ``video``: ``(video file, {start, stop, step})`` for a task made from a video (docs/VIDEO.md):
        the original video is sent with the same selection, so frame *i* of the CVAT task is image *i*.
        When the task no longer has every frame of the selection (one was deleted for good), the frames
        go as images instead (:func:`whole_selection`).

        Args:
            settings: Address and login of the CVAT server.
            remote_id: The CVAT project id.
            project: The ActiveLabel project.
            name: The name of the new task.
            job_size: Frames per job (``segment_size``); None for a single job.
            images: For each image its record, the file to upload and its labels (relative 0..1).
            video: The video file and its selection, or None for a task made of images.

        Returns:
            The task as CVAT has it and the key ``"<task_id>:<frame>"`` of each image id.
        """
        api = self._api(settings)
        classes = [lb.label for _, _, labels in images for lb in labels]
        ids = self._ensure(api, remote_id, classes, project)
        attrs = self._attribute_map(api, remote_id, ids, project.attribute_specs(), classes)
        tid, keys = self._create_task(api, remote_id, name, job_size, images, ids, video, attrs)
        return self._task(api, api.get(f"/api/tasks/{tid}")), keys

    def _create_task(
        self,
        api: Api,
        rid: str,
        name: str,
        job_size: int | None,
        batch: list[tuple[ImageRecord, Path, list[Label]]],
        ids: dict[str, int],
        video: tuple[Path, dict[str, Any]] | None = None,
        attrs: AttributeMap | None = None,
    ) -> tuple[str, dict[str, str]]:
        """Create a task in the project and fill it; delete it again when filling fails.

        Args:
            api: The REST client.
            rid: The CVAT project id.
            name: The name of the new task.
            job_size: Frames per job (``segment_size``); None for a single job.
            batch: For each image its record, the file to upload and its labels (relative 0..1).
            ids: CVAT label id of each class name.
            video: The video file and its selection, or None for a task made of images.
            attrs: The project attributes on the CVAT labels, or None when the project has none.

        Returns:
            The id of the new task and the key ``"<task_id>:<frame>"`` of each image id.
        """
        body: dict[str, Any] = {"name": name, "project_id": int(rid)}
        if job_size:
            body["segment_size"] = int(job_size)
            body["overlap"] = 0  # CVAT repeats frames between jobs of a video by default
        every = [lb for _, _, labels in batch for lb in labels]
        specs = self._pose_specs(api, rid, ids, every)
        skeletons = skeleton_parts(self._label_rows(api, rid)) if any(lb.keypoints for lb in every) else {}
        task = api.request("POST", "/api/tasks", json=body)
        tid = task["id"]
        try:
            return self._populate_task(api, tid, job_size, batch, ids, video, specs, skeletons, attrs)
        except Exception:
            self._discard_task(api, tid)  # a retry must not leave empty tasks (they count in the plan)
            raise

    @staticmethod
    def _discard_task(api: Api, tid: Any) -> None:
        """Delete a task whose creation failed half way (best effort: the original error is what matters).

        Args:
            api: The REST client.
            tid: The CVAT task id.
        """
        try:
            api.request("DELETE", f"/api/tasks/{tid}")
        except Exception:  # noqa: BLE001 - never hide the real failure
            log.warning("could not delete the half-made CVAT task %s", tid)

    def _populate_task(
        self,
        api: Api,
        tid: Any,
        job_size: int | None,
        batch: list[tuple[ImageRecord, Path, list[Label]]],
        ids: dict[str, int],
        video: tuple[Path, dict[str, Any]] | None,
        specs: dict[int, int] | None = None,
        skeletons: dict[int, list[int]] | None = None,
        attrs: AttributeMap | None = None,
    ) -> tuple[str, dict[str, str]]:
        """Upload the images (or the video) to an empty task and write the labels.

        Args:
            api: The REST client.
            tid: The CVAT task id.
            job_size: Frames per job; when set, CVAT must keep the order of the images.
            batch: For each image its record, the file to upload and its labels (relative 0..1).
            ids: CVAT label id of each class name.
            video: The video file and its selection, or None to upload the images.
            specs: Id of the :data:`VISIBILITY` attribute of each CVAT label that has one.
            skeletons: The sublabels of each skeleton label (poses of those classes become skeletons).
            attrs: The project attributes on the CVAT labels, or None when the project has none.

        Returns:
            The task id as text and the key ``"<task_id>:<frame>"`` of each image id.

        Raises:
            ToolError: CVAT did not register an image or changed the order of the images.
        """
        if video is not None and whole_selection(batch, video[1]):
            return self._fill_from_video(api, tid, video, batch, ids, specs, skeletons, attrs)
        names: dict[str, str] = {}  # image id -> file name in CVAT (unique inside the task)
        for rec, _, _ in batch:
            name = rec.name if rec.name not in names.values() else f"{rec.id}_{Path(rec.name).name}"
            names[rec.id] = name
        handles = []
        try:
            files = []
            for i, (rec, path, _) in enumerate(batch):
                fh = open(path, "rb")  # noqa: SIM115 - closed in the finally below
                handles.append(fh)
                mime = mimetypes.guess_type(names[rec.id])[0] or "application/octet-stream"
                files.append((f"client_files[{i}]", (names[rec.id], fh, mime)))
            answer = api.request(
                "POST",
                f"/api/tasks/{tid}/data",
                data={"image_quality": 95, "sorting_method": "predefined"},
                files=files,
                timeout=UPLOAD_TIMEOUT,
            )
        finally:
            for fh in handles:
                fh.close()
        self._wait_ready(api, tid, (answer or {}).get("rq_id") if isinstance(answer, dict) else None)
        frames = self._frames(api, tid)
        by_name = {str(fr["name"]): i for i, fr in enumerate(frames)}
        keys: dict[str, str] = {}
        shapes: list[dict[str, Any]] = []
        tags: list[dict[str, Any]] = []
        for position, (rec, _, labels) in enumerate(batch):
            frame = by_name.get(names[rec.id])
            if frame is None:
                raise ToolError(
                    f"CVAT did not register the image '{rec.name}': upload again.",
                    "cvat_image_not_registered",
                    name=rec.name,
                )
            if job_size and frame != position:  # jobs only match when the order is kept
                raise ToolError(
                    f"CVAT changed the order of the images of task {tid}: its jobs would not match.",
                    "cvat_order_changed",
                )
            keys[rec.id] = f"{tid}:{frame}"
            s, t = labels_to_cvat(
                labels,
                ids,
                frame,
                int(frames[frame]["width"]),
                int(frames[frame]["height"]),
                specs,
                skeletons,
                attrs=attrs,
            )
            shapes += s
            tags += t
        if shapes or tags:
            api.request(
                "PUT",
                f"/api/tasks/{tid}/annotations",
                json={"version": 0, "tags": tags, "shapes": shapes, "tracks": []},
            )
        return str(tid), keys

    def _fill_from_video(
        self,
        api: Api,
        tid: Any,
        video: tuple[Path, dict[str, Any]],
        batch: list[tuple[ImageRecord, Path, list[Label]]],
        ids: dict[str, int],
        specs: dict[int, int] | None = None,
        skeletons: dict[int, list[int]] | None = None,
        attrs: AttributeMap | None = None,
    ) -> tuple[str, dict[str, str]]:
        """Send the original video with the task's selection; map frame *i* to image *i*.

        Args:
            api: The REST client.
            tid: The CVAT task id.
            video: The video file and its selection ``{start, stop, step[, name]}`` (video frame indices).
            batch: For each image its record, the file (not used here) and its labels (relative 0..1).
            ids: CVAT label id of each class name.
            specs: Id of the :data:`VISIBILITY` attribute of each CVAT label that has one.
            skeletons: The sublabels of each skeleton label (poses of those classes become skeletons).
            attrs: The project attributes on the CVAT labels, or None when the project has none.

        Returns:
            The task id as text and the key ``"<task_id>:<frame>"`` of each image id.

        Raises:
            ToolError: CVAT made a different number of frames than the task has images.
        """
        path, sel = video
        data = {
            "image_quality": 95,
            "start_frame": int(sel.get("start") or 0),
            "stop_frame": int(sel["stop"]),
            "frame_filter": f"step={int(sel.get('step') or 1)}",
        }
        # the original file name (the project stores videos under their content id)
        name = Path(str(sel.get("name") or path.name)).name
        mime = mimetypes.guess_type(name)[0] or "video/mp4"
        with path.open("rb") as fh:
            answer = api.request(
                "POST",
                f"/api/tasks/{tid}/data",
                data=data,
                files=[("client_files[0]", (name, fh, mime))],
                timeout=UPLOAD_TIMEOUT,
            )
        self._wait_ready(api, tid, (answer or {}).get("rq_id") if isinstance(answer, dict) else None)
        frames = self._frames(api, tid)
        if len(frames) != len(batch):
            raise ToolError(
                f"CVAT made {len(frames)} frames from the video of task {tid}, the task has {len(batch)}: "
                "its jobs would not match.",
                "cvat_frames_mismatch",
                frames=len(frames),
                expected=len(batch),
            )
        keys: dict[str, str] = {}
        shapes: list[dict[str, Any]] = []
        tags: list[dict[str, Any]] = []
        for frame, (rec, _, labels) in enumerate(batch):
            keys[rec.id] = f"{tid}:{frame}"
            s, t = labels_to_cvat(
                labels,
                ids,
                frame,
                int(frames[frame]["width"]),
                int(frames[frame]["height"]),
                specs,
                skeletons,
                attrs=attrs,
            )
            shapes += s
            tags += t
        if shapes or tags:
            api.request(
                "PUT",
                f"/api/tasks/{tid}/annotations",
                json={"version": 0, "tags": tags, "shapes": shapes, "tracks": []},
            )
        return str(tid), keys

    @staticmethod
    def _wait_ready(api: Api, tid: Any, rq_id: str | None) -> None:
        """Poll until CVAT has processed the uploaded data (``/api/requests`` or the task status).

        Args:
            api: The REST client.
            tid: The CVAT task id.
            rq_id: The id of the CVAT request that processes the data; None to follow the task status.

        Raises:
            ToolError: CVAT reports a failure or does not finish within ``MAX_POLLS`` checks.
            Cancelled: the job was canceled while waiting (checked before each poll and during the pauses).
        """
        for _ in range(MAX_POLLS):
            check_cancelled()
            done = failed = False
            message = ""
            data: dict[str, Any] | None = None
            if rq_id:
                try:
                    data = api.get(f"/api/requests/{rq_id}") or {}
                except ToolError as err:
                    if not isinstance(err, RemoteNotFound):
                        raise
                    rq_id = None  # older CVAT: use the task status
                else:
                    state = str(data.get("status", "")).lower()
                    done, failed, message = (
                        state == "finished",
                        state == "failed",
                        str(data.get("message") or ""),
                    )
            if not rq_id:
                data = api.get(f"/api/tasks/{tid}/status") or {}
                state = str(data.get("state", "")).lower()
                done, failed, message = state == "finished", state == "failed", str(data.get("message") or "")
            if failed:
                raise ToolError(
                    f"CVAT could not process the uploaded images: {message[:200] or 'unknown error'}",
                    "cvat_processing_failed",
                )
            if done:
                return
            wait_between_checks(POLL_INTERVAL)
        raise ToolError(
            "CVAT took too long to process the uploaded images: try again later.", "cvat_processing_timeout"
        )
