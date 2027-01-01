"""Shared builders of the tests of cvat_remote."""

import copy
import io
import re
import time
import zipfile
from typing import Any

import pytest
import requests

from activelabel.images.manifest import ImageRecord
from activelabel.jobs.jobs import Progress
from activelabel.labels.attributes import AttributeSpec
from activelabel.labels.model import Label
from activelabel.labels.tasks import Task
from activelabel.sync.contract import ToolSettings
from activelabel.sync.cvat import api as cvat_api
from activelabel.sync.cvat import attributes, media, upload
from activelabel.sync.cvat.remote import CvatRemote
from activelabel.workspace.projects import Project

REAL_SLEEP = cvat_api.wait_between_checks  # the fixture replaces it; the cancel tests need the real wait
SETTINGS = ToolSettings("cvat", "https://cvat.test/", "ana", "s3cret-pw")


class Resp:
    def __init__(self, status: int = 200, body: Any = None) -> None:
        self.status_code = status
        self._body = body
        self.content = b"" if body is None else b"x"
        self.chunk_sizes: list[int] = []
        self.closed = False

    def json(self) -> Any:
        return self._body

    def iter_content(self, chunk_size: int = 1) -> Any:
        """Stream ``content`` in chunks like ``requests`` does with ``stream=True``."""
        self.chunk_sizes.append(chunk_size)
        for i in range(0, len(self.content), chunk_size):
            yield self.content[i : i + chunk_size]

    def close(self) -> None:
        self.closed = True


class FakeCvat:
    """Stateful fake of the parts of CVAT API v2 the adapter uses."""

    def __init__(self) -> None:
        self.projects: dict[int, dict[str, Any]] = {}
        self.labels: list[dict[str, Any]] = []  # {id, name, project_id}
        self.tasks: dict[int, dict[str, Any]] = {}  # id -> {name, project_id, frames, ann}
        self.next_id = 100
        self.calls: list[tuple[str, str, dict[str, Any]]] = []
        self.auth: Any = None
        self.polls = 0
        self.fail: dict[tuple[str, str], int] = {}
        self.backup_polls = 0
        self.backup_zip = b""
        self.backup_origin = "https://cvat.test"  # the host CVAT names in the address of a backup
        self.last_download = Resp()
        self.status_only = False  # old CVAT without /api/requests

    # requests.Session surface
    def request(self, method: str, url: str, **kw: Any) -> Resp:
        path = url.split("cvat.test", 1)[1]
        self.auth = kw.get("auth")
        self.calls.append((method, path, kw))
        for (m, prefix), status in self.fail.items():
            if m == method and path.startswith(prefix):
                return Resp(status, {})
        for (m, pattern), handler in self.routes():
            hit = re.fullmatch(pattern, path) if m == method else None
            if hit:
                return handler(kw, *hit.groups())
        return Resp(404, {})

    def new_id(self) -> int:
        self.next_id += 1
        return self.next_id

    def page(self, rows: list[Any], kw: dict[str, Any]) -> Resp:
        params = kw.get("params") or {}
        size, page = int(params.get("page_size", 100)), int(params.get("page", 1))
        chunk = rows[(page - 1) * size : page * size]
        more = page * size < len(rows)
        return Resp(200, {"count": len(rows), "next": "x" if more else None, "results": chunk})

    def add_project(self, name: str, labels: list[str]) -> dict[str, Any]:
        pid = self.new_id()
        self.projects[pid] = {"id": pid, "name": name}
        for n in labels:
            self.labels.append({"id": self.new_id(), "name": n, "project_id": pid})
        return self.projects[pid]

    def add_task(
        self, pid: int | None, frames: list[tuple[str, int, int]], ann: dict[str, Any] | None = None
    ) -> int:
        tid = self.new_id()
        self.tasks[tid] = {
            "id": tid,
            "name": f"t{tid}",
            "project_id": pid,
            "frames": [{"name": n, "width": w, "height": h} for n, w, h in frames],
            "ann": ann or {"version": 0, "tags": [], "shapes": [], "tracks": []},
        }
        return tid

    def label_id(self, pid: int, name: str) -> int:
        return next(x["id"] for x in self.labels if x["project_id"] == pid and x["name"] == name)

    def get_meta(self, kw: dict[str, Any], t: str) -> Resp:
        task = self.tasks[int(t)]
        return Resp(
            200,
            {"frames": task["frames"], "deleted_frames": task.get("deleted", []), **task.get("meta", {})},
        )

    def export_backup(self, kw: dict[str, Any], t: str) -> Resp:
        self.backup_polls = 0
        return Resp(202, {"rq_id": f"bk{t}"})

    def get_backup_request(self, kw: dict[str, Any], rq: str) -> Resp:
        self.backup_polls += 1
        if self.backup_polls < 2:
            return Resp(200, {"status": "started"})
        return Resp(200, {"status": "finished", "result_url": f"{self.backup_origin}/api/backup/{rq}.zip"})

    def get_backup_file(self, kw: dict[str, Any], rq: str) -> Resp:
        r = Resp(200, {})
        r.content = self.backup_zip
        self.last_download = r
        return r

    def get_ann(self, kw: dict[str, Any], t: str) -> Resp:
        stored = self.tasks[int(t)]["ann"]
        for kind in ("tags", "shapes", "tracks"):  # CVAT gives every stored object an id
            for item in stored.get(kind) or []:
                item.setdefault("id", self.new_id())
        return Resp(200, copy.deepcopy(stored))

    def routes(self) -> list[tuple[tuple[str, str], Any]]:
        """The routes the fake answers: ``((method, path pattern), handler)``."""
        return [
            (("GET", r"/api/projects"), self.list_projects),
            (("POST", r"/api/projects"), self.post_project),
            (("GET", r"/api/projects/(\d+)"), lambda kw, i: self.get_project(int(i))),
            (("PATCH", r"/api/projects/(\d+)"), self.patch_project),
            (("GET", r"/api/labels"), self.list_labels),
            (("DELETE", r"/api/labels/(\d+)"), self.delete_label),
            (("GET", r"/api/tasks"), self.list_tasks),
            (("GET", r"/api/jobs"), self.list_jobs),
            (("POST", r"/api/tasks"), self.post_task),
            (("DELETE", r"/api/tasks/(\d+)"), self.delete_task),
            (("GET", r"/api/users/self"), lambda kw: Resp(200, {"username": "ana"})),
            (("GET", r"/api/server/about"), lambda kw: Resp(200, {"name": "CVAT"})),
            (("GET", r"/api/tasks/(\d+)/data/meta"), self.get_meta),
            (("GET", r"/api/tasks/(\d+)/annotations"), self.get_ann),
            (("PUT", r"/api/tasks/(\d+)/annotations"), self.put_ann),
            (("PATCH", r"/api/tasks/(\d+)/annotations"), self.patch_ann),
            (("POST", r"/api/tasks/(\d+)/data"), self.post_data),
            (("POST", r"/api/tasks/(\d+)/backup/export"), self.export_backup),
            (("GET", r"/api/requests/(bk\w+)"), self.get_backup_request),
            (("GET", r"/api/backup/(\w+)\.zip"), self.get_backup_file),
            (("POST", r"/api/tasks/(\d+)/backup/export"), self.export_backup),
            (("GET", r"/api/requests/(bk\w+)"), self.get_backup_request),
            (("GET", r"/api/backup/(\w+)\.zip"), self.get_backup_file),
            (("GET", r"/api/requests/(\w+)"), self.get_request),
            (("GET", r"/api/tasks/(\d+)/status"), self.get_status),
        ]

    def list_projects(self, kw: dict[str, Any]) -> Resp:
        name = (kw.get("params") or {}).get("name")
        rows = [p for p in self.projects.values() if name is None or name in p["name"]]
        return self.page(rows, kw)

    def post_project(self, kw: dict[str, Any]) -> Resp:
        p = self.add_project(kw["json"]["name"], [x["name"] for x in kw["json"]["labels"]])
        return Resp(201, p)

    def get_project(self, pid: int) -> Resp:
        return Resp(200, self.projects[pid]) if pid in self.projects else Resp(404, {})

    def patch_project(self, kw: dict[str, Any], pid: str) -> Resp:
        for lb in kw["json"]["labels"]:
            self.labels.append({"id": self.new_id(), "name": lb["name"], "project_id": int(pid)})
        return Resp(200, self.projects[int(pid)])

    def list_labels(self, kw: dict[str, Any]) -> Resp:
        pid = int(kw["params"]["project_id"])
        return self.page([x for x in self.labels if x["project_id"] == pid], kw)

    def delete_label(self, kw: dict[str, Any], lid: str) -> Resp:
        self.labels = [x for x in self.labels if x["id"] != int(lid)]
        return Resp(204)

    def list_jobs(self, kw: dict[str, Any]) -> Resp:
        """One annotation job over all the frames of each task (of ``task_id`` when given)."""
        wanted = (kw.get("params") or {}).get("task_id")
        rows = [
            {"id": 10_000 + t["id"], "task_id": t["id"], "type": "annotation", "start_frame": 0}
            | {"stop_frame": len(t["frames"]) - 1}
            for t in self.tasks.values()
            if wanted is None or t["id"] == int(wanted)
        ]
        return self.page(rows, kw)

    def list_tasks(self, kw: dict[str, Any]) -> Resp:
        wanted = kw["params"].get("project_id")  # absent: every task of the server
        rows = [
            {"id": t["id"], "name": t["name"], "size": len(t["frames"]), "project_id": t["project_id"]}
            for t in self.tasks.values()
            if wanted is None or t["project_id"] == int(wanted)
        ]
        return self.page(rows, kw)

    def post_task(self, kw: dict[str, Any]) -> Resp:
        tid = self.add_task(kw["json"]["project_id"], [])
        self.tasks[tid]["name"] = kw["json"]["name"]
        return Resp(201, {"id": tid})

    def delete_task(self, kw: dict[str, Any], t: str) -> Resp:
        self.tasks.pop(int(t), None)
        return Resp(204)

    def put_ann(self, kw: dict[str, Any], t: str) -> Resp:
        self.tasks[int(t)]["ann"] = copy.deepcopy(kw["json"])
        return Resp(200, kw["json"])

    def patch_ann(self, kw: dict[str, Any], t: str) -> Resp:
        """``PATCH ?action=create|update|delete``: objects by id, new ones get an id."""
        stored = self.tasks[int(t)]["ann"]
        action = kw["params"]["action"]
        for kind in ("tags", "shapes", "tracks"):
            items = copy.deepcopy(kw["json"].get(kind) or [])
            by_id = {x.get("id"): n for n, x in enumerate(stored[kind])}
            if action == "create":
                stored[kind] += [{**x, "id": self.new_id()} for x in items]
                continue
            assert all(x.get("id") in by_id for x in items), "unknown id"
            if action == "delete":
                gone = {x["id"] for x in items}
                stored[kind] = [x for x in stored[kind] if x.get("id") not in gone]
            else:
                for x in items:
                    stored[kind][by_id[x["id"]]] = x
        return Resp(200, kw["json"])

    def post_data(self, kw: dict[str, Any], t: str) -> Resp:
        names = [f[1][0] for f in kw["files"]]
        # CVAT keeps the upload order (predefined sorting)
        self.tasks[int(t)]["frames"] = [{"name": n, "width": 200, "height": 100} for n in names]
        return Resp(202, {} if self.status_only else {"rq_id": f"rq{t}"})

    def get_request(self, kw: dict[str, Any], rq: str) -> Resp:
        if self.status_only:
            return Resp(404, {})
        self.polls += 1
        return Resp(200, {"status": "finished" if self.polls >= 2 else "started"})

    def get_status(self, kw: dict[str, Any], t: str) -> Resp:
        self.polls += 1
        return Resp(200, {"state": "Finished" if self.polls >= 2 else "Started"})


@pytest.fixture
def cvat(monkeypatch: pytest.MonkeyPatch) -> FakeCvat:
    fake = FakeCvat()
    monkeypatch.setattr(requests, "Session", lambda: fake)
    monkeypatch.setattr(cvat_api, "wait_between_checks", lambda s: None)
    monkeypatch.setattr(media, "wait_between_checks", lambda s: None)
    monkeypatch.setattr(upload, "wait_between_checks", lambda s: None)
    return fake


def project(task: Task = Task.DETECTION) -> Project:
    return Project(id=7, name="Pets", description="", task=task, classes=["cat", "dog"])


def rect(frame: int, lid: int, pts: list[float]) -> dict[str, Any]:
    return {
        "type": "rectangle",
        "frame": frame,
        "label_id": lid,
        "points": pts,
        "occluded": False,
        "attributes": [],
    }


def seeded(cvat: FakeCvat) -> tuple[int, int]:
    p = cvat.add_project("ActiveLabel 7 - Pets", ["cat", "dog"])
    cat, dog = cvat.label_id(p["id"], "cat"), cvat.label_id(p["id"], "dog")
    t = cvat.add_task(
        p["id"],
        [("a.jpg", 200, 100), ("b.jpg", 400, 200)],
        {
            "version": 3,
            "tags": [],
            "shapes": [rect(0, cat, [20, 10, 120, 60]), rect(1, dog, [0, 0, 400, 200])],
            "tracks": [{"label_id": cat, "frame": 0, "shapes": [{"frame": 0, "points": [1, 1, 5, 5]}]}],
        },
    )
    return p["id"], t


def named_task(cvat: FakeCvat, pid: int | None, name: str, frames: int = 1) -> int:
    tid = cvat.add_task(pid, [(f"{i}.jpg", 10, 10) for i in range(frames)])
    cvat.tasks[tid]["name"] = name
    return tid


def make_images(tmp_path: Any, names: list[str]) -> list[tuple[ImageRecord, Any, list[Label]]]:
    out = []
    for n, name in enumerate(names):
        f = tmp_path / f"{n}.jpg"
        f.write_bytes(b"jpg")
        rec = ImageRecord(f"id{n}", name, f"images/{n}.jpg", 200, 100, 3, "")
        out.append((rec, f, [Label("cat", bbox=[0.0, 0.0, 0.5, 1.0])] if n % 2 == 0 else []))
    return out


def still_processing(cvat: FakeCvat, kw: dict[str, Any], rq: str) -> Resp:
    cvat.polls += 1
    return Resp(200, {"status": "started"})


def add_in_a_job(pid: int, images: list[Any], progress: Progress) -> dict[str, Any]:
    CvatRemote().add(SETTINGS, str(pid), project(), images)
    return {}


def wait_until(condition: Any, seconds: float = 5.0) -> None:
    end = time.monotonic() + seconds
    while not condition() and time.monotonic() < end:
        time.sleep(0.01)


class Down:
    """A session whose every request fails like an unreachable server, with a secret in the message."""

    def request(self, *a: Any, **k: Any) -> Any:
        """Always raise a connection error.

        Args:
            *a: Ignored positional arguments.
            **k: Ignored keyword arguments.

        Returns:
            Never returns.
        """
        raise requests.ConnectionError("boom s3cret-pw")


# -- tracks -----------------------------------------------------------------------------------------
def kf(frame: int, pts: list[float], kind: str = "rectangle", outside: bool = False) -> dict[str, Any]:
    return {
        "type": kind,
        "frame": frame,
        "points": pts,
        "occluded": False,
        "outside": outside,
        "z_order": 0,
        "rotation": 0,
        "attributes": [],
    }


def tracked(
    cvat: FakeCvat, shapes: list[dict[str, Any]], nframes: int = 6, deleted: list[int] | None = None
) -> tuple[int, int]:
    p = cvat.add_project("ActiveLabel 7 - Pets", ["cat", "dog"])
    cat = cvat.label_id(p["id"], "cat")
    ann = {
        "version": 1,
        "tags": [],
        "shapes": [],
        "tracks": [{"id": 42, "label_id": cat, "frame": shapes[0]["frame"], "shapes": shapes}],
    }
    tid = cvat.add_task(p["id"], [(f"{n}.jpg", 100, 100) for n in range(nframes)], ann)
    if deleted:
        cvat.tasks[tid]["deleted"] = deleted
    return p["id"], tid


def read(pid: int, task: Task = Task.DETECTION) -> list[list[Label]]:
    return [i.labels for i in CvatRemote().items(SETTINGS, str(pid), task)]


def video_task(cvat: FakeCvat, zip_names: list[str]) -> int:
    pid, _ = seeded(cvat)
    tid = cvat.add_task(pid, [])
    cvat.tasks[tid]["frames"] = [{"name": "clip.mp4", "width": 64, "height": 48}]
    cvat.tasks[tid]["meta"] = {"size": 5, "start_frame": 10, "stop_frame": 50, "frame_filter": "step=10"}
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        for n in zip_names:
            zf.writestr(n, b"video-bytes" if n.startswith("data/") else b"{}")
    cvat.backup_zip = buf.getvalue()
    return tid


# -- safety of write / create / errors -------------------------------------------------------------
def frame_ann(cvat: FakeCvat, pid: int, tid: int) -> dict[str, Any]:
    cat = cvat.label_id(pid, "cat")
    cvat.tasks[tid]["ann"] = {
        "version": 1,
        "tags": [{"frame": 0, "label_id": cat, "group": 0, "source": "manual", "attributes": []}],
        "shapes": [
            {
                **rect(0, cat, [20, 10, 120, 60]),
                "occluded": True,
                "rotation": 0,
                "group": 5,
                "z_order": 3,
                "source": "auto",
                "attributes": [{"spec_id": 1, "value": "red"}],
            },
            {"type": "polyline", "frame": 0, "label_id": cat, "points": [1, 1, 9, 9], "attributes": []},
            {"type": "ellipse", "frame": 0, "label_id": cat, "points": [5, 5, 9, 9], "attributes": []},
        ],
        "tracks": [],
    }
    return cvat.tasks[tid]["ann"]


def pose(*vis: float) -> Label:
    """A cat pose with one point per visibility given."""
    return Label("cat", bbox=[0, 0, 1, 1], keypoints=[[0.1 * (i + 1), 0.1, v] for i, v in enumerate(vis)])


# -- label attributes (#702) --------------------------------------------------------------------------------
COLOR = AttributeSpec("color", "choice", ["red", "blue"], "red", ["cat"])
CHECKED = AttributeSpec("checked", "bool", default=False)
OWNER = AttributeSpec("owner", "text", [], "", ["dog"], mutable=False)
SIZE = AttributeSpec("size", "number", default=1.0, classes=["cat"])
CAT_ROWS = {
    "id": 3,
    "name": "cat",
    "attributes": [
        {"id": 31, "name": "color", "mutable": True},
        {"id": 32, "name": "checked", "mutable": True},
        {"id": 33, "name": "visibility", "mutable": True},
        {"id": 34, "name": "size", "mutable": False},
    ],
}
DOG_ROWS = {"id": 4, "name": "dog", "attributes": [{"id": 41, "name": "owner", "mutable": False}]}
NUMBER_VALUES = ["-1000000", "1000000", "0.001"]


def attr_map() -> attributes.AttributeMap:
    """The project attributes on a cat label (3) and a dog label (4) with the spec ids of the rows above."""
    return attributes.AttributeMap.build([CAT_ROWS, DOG_ROWS], [COLOR, CHECKED, OWNER, SIZE])


def shape_with(*values: tuple[int, str], lid: int = 3, **extra: Any) -> dict[str, Any]:
    """A CVAT rectangle of label ``lid`` with attribute values ``(spec id, text)``."""
    return {
        "id": 9,
        "type": "rectangle",
        "label_id": lid,
        "points": [10, 10, 50, 40],
        "attributes": [{"spec_id": s, "value": v} for s, v in values],
        **extra,
    }


def broken_stream(self: Resp, chunk_size: int = 1) -> Any:
    """A download that dies in the middle."""
    yield b"partial"
    raise ConnectionError("reset")


def cancelled_stream(self: Resp, chunk_size: int = 1) -> Any:
    """A download interrupted by the user."""
    yield b"partial"
    raise KeyboardInterrupt
