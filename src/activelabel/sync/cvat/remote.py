"""The CVAT remote: the two-way exchange of a task with a CVAT server."""

from __future__ import annotations

import copy
import mimetypes
import shutil
import time
import zipfile
from pathlib import Path
from typing import Any

from activelabel.annotate.base import ToolError, ToolSettings
from activelabel.images.manifest import ImageRecord
from activelabel.images.video import VIDEO_EXTENSIONS
from activelabel.importing import common
from activelabel.importing.common import RemoteNotFound
from activelabel.jobs.jobs import check_cancelled
from activelabel.labels.attributes import AttributeSpec, for_class
from activelabel.labels.model import Label
from activelabel.labels.tasks import Task
from activelabel.sync.cvat.api import (
    ALL,
    BATCH,
    DOWNLOAD_CHUNK,
    MAX_POLLS,
    POLL_INTERVAL,
    UPLOAD_TIMEOUT,
    _Api,
    _meta_frames,
    _meta_selection,
    _sleep,
    log,
    task_pattern,
)
from activelabel.sync.cvat.attributes import (
    AttributeMap,
    _mixed,
    _visibility_spec,
    attribute_names,
    attribute_spec,
    read_attributes,
    visibility_specs,
)
from activelabel.sync.cvat.merge import (
    ACTIONS,
    KINDS,
    _add_delta,
    _audit_task,
    _empty_patch,
    _label_payload,
    _merge_frame,
    _not_converted,
    _sendable,
    _split_key,
)
from activelabel.sync.cvat.shapes import class_id, join_parts, labels_to_cvat, shape_to_label, skeleton_parts
from activelabel.sync.cvat.tracks import _trackable, _write_tracks, track_frames, track_groups
from activelabel.sync.remote import RemoteInfo, RemoteItem, RemoteJob, RemoteTask
from activelabel.workspace.projects import Project


class CvatRemote:
    """A CVAT project, through the REST API."""

    tool = "cvat"

    # -- tasks, frames --
    def set_frames(self, settings: ToolSettings, task_id: str, delete: list[int], restore: list[int]) -> None:
        """Mark frames of a task as deleted (or not deleted any more); annotations are kept by CVAT.

        Args:
            settings: Address and login of the CVAT server.
            task_id: The CVAT task id.
            delete: Frame indices to mark as deleted.
            restore: Frame indices to mark as not deleted (wins over ``delete``).
        """
        if not delete and not restore:
            return
        api = self._api(settings)
        meta = api.get(f"/api/tasks/{task_id}/data/meta") or {}
        deleted = ({int(d) for d in meta.get("deleted_frames") or []} | set(delete)) - set(restore)
        api.request("PATCH", f"/api/tasks/{task_id}/data/meta", json={"deleted_frames": sorted(deleted)})

    def frames(self, settings: ToolSettings, task_id: str) -> list[tuple[str, bool]]:
        """``(file name, deleted)`` of every frame of a task, in order.

        Args:
            settings: Address and login of the CVAT server.
            task_id: The CVAT task id.

        Returns:
            The file name and whether the frame is deleted, one entry per frame.
        """
        meta = self._api(settings).get(f"/api/tasks/{task_id}/data/meta") or {}
        deleted = {int(d) for d in meta.get("deleted_frames") or []}
        return [(str(fr.get("name", "")), i in deleted) for i, fr in enumerate(_meta_frames(meta))]

    def check(self, settings: ToolSettings) -> str:
        """Log in to the server; return ``Connected to <url> as <user>`` (raises ToolError).

        Args:
            settings: Address and login of the CVAT server.

        Returns:
            The message ``Connected to <url> as <user>``.
        """
        api = self._api(settings)
        who = api.get("/api/users/self") or {}
        return f"Connected to {api.url} as {who.get('username') or settings.username}"

    def audit(self, settings: ToolSettings) -> dict[str, Any]:
        """Read-only inventory of the tasks of the server, per project (nothing is changed or deleted).

        Args:
            settings: Address and login of the CVAT server.

        A list the server does not offer (CVAT answers 404, as an old version or an address that is not the
        root of CVAT does) is left out and named in ``missing``; when neither list can be read the error
        says so.

        Returns:
            ``{"projects": [{id, name, url, tasks: [...]}], "loose": [{pattern, tasks: [...]}],
            "missing": [...]}``; a task is ``{id, name, size, url}``. ``loose`` holds the tasks that are in
            no project, grouped by :func:`task_pattern` of their name (the biggest group first);
            ``missing`` names the lists CVAT did not offer (``projects``, ``tasks``).

        Raises:
            ToolError: code ``cvat_audit_unavailable`` when CVAT answered 404 for both lists; any other
                failure of CVAT (login, network) as it comes.
        """
        api = self._api(settings)
        missing: list[str] = []
        try:
            listed = api.paged("/api/projects", {"sort": "id"}, ALL)
        except RemoteNotFound:
            listed, missing = [], ["projects"]
        try:
            tasks = api.paged("/api/tasks", {"sort": "id"}, ALL)
        except RemoteNotFound:
            tasks, missing = [], [*missing, "tasks"]
        if len(missing) == 2:
            raise ToolError(
                f"{api.url} did not offer the project and task lists of the CVAT API (an old CVAT, or an "
                "address that is not the root of CVAT).",
                "cvat_audit_unavailable",
                url=api.url,
            )
        projects: dict[str, dict[str, Any]] = {
            str(p["id"]): {
                "id": str(p["id"]),
                "name": str(p.get("name", "")),
                "url": f"{api.url}/projects/{p['id']}",
                "tasks": [],
            }
            for p in listed
        }
        groups: dict[str, list[dict[str, Any]]] = {}
        for t in tasks:
            if t.get("project_id"):
                # a project the account cannot list still owns the task: show it by its number
                pid = str(t["project_id"])
                projects.setdefault(
                    pid, {"id": pid, "name": "", "url": f"{api.url}/projects/{pid}", "tasks": []}
                )
                projects[pid]["tasks"].append(_audit_task(t, api.url))
            else:
                groups.setdefault(task_pattern(str(t.get("name", ""))), []).append(_audit_task(t, api.url))
        loose = [{"pattern": pattern, "tasks": found} for pattern, found in groups.items()]
        loose.sort(key=lambda g: (-len(g["tasks"]), g["pattern"]))
        return {"projects": list(projects.values()), "loose": loose, "missing": missing}

    def delete_task(self, settings: ToolSettings, task_id: str) -> None:
        """Delete a CVAT task with its frames and annotations (nothing when it is already gone).

        Args:
            settings: Address and login of the CVAT server.
            task_id: The CVAT task id.

        Raises:
            ToolError: CVAT refuses the request or cannot be reached (a missing task is not an error).
        """
        api = self._api(settings)
        try:
            api.request("DELETE", f"/api/tasks/{task_id}")
        except ToolError as err:
            if not isinstance(err, RemoteNotFound):
                raise

    def rename_task(self, settings: ToolSettings, task_id: str, name: str) -> None:
        """Change the name of a CVAT task (``PATCH /api/tasks/{id}`` with the name only).

        Args:
            settings: Address and login of the CVAT server.
            task_id: The CVAT task id.
            name: The new name.

        Raises:
            ToolError: CVAT refuses the request, the task is gone or CVAT cannot be reached.
        """
        self._api(settings).request("PATCH", f"/api/tasks/{task_id}", json={"name": name})

    def rename_project(self, settings: ToolSettings, project_id: str, name: str) -> None:
        """Change the name of a CVAT project (``PATCH /api/projects/{id}`` with the name only).

        Args:
            settings: Address and login of the CVAT server.
            project_id: The CVAT project id.
            name: The new name.

        Raises:
            ToolError: CVAT refuses the request, the project is gone or CVAT cannot be reached.
        """
        self._api(settings).request("PATCH", f"/api/projects/{project_id}", json={"name": name})

    def frame(self, settings: ToolSettings, task_id: str, frame: int) -> bytes:
        """The original image of one frame.

        Args:
            settings: Address and login of the CVAT server.
            task_id: The CVAT task id.
            frame: Index of the frame in the task.

        Returns:
            The bytes of the image in its original quality.

        Raises:
            ToolError: CVAT cannot be reached or answers with an error.
        """
        api = self._api(settings)
        try:
            r = api._http.get(  # noqa: SLF001 - raw bytes, not JSON
                f"{api.url}/api/tasks/{task_id}/data",
                params={"type": "frame", "number": str(int(frame)), "quality": "original"},
                auth=api._auth,  # noqa: SLF001
                timeout=UPLOAD_TIMEOUT,
            )
        except Exception:  # noqa: BLE001 - never echo the exception text
            raise common.unreachable(api.url) from None
        if r.status_code >= 400:
            raise ToolError(
                f"CVAT error {r.status_code} while downloading frame {frame} of task {task_id}.",
                "cvat_download_failed",
                http=r.status_code,
            )
        return bytes(r.content)

    def video_source(
        self, settings: ToolSettings, task_id: str, dest_dir: Path
    ) -> tuple[Path, dict[str, int]] | None:
        """The original video of a video task, taken from the task backup (None for an image task).

        Args:
            settings: Address and login of the CVAT server.
            task_id: The CVAT task id.
            dest_dir: Folder where the video is written (created when missing).

        Returns:
            The path of the video file and its selection ``{start, stop, step}`` (frame indices of the
            video); None when the task is not made from a video.

        Raises:
            ToolError: the backup could not be made, downloaded or does not contain the video.
            Cancelled: the job was cancelled while CVAT was making the backup.
        """
        api = self._api(settings)
        meta = api.get(f"/api/tasks/{task_id}/data/meta") or {}
        frames = list(meta.get("frames") or [])
        if len(frames) != 1 or int(meta.get("size") or 0) <= 1:
            return None
        start, stop, step = _meta_selection(meta)
        answer = api.request("POST", f"/api/tasks/{task_id}/backup/export", timeout=UPLOAD_TIMEOUT)
        rq_id = str((answer or {}).get("rq_id") or "") if isinstance(answer, dict) else ""
        if not rq_id:
            raise ToolError("CVAT did not start the task backup.", "cvat_backup_failed")
        url = ""
        for _ in range(MAX_POLLS):
            check_cancelled()
            data = api.get(f"/api/requests/{rq_id}") or {}
            state = str(data.get("status", "")).lower()
            if state == "failed":
                raise ToolError(
                    f"CVAT could not make the task backup: {str(data.get('message') or '')[:200]}",
                    "cvat_backup_failed",
                )
            if state == "finished":
                url = str(data.get("result_url") or "")
                break
            _sleep(POLL_INTERVAL)
        if not url:
            raise ToolError("CVAT did not finish the task backup in time.", "cvat_backup_timeout")
        if url.startswith("/"):
            url = f"{api.url}{url}"
        dest_dir.mkdir(parents=True, exist_ok=True)
        archive = dest_dir / "backup.zip"
        try:
            self._download_to(api, url, archive, f"the backup of task {task_id}")
            return self._extract_video(archive, dest_dir, frames, (start, stop, step))
        finally:
            archive.unlink(missing_ok=True)

    @staticmethod
    def _download_to(api: _Api, url: str, dest: Path, what: str) -> None:
        """Stream a CVAT download to ``dest`` in chunks, so that a large file never sits whole in memory.

        The caller removes a partial ``dest`` when this raises.

        Args:
            api: The REST client of the server.
            url: Absolute address of the file.
            dest: File that receives the bytes.
            what: Short description of the download, used in the error text.

        Raises:
            ToolError: CVAT cannot be reached (also in the middle of the download) or answers with an error.
        """
        try:
            r = api._http.request("GET", url, auth=api._auth, timeout=UPLOAD_TIMEOUT, stream=True)  # noqa: SLF001
        except Exception:  # noqa: BLE001 - never echo the exception text
            raise common.unreachable(api.url) from None
        try:
            if r.status_code >= 400:
                raise ToolError(
                    f"CVAT error {r.status_code} while downloading {what}.",
                    "cvat_download_failed",
                    http=r.status_code,
                )
            chunks = r.iter_content(chunk_size=DOWNLOAD_CHUNK)
            with dest.open("wb") as out:
                while True:
                    try:
                        chunk = next(chunks, None)
                    except Exception:  # noqa: BLE001 - never echo the exception text
                        raise common.unreachable(api.url) from None
                    if chunk is None:
                        break
                    out.write(chunk)
        finally:
            r.close()

    @staticmethod
    def _extract_video(
        archive: Path, dest_dir: Path, frames: list[dict[str, Any]], selection: tuple[int, int, int]
    ) -> tuple[Path, dict[str, int]]:
        """Take the original video out of a task backup.

        Args:
            archive: The downloaded backup zip.
            dest_dir: Folder where the video is written.
            frames: The ``frames`` of the task meta (one entry for a video task).
            selection: The ``(start, stop, step)`` frame selection of the task.

        Returns:
            The path of the video file and its selection ``{start, stop, step}``.

        Raises:
            ToolError: the archive is not valid or does not contain the video.
        """
        start, stop, step = selection
        try:
            with zipfile.ZipFile(archive) as zf:
                names = [n for n in zf.namelist() if n.startswith("data/") and not n.endswith("/")]
                wanted = str(frames[0].get("name") or "")
                pick = next((n for n in names if n == f"data/{wanted}"), None) or next(
                    (n for n in names if Path(n).suffix.lower() in VIDEO_EXTENSIONS), None
                )
                if pick is None:
                    raise ToolError(
                        "The task backup does not contain the original video.", "cvat_backup_invalid"
                    )
                target = dest_dir / Path(pick).name  # the name only: nothing is written outside dest_dir
                with zf.open(pick) as src, target.open("wb") as out:
                    shutil.copyfileobj(src, out)
        except zipfile.BadZipFile:
            raise ToolError(
                "The task backup from CVAT is not a valid archive.", "cvat_backup_invalid"
            ) from None
        return target, {"start": start, "stop": stop, "step": step}

    # -- helpers --
    @staticmethod
    def _api(settings: ToolSettings) -> _Api:
        """A REST client for the server in ``settings``.

        Args:
            settings: Address and login of the CVAT server.

        Returns:
            The client.
        """
        return _Api(settings)

    @staticmethod
    def _info(api: _Api, item: dict[str, Any]) -> RemoteInfo:
        """A CVAT project as a :class:`RemoteInfo`, counting the images of its tasks.

        Args:
            api: The REST client.
            item: A project as CVAT returns it (``id``, ``name``).

        Returns:
            Id, name, address and number of images of the project.
        """
        tasks = api.paged("/api/tasks", {"project_id": item["id"]}, ALL)
        images = sum(int(t.get("size") or 0) for t in tasks)
        return RemoteInfo(
            str(item["id"]), str(item.get("name", "")), f"{api.url}/projects/{item['id']}", images
        )

    @staticmethod
    def _label_rows(api: _Api, rid: str) -> list[dict[str, Any]]:
        """Every label of a project as CVAT lists it (sublabels of skeletons included).

        Args:
            api: The REST client.
            rid: The CVAT project id.

        Returns:
            The labels (``id``, ``name``, ``type``, ``attributes``, ``parent_id`` ...).
        """
        return list(api.paged("/api/labels", {"project_id": rid}, ALL))

    def _pose_specs(self, api: _Api, rid: str, ids: dict[str, int], labels: list[Label]) -> dict[int, int]:
        """The :data:`VISIBILITY` attribute of each label, added first to the labels that need it.

        A label needs it when one of ``labels`` of its class mixes visibilities 1 and 2 (the attribute is
        added to that CVAT label with ``PATCH /api/projects/{id}``; the others are not touched).

        Args:
            api: The REST client.
            rid: The CVAT project id.
            ids: CVAT label id of each class name.
            labels: The labels about to be written.

        Returns:
            ``{label id: attribute spec id}``; empty when no label is a pose.
        """
        if not any(lb.keypoints for lb in labels):
            return {}
        rows = self._label_rows(api, rid)
        specs = visibility_specs(rows)
        names = {int(r["id"]): str(r.get("name", "")) for r in rows}
        wanted = {class_id(ids, lb.label) for lb in labels if _mixed(lb)}
        need = sorted({lid for lid in wanted if lid is not None} - set(specs))
        if need:
            body = [
                {"id": lid, "name": names.get(lid, ""), "attributes": [_visibility_spec()]} for lid in need
            ]
            api.request("PATCH", f"/api/projects/{rid}", json={"labels": body})
            specs = visibility_specs(self._label_rows(api, rid))
        return specs

    def _attribute_map(
        self, api: _Api, rid: str, ids: dict[str, int], specs: list[AttributeSpec], classes: list[str]
    ) -> AttributeMap | None:
        """The project attributes on the CVAT labels, adding first the specs the labels of ``classes`` lack.

        An attribute spec the CVAT label already has (the same name, ignoring case) is reused and never
        changed; the missing ones are added with ``PATCH /api/projects/{id}`` (:func:`attribute_spec`), the
        other attributes of the label are not touched.

        Args:
            api: The REST client.
            rid: The CVAT project id.
            ids: CVAT label id of each class name.
            specs: The attributes of the project; none: nothing is read or sent and the result is None.
            classes: The classes of the labels about to be written.

        Returns:
            The map, or None when the project has no attributes.
        """
        if not specs:
            return None
        rows = self._label_rows(api, rid)
        names = {int(r["id"]): str(r.get("name", "")) for r in rows}
        have = {
            int(r["id"]): {str(a.get("name", "")).casefold() for a in r.get("attributes") or []} for r in rows
        }
        body: list[dict[str, Any]] = []
        for lid in sorted({lid for c in classes if (lid := class_id(ids, c)) is not None}):
            lacking = [
                attribute_spec(s)
                for s in for_class(specs, names.get(lid, ""))
                if s.name.casefold() not in have.get(lid, set())
            ]
            if lacking:
                body.append({"id": lid, "name": names.get(lid, ""), "attributes": lacking})
        if body:
            api.request("PATCH", f"/api/projects/{rid}", json={"labels": body})
            rows = self._label_rows(api, rid)
        return AttributeMap.build(rows, specs)

    @classmethod
    def _labels(cls, api: _Api, rid: str) -> dict[str, int]:
        """The top-level labels of a project.

        Args:
            api: The REST client.
            rid: The CVAT project id.

        Returns:
            The CVAT label id of each class name.
        """
        found = cls._label_rows(api, rid)
        out: dict[str, int] = {}
        for x in found:
            if x.get("name") and not x.get("parent_id"):
                out.setdefault(str(x["name"]), int(x["id"]))
        return out

    def find(self, settings: ToolSettings, name: str) -> RemoteInfo | None:
        """The project with exactly this name (the oldest when there are several).

        Args:
            settings: Address and login of the CVAT server.
            name: The exact project name.

        Returns:
            The project, or None when there is none with that name.
        """
        api = self._api(settings)
        found = [
            p for p in api.paged("/api/projects", {"name": name, "sort": "id"}, ALL) if p.get("name") == name
        ]
        return self._info(api, found[0]) if found else None

    def get(self, settings: ToolSettings, remote_id: str) -> RemoteInfo:
        """One project (ToolError when it is gone).

        Args:
            settings: Address and login of the CVAT server.
            remote_id: The CVAT project id.

        Returns:
            The project.
        """
        api = self._api(settings)
        return self._info(api, api.get(f"/api/projects/{remote_id}"))

    def create(self, settings: ToolSettings, project: Project) -> RemoteInfo:
        """Create the project with the classes of the ActiveLabel project (labels of type "any").

        Each label has the attributes of the project that apply to its class (:func:`attribute_spec`).

        Args:
            settings: Address and login of the CVAT server.
            project: The ActiveLabel project (its id, name, classes and attributes).

        Returns:
            The CVAT project that was created.
        """
        api = self._api(settings)
        specs = project.attribute_specs()
        body = {
            "name": f"ActiveLabel {project.id} - {project.name}",
            "labels": [_label_payload(c, specs) for c in project.classes],
        }
        return self._info(api, api.request("POST", "/api/projects", json=body))

    def classes(self, settings: ToolSettings, remote_id: str) -> dict[str, str]:
        """The top-level labels of the project by id, to notice a label renamed in CVAT (its id stays).

        Args:
            settings: Address and login of the CVAT server.
            remote_id: The CVAT project id.

        Returns:
            ``{label id: name}``.
        """
        return {str(i): n for n, i in self._labels(self._api(settings), remote_id).items()}

    def ensure_classes(self, settings: ToolSettings, remote_id: str, classes: list[str]) -> None:
        """Add the labels the project does not have yet (existing ones are not touched).

        Args:
            settings: Address and login of the CVAT server.
            remote_id: The CVAT project id.
            classes: The class names the project must have.
        """
        self._ensure(self._api(settings), remote_id, classes)

    def _ensure(self, api: _Api, rid: str, names: list[str]) -> dict[str, int]:
        """Make sure the project has a label for each name (a label that differs only in case counts).

        Args:
            api: The REST client.
            rid: The CVAT project id.
            names: The class names that must exist.

        Returns:
            The CVAT label id of each label name of the project (not only of ``names``).
        """
        ids = self._labels(api, rid)
        missing = [n for n in dict.fromkeys(names) if class_id(ids, n) is None]
        if missing:
            api.request(
                "PATCH", f"/api/projects/{rid}", json={"labels": [_label_payload(n) for n in missing]}
            )
            ids = self._labels(api, rid)
        return ids

    # -- read --
    def tasks(self, settings: ToolSettings, remote_id: str) -> list[RemoteTask]:
        """The tasks of the project (oldest first) with their jobs in frame order.

        Args:
            settings: Address and login of the CVAT server.
            remote_id: The CVAT project id.

        Returns:
            The tasks, each with its annotation jobs.
        """
        api = self._api(settings)
        out: list[RemoteTask] = []
        for t in api.paged("/api/tasks", {"project_id": remote_id, "sort": "id"}, ALL):
            out.append(self._task(api, t))
        return out

    @staticmethod
    def _task(api: _Api, t: dict[str, Any]) -> RemoteTask:
        """A CVAT task as a :class:`RemoteTask` with its annotation jobs in frame order.

        Args:
            api: The REST client.
            t: A task as CVAT returns it.

        Returns:
            The task; ``job_size`` is None when it has a single job.
        """
        tid = t["id"]
        jobs = sorted(
            (  # annotation jobs only (not ground-truth jobs)
                j
                for j in api.paged("/api/jobs", {"task_id": tid}, ALL)
                if str(j.get("type") or "annotation") == "annotation"
            ),
            key=lambda j: int(j.get("start_frame") or 0),
        )
        segment = int(t.get("segment_size") or 0)
        size = int(t.get("size") or 0)
        return RemoteTask(
            str(tid),
            str(t.get("name", "")),
            size,
            segment if segment and segment < size else None,
            f"{api.url}/tasks/{tid}",
            [
                RemoteJob(
                    str(j["id"]),
                    n,
                    int(j.get("start_frame") or 0),
                    int(j.get("stop_frame") or 0),
                    f"{api.url}/tasks/{tid}/jobs/{j['id']}",
                    str(j.get("state") or ""),
                    str(j.get("stage") or ""),
                    str((j.get("assignee") or {}).get("username") or ""),
                )
                for n, j in enumerate(jobs, 1)
            ],
        )

    def items(
        self, settings: ToolSettings, remote_id: str, task: Task, task_ids: list[str] | None = None
    ) -> list[RemoteItem]:
        """Every frame of every task of the project (or of ``task_ids``) with its shapes/tags converted.

        Tracks give one label per frame where the object is visible (see :func:`track_frames`); the polygon
        tracks of one group are one object (see :func:`track_groups`). What
        cannot be converted is counted per item in ``not_converted`` (see :func:`_not_converted`; tracks
        that are not read count once, on their first frame).

        Args:
            settings: Address and login of the CVAT server.
            remote_id: The CVAT project id.
            task: The task type of the project (classification reads tags, the others shapes).
            task_ids: Only these CVAT task ids; None for every task of the project.

        Returns:
            One item per frame that is not deleted, keyed ``"<task_id>:<frame>"``, relative 0..1 labels.
        """
        api = self._api(settings)
        rows = self._label_rows(api, remote_id)
        names = {int(r["id"]): str(r["name"]) for r in rows if r.get("name") and not r.get("parent_id")}
        specs = visibility_specs(rows)
        parts = skeleton_parts(rows)
        attr_names = attribute_names(rows)
        out: list[RemoteItem] = []
        for t in api.paged("/api/tasks", {"project_id": remote_id, "sort": "id"}, ALL):
            tid = t["id"]
            if task_ids is not None and str(tid) not in task_ids:
                continue
            meta = api.get(f"/api/tasks/{tid}/data/meta") or {}
            frames = _meta_frames(meta)
            ann = api.get(f"/api/tasks/{tid}/annotations") or {}
            per_frame: dict[int, list[Label]] = {}
            seen: dict[int, tuple[list[dict[str, Any]], list[Label | None]]] = {}
            skipped: dict[int, dict[str, int]] = {}
            for s in ann.get("shapes") or []:
                f, lid = int(s.get("frame", -1)), s.get("label_id")
                name = names.get(lid)
                if task is Task.CLASSIFICATION or name is None or not 0 <= f < len(frames):
                    continue
                why = _not_converted(s, task, parts)
                if why:
                    skipped.setdefault(f, {})[why] = skipped.get(f, {}).get(why, 0) + 1
                size = int(frames[f]["width"]), int(frames[f]["height"])
                label = shape_to_label(s, name, *size, specs.get(lid), parts.get(lid), attr_names)
                shapes_of, labels_of = seen.setdefault(f, ([], []))
                shapes_of.append(s)
                labels_of.append(label)
            per_frame = {f: join_parts(*pair) for f, pair in seen.items()}
            ids = {n: i for i, n in names.items()}
            tracked: dict[int, tuple[list[dict[str, Any]], list[Label | None]]] = {}
            readable = [tr for tr in ann.get("tracks") or [] if _trackable(tr, ids)]
            groups = track_groups(readable)
            for tr in sorted(ann.get("tracks") or [], key=lambda x: int(x.get("id") or 0)):
                name = names.get(tr.get("label_id"))
                if task is Task.CLASSIFICATION or name is None:
                    continue
                if _trackable(tr, ids) is None:  # skeleton tracks, other types: kept, not read
                    f = int(tr.get("frame") or 0)
                    skipped.setdefault(f, {})["tracks"] = skipped.get(f, {}).get("tracks", 0) + 1
                    continue
                for f, (s, _) in sorted(track_frames(tr, len(frames)).items()):
                    size = int(frames[f]["width"]), int(frames[f]["height"])
                    both = {**s, "attributes": [*(tr.get("attributes") or []), *(s.get("attributes") or [])]}
                    label = shape_to_label(both, name, *size, specs.get(tr.get("label_id")), None, attr_names)
                    if label:
                        label.track = groups.get(int(tr["id"]), [int(tr["id"])])[0]
                    shapes_of, labels_of = tracked.setdefault(f, ([], []))
                    shapes_of.append({**s, "label_id": tr.get("label_id"), "group": tr.get("group")})
                    labels_of.append(label)
            for f, pair in sorted(tracked.items()):
                per_frame.setdefault(f, []).extend(join_parts(*pair))
            if task is Task.CLASSIFICATION:
                for tag in ann.get("tags") or []:
                    f, name = int(tag.get("frame", -1)), names.get(tag.get("label_id"))
                    if name and 0 <= f < len(frames) and f not in per_frame:
                        per_frame[f] = [
                            Label(name, attributes=read_attributes(tag.get("attributes"), attr_names))
                        ]
            deleted = {int(d) for d in meta.get("deleted_frames") or []}
            for f, fr in enumerate(frames):
                if f in deleted:
                    continue
                out.append(
                    RemoteItem(
                        f"{tid}:{f}",
                        str(fr["name"]),
                        int(fr["width"]),
                        int(fr["height"]),
                        per_frame.get(f, []),
                        skipped.get(f, {}),
                    )
                )
        return out

    @staticmethod
    def _frames(api: _Api, tid: Any) -> list[dict[str, Any]]:
        """The frames of a task (see :func:`_meta_frames`).

        Args:
            api: The REST client.
            tid: The CVAT task id.

        Returns:
            One dict per frame with ``name``, ``width`` and ``height``.
        """
        meta = api.get(f"/api/tasks/{tid}/data/meta") or {}
        return _meta_frames(meta)

    # -- write --
    def write(
        self, settings: ToolSettings, remote_id: str, project: Project, updates: dict[str, list[Label]]
    ) -> None:
        """Write the labels of the updated frames; other frames stay as they are.

        Only what changed is sent, as differences (``PATCH .../annotations?action=delete|update|create``):
        a shape matched with a label keeps its id and everything CVAT has for it (an edited one gets
        only the new points), shapes or tags ActiveLabel does not convert are kept, and only objects
        read just before can be deleted, so what someone draws in CVAT meanwhile stays (module
        docstring). Labels with the id of a track of the task go into that track (see
        :func:`_write_tracks`), which is updated in place; the other tracks are not sent.

        Args:
            settings: Address and login of the CVAT server.
            remote_id: The CVAT project id.
            project: The ActiveLabel project (its task type decides what is converted).
            updates: The new labels (relative 0..1) of each updated image, keyed ``"<task_id>:<frame>"``.

        Raises:
            ToolError: A key is not valid or names a frame the task does not have.
        """
        api = self._api(settings)
        by_task: dict[int, dict[int, list[Label]]] = {}
        for key, labels in updates.items():
            tid, frame = _split_key(key)
            by_task.setdefault(tid, {})[frame] = labels
        wanted = [lb.label for per in by_task.values() for labels in per.values() for lb in labels]
        ids = self._ensure(api, remote_id, wanted)
        every = [lb for per in by_task.values() for labels in per.values() for lb in labels]
        attrs = self._attribute_map(api, remote_id, ids, project.attribute_specs(), wanted)
        pose = project.task is Task.KEYPOINTS
        specs = self._pose_specs(api, remote_id, ids, every) if pose else {}
        skeletons = skeleton_parts(self._label_rows(api, remote_id)) if pose else {}
        for tid, per in by_task.items():
            frames = self._frames(api, tid)
            for frame in per:
                if not 0 <= frame < len(frames):
                    raise ToolError(
                        f"CVAT task {tid} has no frame {frame}: synchronise again.", "sync_remote_changed"
                    )
            ann = api.get(f"/api/tasks/{tid}/annotations") or {}
            patch = _empty_patch()
            old_tracks = ann.get("tracks") or []
            tracks = copy.deepcopy(old_tracks)
            if project.task is not Task.CLASSIFICATION:
                used = [int(x.get("group") or 0) for x in [*(ann.get("shapes") or []), *old_tracks]]
                per = _write_tracks(tracks, per, ids, frames, specs, attrs, max(used, default=0) + 1)
            patch["update"]["tracks"] = [
                new for new, old in zip(tracks, old_tracks, strict=False) if new != old
            ]
            patch["create"]["tracks"] = tracks[len(old_tracks) :]
            for frame, labels in per.items():
                size = (int(frames[frame]["width"]), int(frames[frame]["height"]))
                old_shapes = [s for s in ann.get("shapes") or [] if s.get("frame") == frame]
                old_tags = [t for t in ann.get("tags") or [] if t.get("frame") == frame]
                new_shapes, new_tags = _merge_frame(
                    old_shapes, old_tags, labels, ids, frame, size, project.task, specs, skeletons, attrs
                )
                _add_delta(patch, "shapes", old_shapes, new_shapes)
                _add_delta(patch, "tags", old_tags, new_tags)
            self._send_patch(api, tid, patch, int(ann.get("version") or 0))

    @staticmethod
    def _send_patch(
        api: _Api, tid: int, patch: dict[str, dict[str, list[dict[str, Any]]]], version: int
    ) -> None:
        """Send the changes of a task: one ``PATCH`` per action that has something (delete, update, create).

        Args:
            api: The REST client.
            tid: The CVAT task id.
            patch: The objects to delete, update and create, see :func:`_empty_patch`.
            version: The ``version`` of the annotations as read.
        """
        for action in ACTIONS:
            body = {kind: [_sendable(x) for x in patch[action][kind]] for kind in KINDS}
            if any(body[kind] for kind in KINDS):
                api.request(
                    "PATCH",
                    f"/api/tasks/{tid}/annotations",
                    params={"action": action},
                    json={"version": version, **body},
                )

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
        ids = self._ensure(api, remote_id, classes)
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
        ids = self._ensure(api, remote_id, classes)
        attrs = self._attribute_map(api, remote_id, ids, project.attribute_specs(), classes)
        tid, keys = self._create_task(api, remote_id, name, job_size, images, ids, video, attrs)
        return self._task(api, api.get(f"/api/tasks/{tid}")), keys

    def _create_task(
        self,
        api: _Api,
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
    def _discard_task(api: _Api, tid: Any) -> None:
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
        api: _Api,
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
        if video is not None:
            return self._fill_from_video(api, tid, video, job_size, batch, ids, specs, skeletons, attrs)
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
        api: _Api,
        tid: Any,
        video: tuple[Path, dict[str, Any]],
        job_size: int | None,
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
            job_size: Frames per job (``segment_size``); None for a single job.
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
    def _wait_ready(api: _Api, tid: Any, rq_id: str | None) -> None:
        """Poll until CVAT has processed the uploaded data (``/api/requests`` or the task status).

        Args:
            api: The REST client.
            tid: The CVAT task id.
            rq_id: The id of the CVAT request that processes the data; None to follow the task status.

        Raises:
            ToolError: CVAT reports a failure or does not finish within ``MAX_POLLS`` checks.
            Cancelled: the job was cancelled while waiting (checked before each poll and during the pauses).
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
            _sleep(POLL_INTERVAL)
        raise ToolError(
            "CVAT took too long to process the uploaded images: try again later.", "cvat_processing_timeout"
        )
