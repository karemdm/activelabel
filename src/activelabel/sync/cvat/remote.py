"""The CVAT remote: the two-way exchange of a task with a CVAT server."""

from __future__ import annotations

import copy
import logging
from typing import Any

from activelabel.labels.model import Label
from activelabel.labels.tasks import Task
from activelabel.sync.contract import ToolError, ToolSettings
from activelabel.sync.cvat.api import (
    ALL,
    Api,
    meta_frames,
    task_pattern,
)
from activelabel.sync.cvat.attributes import (
    attribute_names,
    read_attributes,
    visibility_specs,
)
from activelabel.sync.cvat.http import RemoteNotFound, not_api
from activelabel.sync.cvat.media import CvatMedia
from activelabel.sync.cvat.merge import (
    ACTIONS,
    KINDS,
    add_delta,
    audit_task,
    empty_patch,
    label_payload,
    merge_frame,
    not_converted_reason,
    sendable,
    split_key,
)
from activelabel.sync.cvat.shapes import join_parts, shape_to_label, skeleton_parts
from activelabel.sync.cvat.tracks import (
    filled_frames,
    job_end,
    track_frames,
    track_groups,
    trackable,
    write_tracks,
)
from activelabel.sync.cvat.upload import CvatUpload
from activelabel.sync.remote import RemoteInfo, RemoteItem, RemoteTask
from activelabel.workspace.projects import Project

log = logging.getLogger(__name__)


class CvatRemote(CvatMedia, CvatUpload):
    """A CVAT project, through the REST API.

    The shared reads are in :class:`~activelabel.sync.cvat.remote_base.CvatBase`, the downloads of frames and
    videos in :class:`~activelabel.sync.cvat.media.CvatMedia` and the uploads in
    :class:`~activelabel.sync.cvat.upload.CvatUpload`.
    """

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
        return [(str(fr.get("name", "")), i in deleted) for i, fr in enumerate(meta_frames(meta))]

    def check(self, settings: ToolSettings) -> str:
        """Log in to the server; return ``Connected to <url> as <user>`` (raises ToolError).

        Args:
            settings: Address and login of the CVAT server.

        Returns:
            The message ``Connected to <url> as <user>``.
        """
        api = self._api(settings)
        who = api.get("/api/users/self")
        if not isinstance(who, dict) or not who:  # an answer that is not the account of CVAT: not CVAT
            raise not_api(api.url)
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
                projects[pid]["tasks"].append(audit_task(t, api.url))
            else:
                groups.setdefault(task_pattern(str(t.get("name", ""))), []).append(audit_task(t, api.url))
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
        """Create the project with the classes of the ActiveLabel project (see :func:`label_payload`).

        A class is a label of type ``any``, or a skeleton of the points in a keypoints project. Each label
        has the attributes of the project that apply to its class (:func:`attribute_spec`).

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
            "labels": [label_payload(c, specs, self._pose(project)) for c in project.classes],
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

    def ensure_classes(
        self, settings: ToolSettings, remote_id: str, classes: list[str], project: Project | None = None
    ) -> dict[str, str]:
        """Add the labels the project does not have yet (existing ones are not touched).

        Args:
            settings: Address and login of the CVAT server.
            remote_id: The CVAT project id.
            classes: The class names the project must have.
            project: The ActiveLabel project: in a keypoints project the labels are skeletons of its points.

        Returns:
            ``{name: label id}`` of the labels added now.
        """
        api = self._api(settings)
        before = set(self._labels(api, remote_id).values())
        ids = self._ensure(api, remote_id, classes, project)
        return {name: str(lid) for name, lid in ids.items() if lid not in before}

    def drop_classes(self, settings: ToolSettings, remote_id: str, created: dict[str, str]) -> None:
        """Delete the labels :meth:`ensure_classes` just added (``DELETE /api/labels/{id}``), best effort.

        Called when the apply fails before anything was sent: the CVAT project is left as it was. A label
        that cannot be deleted is left (the apply's own error is the one reported).

        Args:
            settings: Address and login of the CVAT server.
            remote_id: The CVAT project id (the labels are addressed by their own id).
            created: ``{name: label id}`` as :meth:`ensure_classes` returned it.
        """
        api = self._api(settings)
        for lid in created.values():
            try:
                api.request("DELETE", f"/api/labels/{lid}")
            except ToolError:
                log.warning("The CVAT label %s of project %s could not be removed.", lid, remote_id)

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

    def items(
        self, settings: ToolSettings, remote_id: str, task: Task, task_ids: list[str] | None = None
    ) -> list[RemoteItem]:
        """Every frame of every task of the project (or of ``task_ids``) with its shapes/tags converted.

        Tracks give one label per frame where the object is visible (see :func:`track_frames`); a box CVAT
        fills (not a keyframe) is ``interpolated`` (:func:`filled_frames`), an annotation that becomes a
        keyframe once a person touches it; the polygon tracks of one group are one object (see
        :func:`track_groups`). What cannot be converted is counted per item in ``not_converted`` (see
        :func:`not_converted_reason`; tracks that are not read count once, on their first frame).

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
            frames = meta_frames(meta)
            ann = api.get(f"/api/tasks/{tid}/annotations") or {}
            per_frame: dict[int, list[Label]] = {}
            seen: dict[int, tuple[list[dict[str, Any]], list[Label | None]]] = {}
            skipped: dict[int, dict[str, int]] = {}
            for s in ann.get("shapes") or []:
                f, lid = int(s.get("frame", -1)), s.get("label_id")
                name = names.get(lid)
                if task is Task.CLASSIFICATION or name is None or not 0 <= f < len(frames):
                    continue
                why = not_converted_reason(s, task, parts)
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
            readable = [tr for tr in ann.get("tracks") or [] if trackable(tr, ids)]
            jobs = self._job_spans(api, tid) if readable else []
            groups = track_groups(readable)
            for tr in sorted(ann.get("tracks") or [], key=lambda x: int(x.get("id") or 0)):
                name = names.get(tr.get("label_id"))
                if task is Task.CLASSIFICATION or name is None:
                    continue
                if trackable(tr, ids) is None:  # skeleton tracks, other types: kept, not read
                    f = int(tr.get("frame") or 0)
                    skipped.setdefault(f, {})["tracks"] = skipped.get(f, {}).get("tracks", 0) + 1
                    continue
                shown = track_frames(tr, job_end(tr, jobs, len(frames)))
                filled = filled_frames(shown)
                for f, (s, _) in sorted(shown.items()):
                    size = int(frames[f]["width"]), int(frames[f]["height"])
                    both = {**s, "attributes": [*(tr.get("attributes") or []), *(s.get("attributes") or [])]}
                    label = shape_to_label(both, name, *size, specs.get(tr.get("label_id")), None, attr_names)
                    if label:
                        label.track = groups.get(int(tr["id"]), [int(tr["id"])])[0]
                        label.interpolated = True if f in filled else None  # not a keyframe there (#4448)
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
        :func:`write_tracks`), which is updated in place; the other tracks are not sent.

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
            tid, frame = split_key(key)
            by_task.setdefault(tid, {})[frame] = labels
        wanted = [lb.label for per in by_task.values() for labels in per.values() for lb in labels]
        ids = self._ensure(api, remote_id, wanted, project)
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
                        f"CVAT task {tid} has no frame {frame}: synchronize again.", "sync_remote_changed"
                    )
            ann = api.get(f"/api/tasks/{tid}/annotations") or {}
            patch = empty_patch()
            old_tracks = ann.get("tracks") or []
            tracks = copy.deepcopy(old_tracks)
            if project.task is not Task.CLASSIFICATION:
                used = [int(x.get("group") or 0) for x in [*(ann.get("shapes") or []), *old_tracks]]
                jobs = self._job_spans(api, tid) if old_tracks else []
                per = write_tracks(tracks, per, ids, frames, specs, attrs, max(used, default=0) + 1, jobs)
            patch["update"]["tracks"] = [
                new for new, old in zip(tracks, old_tracks, strict=False) if new != old
            ]
            patch["create"]["tracks"] = tracks[len(old_tracks) :]
            for frame, labels in per.items():
                size = (int(frames[frame]["width"]), int(frames[frame]["height"]))
                old_shapes = [s for s in ann.get("shapes") or [] if s.get("frame") == frame]
                old_tags = [t for t in ann.get("tags") or [] if t.get("frame") == frame]
                new_shapes, new_tags = merge_frame(
                    old_shapes, old_tags, labels, ids, frame, size, project.task, specs, skeletons, attrs
                )
                add_delta(patch, "shapes", old_shapes, new_shapes)
                add_delta(patch, "tags", old_tags, new_tags)
            self._send_patch(api, tid, patch, int(ann.get("version") or 0))

    @staticmethod
    def _send_patch(
        api: Api, tid: int, patch: dict[str, dict[str, list[dict[str, Any]]]], version: int
    ) -> None:
        """Send the changes of a task: one ``PATCH`` per action that has something (delete, update, create).

        Args:
            api: The REST client.
            tid: The CVAT task id.
            patch: The objects to delete, update and create, see :func:`empty_patch`.
            version: The ``version`` of the annotations as read.
        """
        for action in ACTIONS:
            body = {kind: [sendable(x) for x in patch[action][kind]] for kind in KINDS}
            if any(body[kind] for kind in KINDS):
                api.request(
                    "PATCH",
                    f"/api/tasks/{tid}/annotations",
                    params={"action": action},
                    json={"version": version, **body},
                )
