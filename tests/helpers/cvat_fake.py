"""A strict in-memory CVAT server (REST API v2) for end-to-end synchronization tests.

``FakeCvatServer`` stands in for ``requests.Session``: install it with :meth:`FakeCvatServer.install` and
every call of :class:`activelabel.sync.cvat.remote.CvatRemote` is answered from memory (nothing leaves the
process). It follows the formats of CVAT's REST API:

* projects with labels ``{id, name, type, attributes, sublabels, parent_id}`` (types ``any``,
  ``rectangle``, ``polygon``, ``points``, ``skeleton``, ``tag`` ...; a skeleton keeps its ``svg`` with the
  sublabel ids, as CVAT does; ``GET /api/labels`` lists the top-level labels, the parts nested in
  ``sublabels``) and ``DELETE /api/labels/{id}``;
* tasks (``project_id``, ``segment_size``, ``size``, ``jobs``), their data meta (``frames``,
  ``start_frame``, ``stop_frame``, ``frame_filter``, ``deleted_frames``) and jobs whose ``start_frame`` /
  ``stop_frame`` are TASK frame numbers;
* annotations of a task and of a job (``GET``, ``PUT`` replace, ``PATCH ?action=create|update|delete``,
  ``DELETE``) with ids assigned by the server and strict validation: unknown label ids, unknown fields,
  wrong point counts, frames outside the task (or the job), attribute specs of another label and shape
  types a label does not allow are answered with a 400 and a text, like CVAT. Attribute specs are checked
  too (``input_type``, ``values``, ``default_value``, one spec per name in a label) and so are the values of
  the shapes and tags (a checkbox is ``true``/``false``, a select one of its values, a number a number in
  its range); in a track the immutable attributes go in the track and the mutable ones in its keyframes.

Every request is recorded in :attr:`FakeCvatServer.requests`. Test helpers (``add_project``, ``add_task``,
``edit_shape`` ...) change the server state directly, as another person working in CVAT would.

The strict checks themselves (the :class:`~cvat_fake_validator.Validator` and the label and attribute
specs) are in ``cvat_fake_validator``.

Assumptions that only a real CVAT can confirm are listed in the report of the test module (for example that a
``PUT`` with shape ids is refused here, which the adapter never does).
"""

from __future__ import annotations

import copy
import io
import re
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import parse_qsl, urlsplit

import requests
from cvat_fake_validator import (
    ANNOTATION_KEYS,
    HOST,
    LABEL_FIELDS,
    LABEL_TYPES,
    SUBLABEL_FIELDS,
    BadRequest,
    Request,
    Response,
    Validator,
    base_name,
    check_spec,
    drop_label,
    job_file_mapping,
    listed_label,
    mapping_order,
    png,
    stored_svg,
    unknown_fields,
)
from PIL import Image

from activelabel.sync.cvat import api as cvat_api

#: Files a task upload takes as a video (one file: a video task, one entry in the meta).
VIDEO_SUFFIXES = (".mp4", ".avi", ".mov", ".mkv")


@dataclass
class _Task:
    id: int
    name: str
    project_id: int
    segment_size: int
    overlap: int
    frames: list[dict[str, Any]] = field(default_factory=list)
    size: int = 0
    media: dict[int, bytes] = field(default_factory=dict)
    deleted: list[int] = field(default_factory=list)
    start_frame: int = 0
    stop_frame: int = 0
    frame_filter: str = ""
    video: bool = False
    has_data: bool = False
    jobs: list[int] = field(default_factory=list)


class FakeCvatServer:
    """A stateful CVAT server in memory, usable as ``requests.Session``."""

    def __init__(self) -> None:
        self.projects: dict[int, dict[str, Any]] = {}
        self.labels: dict[int, dict[str, Any]] = {}
        self.tasks: dict[int, _Task] = {}
        self.jobs: dict[int, dict[str, Any]] = {}
        self.anns: dict[int, dict[str, Any]] = {}
        self.requests: list[Request] = []
        self._ids = {"object": 100, "shape": 0, "track": 0, "tag": 0, "attr": 0}
        self.auth: Any = None
        self.polls: dict[str, int] = {}
        self.fail: dict[tuple[str, str], int] = {}
        self.after: dict[tuple[str, str], Callable[[], None]] = {}
        self.mapping = True  # False: a CVAT that does not know job_file_mapping (an unknown field there)

    # -- plumbing -------------------------------------------------------------------------------
    def install(self, monkeypatch: Any) -> FakeCvatServer:
        """Make the adapter talk to this server (``requests.Session`` and its sleeps are replaced).

        Args:
            monkeypatch: the pytest ``monkeypatch`` fixture.

        Returns:
            This server.
        """
        monkeypatch.setattr(requests, "Session", lambda: self)
        monkeypatch.setattr(cvat_api, "wait_between_checks", lambda seconds: None)
        return self

    def get(self, url: str, **kw: Any) -> Response:
        """``requests.Session.get``.

        Args:
            url: the full URL.
            **kw: ``params``, ``auth``, ``timeout`` as ``requests`` takes them.

        Returns:
            The answer.
        """
        return self.request("GET", url, **kw)

    def request(self, method: str, url: str, **kw: Any) -> Response:
        """``requests.Session.request``: route the call to the handler of the API.

        Args:
            method: HTTP method.
            url: the full URL (``https://cvat.test/api/...``).
            **kw: ``params``, ``json``, ``data``, ``files``, ``auth``, ``timeout``.

        Returns:
            The answer (400 for a validation problem, 404 for an unknown path).
        """
        parts = urlsplit(url)
        params: dict[str, Any] = {**dict(parse_qsl(parts.query)), **(kw.get("params") or {})}
        body = kw.get("json")
        if body is None and kw.get("data") is not None:
            body = dict(kw["data"])
        if kw.get("files"):
            body = {**(body or {}), "_files": [f[1][0] for f in kw["files"]]}
        self.auth = kw.get("auth")
        method = method.upper()
        self.requests.append(Request(method, parts.path, params, copy.deepcopy(body)))
        for (m, prefix), status in self.fail.items():
            if m == method and parts.path.startswith(prefix):
                return Response(status, {})
        for (m, pattern), handler in self._routes():
            hit = re.fullmatch(pattern, parts.path) if m == method else None
            if hit:
                try:
                    answer = handler(params, kw, *hit.groups())
                except BadRequest as err:
                    return Response(400, [str(err)])
                for (hm, prefix), hook in list(self.after.items()):
                    if hm == method and parts.path.startswith(prefix):
                        hook()  # another person acts right after this answer (a concurrent edit)
                return answer
        return Response(404, {"detail": "Not found."})

    def calls(self, method: str, prefix: str) -> list[Request]:
        """The recorded requests of one method whose path starts with ``prefix``.

        Args:
            method: HTTP method.
            prefix: start of the path.

        Returns:
            The matching requests, oldest first.
        """
        return [r for r in self.requests if r.method == method and r.path.startswith(prefix)]

    def _routes(self) -> list[tuple[tuple[str, str], Callable[..., Response]]]:
        return [
            (("GET", r"/api/users/self"), lambda p, kw: Response(200, {"id": 1, "username": "ana"})),
            (("GET", r"/api/projects"), self._list_projects),
            (("POST", r"/api/projects"), self._post_project),
            (("GET", r"/api/projects/(\d+)"), self._get_project),
            (("PATCH", r"/api/projects/(\d+)"), self._patch_project),
            (("GET", r"/api/labels"), self._list_labels),
            (("DELETE", r"/api/labels/(\d+)"), lambda p, kw, lid: drop_label(self.labels, int(lid))),
            (("GET", r"/api/tasks"), self._list_tasks),
            (("POST", r"/api/tasks"), self._post_task),
            (("GET", r"/api/tasks/(\d+)"), self._get_task),
            (("PATCH", r"/api/tasks/(\d+)"), self._patch_task),
            (("DELETE", r"/api/tasks/(\d+)"), self._delete_task),
            (("POST", r"/api/tasks/(\d+)/data"), self._post_data),
            (("GET", r"/api/tasks/(\d+)/data"), self._get_frame),
            (("GET", r"/api/tasks/(\d+)/data/meta"), self._get_meta),
            (("PATCH", r"/api/tasks/(\d+)/data/meta"), self._patch_meta),
            (("GET", r"/api/tasks/(\d+)/status"), lambda p, kw, t: Response(200, {"state": "Finished"})),
            (("GET", r"/api/requests/(\w+)"), self._get_request),
            (("GET", r"/api/jobs"), self._list_jobs),
            (("GET", r"/api/jobs/(\d+)"), self._get_job),
            (("GET", r"/api/(tasks|jobs)/(\d+)/annotations"), self._get_annotations),
            (("PUT", r"/api/(tasks|jobs)/(\d+)/annotations"), self._put_annotations),
            (("PATCH", r"/api/(tasks|jobs)/(\d+)/annotations"), self._patch_annotations),
            (("DELETE", r"/api/(tasks|jobs)/(\d+)/annotations"), self._delete_annotations),
        ]

    def _new(self, kind: str = "object") -> int:
        self._ids[kind] += 1
        return self._ids[kind]

    def _page(self, rows: list[dict[str, Any]], params: dict[str, Any], path: str) -> Response:
        size, page = int(params.get("page_size", 10)), int(params.get("page", 1))
        chunk = rows[(page - 1) * size : page * size]
        more = page * size < len(rows)
        nxt = f"https://{HOST}{path}?page={page + 1}&page_size={size}" if more else None
        return Response(
            200, {"count": len(rows), "next": nxt, "previous": None, "results": copy.deepcopy(chunk)}
        )

    # -- projects and labels ----------------------------------------------------------------------
    def add_project(self, name: str, labels: list[str | dict[str, Any]]) -> dict[str, Any]:
        """Create a project with labels (a name, or a label spec dict with ``name``, ``type``, ...).

        Args:
            name: the project name.
            labels: the labels.

        Returns:
            The project as the API shows it.
        """
        pid = self._new()
        self.projects[pid] = {"id": pid, "name": name}
        for spec in labels:
            self._add_label(pid, spec if isinstance(spec, dict) else {"name": spec})
        return copy.deepcopy(self.projects[pid])

    def _add_label(self, pid: int, spec: dict[str, Any], parent: int | None = None) -> dict[str, Any]:
        unknown_fields(spec, SUBLABEL_FIELDS if parent else LABEL_FIELDS, "sublabel" if parent else "label")
        if not isinstance(spec.get("name"), str) or not spec["name"]:
            raise BadRequest("label: name is required")
        kind = spec.get("type", "any")
        if kind not in LABEL_TYPES:
            raise BadRequest(f"label: unknown type {kind!r}")
        if any(
            x["name"] == spec["name"] and x.get("parent_id") == parent and x["project_id"] == pid
            for x in self.labels.values()
        ):
            raise BadRequest(f"label: the name '{spec['name']}' is used twice")
        lid = self._new()
        label: dict[str, Any] = {
            "id": lid,
            "name": spec["name"],
            "color": spec.get("color", "#aabbcc"),
            "type": kind,
            "attributes": [],
            "sublabels": [],
            "project_id": pid,
            "task_id": None,
            "parent_id": parent,
        }
        taken: set[str] = set()
        for attr in spec.get("attributes", []):
            check_spec(attr, spec["name"], taken)
            label["attributes"].append(
                {"id": self._new("attr"), **{k: v for k, v in attr.items() if k != "id"}}
            )
        self.labels[lid] = label
        for sub in spec.get("sublabels", []):
            label["sublabels"].append(self._add_label(pid, sub, lid))
        if kind == "skeleton" and not spec.get("sublabels"):
            raise BadRequest("label: a skeleton needs sublabels")
        if kind == "skeleton":  # GET /api/labels shows the drawing of a skeleton only
            label["svg"] = stored_svg(spec.get("svg"), label["sublabels"])
        return label

    def label_id(self, project_id: int, name: str, parent: str | None = None) -> int:
        """Id of a label (or of a sublabel of the skeleton called ``parent``).

        Args:
            project_id: the project.
            name: the label name.
            parent: the skeleton the sublabel belongs to.

        Returns:
            The label id.
        """
        pid = next(
            (x["id"] for x in self.labels.values() if x["project_id"] == project_id and x["name"] == parent),
            None,
        )
        return next(
            x["id"]
            for x in self.labels.values()
            if x["project_id"] == project_id
            and x["name"] == name
            and x.get("parent_id") == (pid if parent else None)
        )

    def add_attribute(self, label_id: int, name: str) -> int:
        """Give a label an attribute spec (a text attribute).

        Args:
            label_id: the label.
            name: the attribute name.

        Returns:
            The attribute spec id (``spec_id`` of the values).
        """
        spec = {
            "id": self._new("attr"),
            "name": name,
            "mutable": False,
            "input_type": "text",
            "default_value": "",
            "values": [],
        }
        self.labels[label_id]["attributes"].append(spec)
        return int(spec["id"])

    def rename_label(self, label_id: int, name: str) -> None:
        """Rename a label (as a person does in the CVAT interface).

        Args:
            label_id: the label.
            name: the new name.
        """
        self.labels[label_id]["name"] = name

    def label_names(self, project_id: int) -> list[str]:
        """Names of the top-level labels of a project, in id order.

        Args:
            project_id: the project.

        Returns:
            The names.
        """
        found = [x for x in self.labels.values() if x["project_id"] == project_id and not x.get("parent_id")]
        return [x["name"] for x in sorted(found, key=lambda x: x["id"])]

    def _list_projects(self, params: dict[str, Any], kw: dict[str, Any]) -> Response:
        rows = [p for p in self.projects.values() if "name" not in params or params["name"] in p["name"]]
        return self._page(sorted(rows, key=lambda p: p["id"]), params, "/api/projects")

    def _post_project(self, params: dict[str, Any], kw: dict[str, Any]) -> Response:
        body = kw.get("json") or {}
        unknown_fields(body, {"name", "labels", "bug_tracker", "target_storage", "source_storage"}, "project")
        if not body.get("name"):
            raise BadRequest("project: name is required")
        return Response(201, self.add_project(body["name"], body.get("labels", [])))

    def _get_project(self, params: dict[str, Any], kw: dict[str, Any], pid: str) -> Response:
        project = self.projects.get(int(pid))
        return Response(200, copy.deepcopy(project)) if project else Response(404, {"detail": "Not found."})

    def _patch_project(self, params: dict[str, Any], kw: dict[str, Any], pid: str) -> Response:
        project = self.projects.get(int(pid))
        if project is None:
            return Response(404, {"detail": "Not found."})
        body = kw.get("json") or {}
        unknown_fields(body, {"name", "labels", "bug_tracker"}, "project")
        for spec in body.get("labels", []):
            if "id" in spec:  # an update of an existing label
                label = self.labels.get(spec["id"])
                if label is None or label["project_id"] != project["id"]:
                    raise BadRequest(f"label: id {spec['id']} is not a label of the project")
                label["name"] = spec.get("name", label["name"])
                taken = {str(a["name"]).lower() for a in label["attributes"]}
                for attr in spec.get("attributes", []):  # attributes without an id are added
                    if "id" not in attr:
                        check_spec(attr, label["name"], taken)
                        label["attributes"].append({"id": self._new("attr"), **attr})
            else:
                self._add_label(project["id"], spec)
        if "name" in body:
            project["name"] = body["name"]
        return Response(200, copy.deepcopy(project))

    def _list_labels(self, params: dict[str, Any], kw: dict[str, Any]) -> Response:
        if "project_id" not in params:
            raise BadRequest("labels: one of project_id, task_id, job_id is required")
        pid = int(params["project_id"])
        rows = sorted((x for x in self.labels.values() if x["project_id"] == pid), key=lambda x: x["id"])
        tops = [listed_label(x) for x in rows if not x.get("parent_id")]  # parts come nested, like CVAT
        return self._page(tops, params, "/api/labels")

    # -- tasks -------------------------------------------------------------------------------------
    def add_task(
        self,
        project_id: int,
        name: str,
        frames: list[tuple[str, int, int]],
        segment_size: int = 0,
        video: dict[str, int] | None = None,
    ) -> int:
        """Create a task that already has its data (a person created it in CVAT).

        Args:
            project_id: the project.
            name: the task name.
            frames: ``(file name, width, height)`` per frame (image tasks); for a video task the
                single entry is the video and the frame count comes from ``video["size"]``.
            segment_size: frames per job (0: one job).
            video: ``{"size", "start", "step"}`` to make a video task (CVAT lists one entry in the
                meta while the task has ``size`` frames).

        Returns:
            The task id.
        """
        task = _Task(self._new(), name, project_id, segment_size, 0)
        self.tasks[task.id] = task
        if video:
            fname, width, height = frames[0]
            step = int(video.get("step", 1))
            start = int(video.get("start", 0))
            task.frames = [{"name": fname, "width": width, "height": height, "related_files": 0}]
            task.size = int(video["size"])
            task.video, task.start_frame = True, start
            task.stop_frame = start + (task.size - 1) * step
            task.frame_filter = f"step={step}" if step > 1 else ""
        else:
            task.frames = [{"name": n, "width": w, "height": h, "related_files": 0} for n, w, h in frames]
            task.size = len(frames)
            task.stop_frame = max(task.size - 1, 0)
        for n in range(task.size):
            w, h = (frames[0][1], frames[0][2]) if video else (frames[n][1], frames[n][2])
            task.media[n] = self.png(w, h)
        self._finish_data(task)
        return task.id

    png = staticmethod(png)  # a small PNG of the given size (also used by the tests)

    def _finish_data(self, task: _Task, sizes: list[int] | None = None) -> None:
        task.has_data = True
        self.anns[task.id] = {"version": 0, "tags": [], "shapes": [], "tracks": []}
        step = task.segment_size or task.size or 1
        starts = [sum(sizes[:n]) for n in range(len(sizes))] if sizes else range(0, task.size, step)
        for n, start in enumerate(starts):
            self.add_job(task.id, start, start + sizes[n] - 1 if sizes else min(start + step, task.size) - 1)

    def add_job(self, task_id: int, start: int, stop: int, kind: str = "annotation") -> int:
        """Add a job over task frames ``start``..``stop`` (inclusive).

        Args:
            task_id: the task.
            start: first TASK frame.
            stop: last TASK frame.
            kind: ``annotation`` or ``ground_truth``.

        Returns:
            The job id.
        """
        task = self.tasks[task_id]
        jid = self._new()
        self.jobs[jid] = {
            "id": jid,
            "task_id": task_id,
            "project_id": task.project_id,
            "start_frame": start,
            "stop_frame": stop,
            "frame_count": stop - start + 1,
            "state": "new",
            "stage": "annotation",
            "type": kind,
            "assignee": None,
            "mode": "interpolation" if task.video else "annotation",
        }
        task.jobs.append(jid)
        return jid

    def _task_json(self, task: _Task) -> dict[str, Any]:
        return {
            "id": task.id,
            "name": task.name,
            "project_id": task.project_id,
            "size": task.size,
            "segment_size": task.segment_size,
            "overlap": task.overlap,
            "mode": "interpolation" if task.video else ("annotation" if task.has_data else ""),
            "status": "annotation",
            "jobs": {"count": len(task.jobs)},
        }

    def _list_tasks(self, params: dict[str, Any], kw: dict[str, Any]) -> Response:
        rows = [
            t
            for t in self.tasks.values()
            if "project_id" not in params or t.project_id == int(params["project_id"])
        ]
        return self._page(
            [self._task_json(t) for t in sorted(rows, key=lambda t: t.id)], params, "/api/tasks"
        )

    def _post_task(self, params: dict[str, Any], kw: dict[str, Any]) -> Response:
        body = kw.get("json") or {}
        unknown_fields(
            body, {"name", "project_id", "segment_size", "overlap", "subset", "bug_tracker", "labels"}, "task"
        )
        if not body.get("name"):
            raise BadRequest("task: name is required")
        if body.get("labels") and body.get("project_id"):
            raise BadRequest("task: labels cannot be given together with a project")
        if body.get("project_id") not in self.projects:
            raise BadRequest(f"task: project {body.get('project_id')!r} does not exist")
        segment, overlap = int(body.get("segment_size", 0)), int(body.get("overlap", 0))
        if segment < 0 or (segment and not 0 <= overlap < segment):
            raise BadRequest("task: overlap must be smaller than segment_size")
        task = _Task(self._new(), body["name"], int(body["project_id"]), segment, overlap)
        self.tasks[task.id] = task
        return Response(201, self._task_json(task))

    def _get_task(self, params: dict[str, Any], kw: dict[str, Any], tid: str) -> Response:
        task = self.tasks.get(int(tid))
        return Response(200, self._task_json(task)) if task else Response(404, {"detail": "Not found."})

    def _patch_task(self, params: dict[str, Any], kw: dict[str, Any], tid: str) -> Response:
        task = self.tasks.get(int(tid))
        if task is None:
            return Response(404, {"detail": "Not found."})
        body = kw.get("json") or {}
        unknown_fields(body, {"name", "bug_tracker", "subset", "owner_id", "assignee_id"}, "task")
        if "name" in body:
            if not body["name"]:
                raise BadRequest("task: name may not be blank")
            task.name = body["name"]
        return Response(200, self._task_json(task))

    def _delete_task(self, params: dict[str, Any], kw: dict[str, Any], tid: str) -> Response:
        task = self.tasks.pop(int(tid), None)
        if task is None:
            return Response(404, {"detail": "Not found."})
        for jid in task.jobs:
            self.jobs.pop(jid, None)
        self.anns.pop(task.id, None)
        return Response(204)

    def _post_data(self, params: dict[str, Any], kw: dict[str, Any], tid: str) -> Response:
        task = self.tasks.get(int(tid))
        if task is None:
            return Response(404, {"detail": "Not found."})
        if task.has_data:
            raise BadRequest("data: the task already has data")
        data, files = dict(kw.get("data") or {}), kw.get("files") or []
        uploaded = [base_name(f[1][0]) for f in files]  # CVAT (Django) keeps the file name without folders
        mapping = job_file_mapping(data, task.segment_size, uploaded) if self.mapping else None
        unknown_fields(
            data, {"image_quality", "sorting_method", "start_frame", "stop_frame", "frame_filter"}, "data"
        )
        if "image_quality" not in data:
            raise BadRequest("data: image_quality is required")
        if not files:
            raise BadRequest("data: no files")
        if len(files) == 1 and files[0][1][0].lower().endswith(VIDEO_SUFFIXES):
            self._post_video(task, data, files[0])
            return Response(202, {"rq_id": f"rq{task.id}"})
        for number, (field_name, (_, handle, _mime)) in enumerate(files):
            if field_name != f"client_files[{number}]":
                raise BadRequest(f"data: unexpected field {field_name}")
            fname, raw = uploaded[number], handle.read()
            try:
                width, height = Image.open(io.BytesIO(raw)).size
            except Exception:  # noqa: BLE001 - not an image
                raise BadRequest(f"data: {fname} is not an image") from None
            task.frames.append({"name": fname, "width": width, "height": height, "related_files": 0})
            task.media[number] = raw
        if mapping:  # the files of the mapping only, in its order: one job per entry
            order = mapping_order(task.frames, mapping)
            task.frames, task.media = (
                [task.frames[n] for n in order],
                {i: task.media[n] for i, n in enumerate(order)},
            )
        task.size = len(task.frames)
        task.stop_frame = task.size - 1
        self._finish_data(task, [len(job) for job in mapping] if mapping else None)
        self.polls[f"rq{task.id}"] = 0
        return Response(202, {"rq_id": f"rq{task.id}"})

    def _post_video(self, task: _Task, data: dict[str, Any], upload: tuple[str, Any]) -> None:
        """Make a video task of an uploaded video: one entry in the meta, one frame per step of the selection.

        Args:
            task: the task, still without data.
            data: the form fields (``start_frame``, ``stop_frame`` and ``frame_filter`` = ``step=N``).
            upload: ``(field name, (file name, handle, mime))`` of the video.
        """
        field_name, (fname, handle, _mime) = upload
        if field_name != "client_files[0]":
            raise BadRequest(f"data: unexpected field {field_name}")
        handle.read()
        start = int(data.get("start_frame") or 0)
        stop = int(data["stop_frame"]) if data.get("stop_frame") not in (None, "") else start
        step = int(str(data.get("frame_filter") or "step=1").split("=")[-1])
        task.frames = [{"name": fname, "width": 64, "height": 48, "related_files": 0}]
        task.size = len(range(start, stop + 1, step))
        task.video, task.start_frame, task.stop_frame = True, start, stop
        task.frame_filter = f"step={step}" if step > 1 else ""
        for n in range(task.size):
            task.media[n] = self.png(64, 48)
        self._finish_data(task)
        self.polls[f"rq{task.id}"] = 0

    def _get_request(self, params: dict[str, Any], kw: dict[str, Any], rq: str) -> Response:
        if rq not in self.polls:
            return Response(404, {"detail": "Not found."})
        self.polls[rq] += 1
        return Response(200, {"status": "finished" if self.polls[rq] >= 2 else "started"})

    def _get_frame(self, params: dict[str, Any], kw: dict[str, Any], tid: str) -> Response:
        task = self.tasks.get(int(tid))
        if task is None:
            return Response(404, {"detail": "Not found."})
        if params.get("type") != "frame" or int(params.get("number", -1)) not in task.media:
            raise BadRequest("data: type=frame and a frame number of the task are required")
        return Response(200, None, raw=task.media[int(params["number"])])

    def _meta(self, task: _Task) -> dict[str, Any]:
        return {
            "chunk_size": 72,
            "size": task.size,
            "image_quality": 95,
            "start_frame": task.start_frame,
            "stop_frame": task.stop_frame,
            "frame_filter": task.frame_filter,
            "frames": copy.deepcopy(task.frames),
            "deleted_frames": list(task.deleted),
        }

    def _get_meta(self, params: dict[str, Any], kw: dict[str, Any], tid: str) -> Response:
        task = self.tasks.get(int(tid))
        return Response(200, self._meta(task)) if task else Response(404, {"detail": "Not found."})

    def _patch_meta(self, params: dict[str, Any], kw: dict[str, Any], tid: str) -> Response:
        task = self.tasks.get(int(tid))
        if task is None:
            return Response(404, {"detail": "Not found."})
        body = kw.get("json") or {}
        unknown_fields(body, {"deleted_frames"}, "meta")
        frames = body.get("deleted_frames")
        if not isinstance(frames, list) or any(isinstance(f, bool) or not isinstance(f, int) for f in frames):
            raise BadRequest("meta: deleted_frames is a list of integers")
        if any(not 0 <= f < task.size for f in frames):
            raise BadRequest(f"meta: deleted_frames must be task frames (0..{task.size - 1})")
        task.deleted = sorted(set(frames))
        return Response(200, self._meta(task))

    def delete_frames(self, task_id: int, frames: list[int]) -> None:
        """Mark frames of a task deleted (a person does it in CVAT).

        Args:
            task_id: the task.
            frames: task frames.
        """
        task = self.tasks[task_id]
        task.deleted = sorted(set(task.deleted) | set(frames))

    def jobs_of(self, task_id: int) -> list[dict[str, Any]]:
        """The jobs of a task, in id order.

        Args:
            task_id: the task.

        Returns:
            A copy of the job objects.
        """
        return [copy.deepcopy(self.jobs[j]) for j in self.tasks[task_id].jobs]

    def _list_jobs(self, params: dict[str, Any], kw: dict[str, Any]) -> Response:
        rows = [
            j for j in self.jobs.values() if "task_id" not in params or j["task_id"] == int(params["task_id"])
        ]
        return self._page(sorted(rows, key=lambda j: j["id"]), params, "/api/jobs")

    def _get_job(self, params: dict[str, Any], kw: dict[str, Any], jid: str) -> Response:
        job = self.jobs.get(int(jid))
        return Response(200, copy.deepcopy(job)) if job else Response(404, {"detail": "Not found."})

    # -- annotations ---------------------------------------------------------------------------------
    def _scope(self, what: str, number: str) -> tuple[_Task, range]:
        """The task and the task frames an annotations endpoint covers (the task, or one job)."""
        if what == "tasks":
            task = self.tasks.get(int(number))
            if task is None:
                raise LookupError
            return task, range(0, task.size)
        job = self.jobs.get(int(number))
        if job is None:
            raise LookupError
        return self.tasks[job["task_id"]], range(job["start_frame"], job["stop_frame"] + 1)

    def _validator(self, task: _Task, frames: range, ids_ok: bool) -> Validator:
        labels = {i: x for i, x in self.labels.items() if x["project_id"] == task.project_id}
        return Validator(labels, task.size, frames, ids_ok)

    def _view(self, task: _Task, frames: range) -> dict[str, Any]:
        """The annotations of the task, or the part of them inside ``frames`` (a job)."""
        ann = copy.deepcopy(self.anns[task.id])
        if frames.start != 0 or frames.stop != task.size:
            ann["shapes"] = [s for s in ann["shapes"] if s["frame"] in frames]
            ann["tags"] = [t for t in ann["tags"] if t["frame"] in frames]
            tracks = []
            for tr in ann["tracks"]:
                kept = [s for s in tr["shapes"] if s["frame"] in frames]
                if kept:
                    tracks.append({**tr, "frame": kept[0]["frame"], "shapes": kept})
            ann["tracks"] = tracks
        return ann

    def _check_body(self, body: Any) -> dict[str, Any]:
        if not isinstance(body, dict):
            raise BadRequest("annotations: the body is an object")
        unknown_fields(body, ANNOTATION_KEYS, "annotations")
        for key in ("tags", "shapes", "tracks"):
            if not isinstance(body.get(key, []), list):
                raise BadRequest(f"annotations: {key} must be a list")
        return body

    def _normalise(self, check: Validator, body: dict[str, Any]) -> dict[str, list[dict[str, Any]]]:
        return {
            "tags": [check.tag(x, f"tags[{n}]") for n, x in enumerate(body.get("tags", []))],
            "shapes": [check.shape(x, f"shapes[{n}]") for n, x in enumerate(body.get("shapes", []))],
            "tracks": [check.track(x, f"tracks[{n}]") for n, x in enumerate(body.get("tracks", []))],
        }

    def _assign(self, item: dict[str, Any], kind: str) -> dict[str, Any]:
        """Give an object (and the keyframes and parts it holds) fresh ids, as a stored object has."""
        item["id"] = self._new(kind)
        for sh in item.get("shapes", []) if kind == "track" else []:
            sh["id"] = self._new("shape")
        for part in item.get("elements", []):
            self._assign(part, "shape")
        return item

    def _get_annotations(
        self, params: dict[str, Any], kw: dict[str, Any], what: str, number: str
    ) -> Response:
        try:
            task, frames = self._scope(what, number)
        except LookupError:
            return Response(404, {"detail": "Not found."})
        return Response(200, self._view(task, frames))

    def _put_annotations(
        self, params: dict[str, Any], kw: dict[str, Any], what: str, number: str
    ) -> Response:
        try:
            task, frames = self._scope(what, number)
        except LookupError:
            return Response(404, {"detail": "Not found."})
        body = self._check_body(kw.get("json"))
        new = self._normalise(self._validator(task, frames, False), body)
        ann = self.anns[task.id]
        for key in ("tags", "shapes", "tracks"):
            outside = [x for x in ann[key] if not self._inside(x, key, frames)]  # a job keeps the others
            ann[key] = outside + [self._assign(x, key[:-1]) for x in new[key]]
        ann["version"] += 1
        return Response(200, self._view(task, frames))

    @staticmethod
    def _inside(item: dict[str, Any], key: str, frames: range) -> bool:
        if key == "tracks":
            return any(s["frame"] in frames for s in item["shapes"])
        return item["frame"] in frames

    def _patch_annotations(
        self, params: dict[str, Any], kw: dict[str, Any], what: str, number: str
    ) -> Response:
        try:
            task, frames = self._scope(what, number)
        except LookupError:
            return Response(404, {"detail": "Not found."})
        action = params.get("action")
        if action not in ("create", "update", "delete"):
            raise BadRequest("action must be create, update or delete")
        body = self._check_body(kw.get("json"))
        ann = self.anns[task.id]
        new = self._normalise(self._validator(task, frames, action != "create"), body)
        for key in ("tags", "shapes", "tracks"):
            self._patch_kind(ann, key, action, new[key], frames)
        ann["version"] += 1
        return Response(200, {**new, "version": ann["version"]})

    def _patch_kind(
        self, ann: dict[str, Any], key: str, action: str, items: list[dict[str, Any]], frames: range
    ) -> None:
        stored = ann[key]
        by_id = {x["id"]: n for n, x in enumerate(stored)}
        if action == "create":
            stored.extend(self._assign(x, key[:-1]) for x in items)
            return
        for item in items:
            if item.get("id") not in by_id:
                raise BadRequest(f"{key}: id {item.get('id')!r} does not exist")
        if action == "delete":
            gone = {x["id"] for x in items}
            ann[key] = [x for x in stored if x["id"] not in gone]
            return
        for item in items:
            current = by_id[item["id"]]
            if not self._inside(stored[current], key, frames):
                raise BadRequest(f"{key}: id {item['id']} is not in this job")
            stored[current] = item

    def _delete_annotations(
        self, params: dict[str, Any], kw: dict[str, Any], what: str, number: str
    ) -> Response:
        try:
            task, frames = self._scope(what, number)
        except LookupError:
            return Response(404, {"detail": "Not found."})
        ann = self.anns[task.id]
        for key in ("tags", "shapes", "tracks"):
            ann[key] = [x for x in ann[key] if not self._inside(x, key, frames)]
        ann["version"] += 1
        return Response(204)

    # -- direct state changes (another person working in CVAT) --------------------------------------
    def annotations(self, task_id: int) -> dict[str, Any]:
        """The annotations of a task as ``GET`` shows them.

        Args:
            task_id: the task.

        Returns:
            A deep copy: ``{version, tags, shapes, tracks}``.
        """
        return copy.deepcopy(self.anns[task_id])

    def put(self, task_id: int, body: dict[str, Any]) -> None:
        """Replace all the annotations of a task through the strict validation (ids are assigned).

        Args:
            task_id: the task.
            body: ``{tags, shapes, tracks}`` as a ``PUT`` takes them.

        Raises:
            BadRequest: the body is refused (a test mistake).
        """
        task = self.tasks[task_id]
        new = self._normalise(self._validator(task, range(0, task.size), False), self._check_body(body))
        ann = self.anns[task_id]
        for key in ("tags", "shapes", "tracks"):
            ann[key] = [self._assign(x, key[:-1]) for x in new[key]]
        ann["version"] += 1

    def add_shape(self, task_id: int, shape: dict[str, Any]) -> int:
        """Draw a new shape (``PATCH ?action=create`` semantics).

        Args:
            task_id: the task.
            shape: the shape (``type``, ``frame``, ``label_id``, ``points``, ...).

        Returns:
            The new shape id.
        """
        task = self.tasks[task_id]
        item = self._validator(task, range(0, task.size), False).shape(shape, "shape")
        ann = self.anns[task_id]
        ann["shapes"].append(self._assign(item, "shape"))
        ann["version"] += 1
        return int(item["id"])

    def add_tag(self, task_id: int, frame: int, label_id: int) -> int:
        """Add a tag.

        Args:
            task_id: the task.
            frame: the task frame.
            label_id: the label.

        Returns:
            The new tag id.
        """
        task = self.tasks[task_id]
        item = self._validator(task, range(0, task.size), False).tag(
            {"frame": frame, "label_id": label_id}, "tag"
        )
        ann = self.anns[task_id]
        ann["tags"].append(self._assign(item, "tag"))
        ann["version"] += 1
        return int(item["id"])

    def shape(self, task_id: int, shape_id: int) -> dict[str, Any]:
        """A stored shape (live object: tests may read it).

        Args:
            task_id: the task.
            shape_id: the shape id.

        Returns:
            The stored shape.
        """
        return next(s for s in self.anns[task_id]["shapes"] if s["id"] == shape_id)

    def edit_shape(self, task_id: int, shape_id: int, **changes: Any) -> None:
        """Change fields of a stored shape, validated like an update.

        Args:
            task_id: the task.
            shape_id: the shape id.
            **changes: the new field values (``points=[...]``, ``label_id=...``, ``rotation=30`` ...).
        """
        task = self.tasks[task_id]
        ann = self.anns[task_id]
        current = self.shape(task_id, shape_id)
        merged = {**current, **changes}
        item = self._validator(task, range(0, task.size), True).shape(merged, "shape")
        ann["shapes"][ann["shapes"].index(current)] = item
        ann["version"] += 1

    def spec_id(self, label_id: int, name: str) -> int:
        """Id of the attribute spec of a label.

        Args:
            label_id: the label.
            name: the attribute name.

        Returns:
            The spec id (``spec_id`` of the values).
        """
        return int(next(a["id"] for a in self.labels[label_id]["attributes"] if a["name"] == name))

    def edit_attribute(self, task_id: int, shape_id: int, name: str, value: str) -> None:
        """Set the value of an attribute of a stored shape, as a person does in the CVAT interface.

        Args:
            task_id: the task.
            shape_id: the shape id.
            name: the attribute name (a spec of the shape's label).
            value: the new value (text).
        """
        spec = self.spec_id(self.shape(task_id, shape_id)["label_id"], name)
        kept = [a for a in self.shape(task_id, shape_id)["attributes"] if a["spec_id"] != spec]
        self.edit_shape(task_id, shape_id, attributes=[*kept, {"spec_id": spec, "value": value}])

    def delete_shape(self, task_id: int, shape_id: int) -> None:
        """Remove a shape.

        Args:
            task_id: the task.
            shape_id: the shape id.
        """
        ann = self.anns[task_id]
        ann["shapes"] = [s for s in ann["shapes"] if s["id"] != shape_id]
        ann["version"] += 1

    def edit_track(self, task_id: int, track_id: int, frame: int, **changes: Any) -> None:
        """Change (or add) the keyframe of a track on ``frame``, as the CVAT editor does.

        Args:
            task_id: the task.
            track_id: the track id.
            frame: the task frame of the keyframe.
            **changes: the keyframe fields to set (``points``, ``outside``, ``occluded``, ``rotation`` ...).
        """
        task = self.tasks[task_id]
        ann = self.anns[task_id]
        track = next(t for t in ann["tracks"] if t["id"] == track_id)
        keys = {s["frame"]: s for s in track["shapes"]}
        base = keys.get(frame) or {
            "type": track["shapes"][0]["type"],
            "frame": frame,
            "points": track["shapes"][0]["points"],
        }
        keys[frame] = {**base, **changes, "frame": frame}
        raw = {**track, "shapes": [keys[f] for f in sorted(keys)], "frame": min(keys)}
        item = self._validator(task, range(0, task.size), True).track(raw, "track")
        ann["tracks"][ann["tracks"].index(track)] = item
        ann["version"] += 1

    def edit_track_attribute(
        self, task_id: int, track_id: int, name: str, value: str, frame: int | None = None
    ) -> None:
        """Set an attribute of a track: on the track when the spec is immutable, else on a keyframe.

        Args:
            task_id: the task.
            track_id: the track id.
            name: the attribute name (a spec of the track's label).
            value: the new value (text).
            frame: the task frame of the keyframe that gets a mutable attribute (its other fields stay).
        """
        task = self.tasks[task_id]
        ann = self.anns[task_id]
        track = next(t for t in ann["tracks"] if t["id"] == track_id)
        spec = next(a for a in self.labels[track["label_id"]]["attributes"] if a["name"] == name)
        entry = {"spec_id": spec["id"], "value": value}
        if spec["mutable"]:
            keys = {s["frame"]: s for s in track["shapes"]}
            key = keys[track["shapes"][0]["frame"] if frame is None else frame]
            key["attributes"] = [a for a in key["attributes"] if a["spec_id"] != spec["id"]] + [entry]
            raw = {**track, "shapes": [keys[f] for f in sorted(keys)]}
        else:
            kept = [a for a in track["attributes"] if a["spec_id"] != spec["id"]]
            raw = {**track, "attributes": [*kept, entry]}
        item = self._validator(task, range(0, task.size), True).track(raw, "track")
        ann["tracks"][ann["tracks"].index(track)] = item
        ann["version"] += 1
