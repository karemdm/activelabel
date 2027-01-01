import json
import threading
import time
from functools import partial
from unittest.mock import MagicMock

from api_client import create_project, make_client, make_projects, upload
from raisers import Raises
from sample_images import make_image
from sync_fakes import FakeRemote

from activelabel.annotations import links
from activelabel.fiftyone_bridge import sessions
from activelabel.images.ingest import ingest_files
from activelabel.images.manifest import Manifest
from activelabel.labels.model import AnnotationSet, Label, save_annotations
from activelabel.labels.tasks import Task
from activelabel.sync import registry
from activelabel.sync.contract import ToolError
from activelabel.sync.cvat.http import RemoteNotFound
from activelabel.web.api.workspace import tasks as tasks_api
from activelabel.web.core import remote_status
from activelabel.web.core.api_common import OFFSET_MAX
from activelabel.workspace.tasks_store import TaskStore


def _setup(tmp_path, n=5):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "classification"})
    paths = [make_image(tmp_path / "src" / f"{k}.png", seed=k, fmt="PNG") for k in range(n)]
    return client, state, paths


def _files(paths):
    return [("files", (p.name, p.read_bytes())) for p in paths]


def _names(client, **params):
    return [i["name"] for i in client.get("/api/projects/1/images", params=params).json()["items"]]


def test_listing_shows_a_cut_off_upload_closed_without_saving_it(tmp_path):
    """A GET saves nothing (#903): the list shows the cut-off task closed; the next chunk finds it closed."""
    client, state, paths = _setup(tmp_path, 3)
    tid = client.post("/api/projects/1/tasks", files=_files(paths[:2]), data={"name": "Big"}).json()["task"][
        "id"
    ]
    tasks_json = state.store.dir(1) / "tasks.json"
    data = json.loads(tasks_json.read_text(encoding="utf-8"))
    data["tasks"][0]["touched"] = "2020-01-01T00:00:00+00:00"  # its last chunk came long ago
    tasks_json.write_text(json.dumps(data), encoding="utf-8")
    before = tasks_json.read_bytes()
    shown = client.get("/api/projects/1/tasks").json()["tasks"][0]
    assert (shown["id"], shown["open"], shown["incomplete"]) == (tid, False, True)
    assert tasks_json.read_bytes() == before
    late = client.post(f"/api/projects/1/tasks/{tid}/images", files=_files(paths[2:]))
    assert late.status_code == 409 and late.json()["code"] == "task_closed"
    assert TaskStore(state.store.dir(1)).get(tid).incomplete is True


def test_create_task_with_files(tmp_path):
    client, _, paths = _setup(tmp_path, 5)
    response = client.post(
        "/api/projects/1/tasks", files=_files(paths), data={"name": "Field", "job_size": "2", "open": "false"}
    )
    assert response.status_code == 200
    task = response.json()["task"]
    assert response.json()["report"]["added"] == 5
    assert (task["id"], task["name"], task["job_size"], task["open"], task["images"]) == (
        1,
        "Field",
        2,
        False,
        5,
    )
    jobs = [(j["n"], j["first"], j["last"], j["images"]) for j in task["jobs"]]
    assert jobs == [(1, 1, 2, 2), (2, 3, 4, 2), (3, 5, 5, 1)]
    assert client.get("/api/projects/1/tasks").json()["tasks"][0]["name"] == "Field"
    assert client.get("/api/projects/1").json()["counts"]["tasks"] == 1
    bad = client.post("/api/projects/1/tasks", files=_files(paths), data={"job_size": "0"})
    assert bad.status_code == 400


def test_chunked_append_then_close(tmp_path):
    client, _, paths = _setup(tmp_path, 4)
    first = client.post("/api/projects/1/tasks", files=_files(paths[:2]), data={"name": "Big"}).json()
    tid = first["task"]["id"]
    assert first["task"]["open"] is True
    appended = client.post(f"/api/projects/1/tasks/{tid}/images", files=_files(paths[2:]))
    assert appended.status_code == 200 and appended.json()["added"] == 2
    again = client.post(f"/api/projects/1/tasks/{tid}/images", files=_files(paths[:1]))
    assert again.json()["added"] == 0 and again.json()["duplicates_count"] == 1
    closed = client.patch(f"/api/projects/1/tasks/{tid}", json={"open": False}).json()
    assert closed["open"] is False and closed["images"] == 4
    assert _names(client, task=tid) == [p.name for p in paths]  # upload order
    refused = client.post(f"/api/projects/1/tasks/{tid}/images", files=_files(paths[:1]))
    assert refused.status_code == 409
    assert client.post("/api/projects/1/tasks/9/images", files=_files(paths[:1])).status_code == 404


def test_rename_and_delete_with_confirm(tmp_path):
    client, _, paths = _setup(tmp_path, 3)
    client.post("/api/projects/1/tasks", files=_files(paths[:2]), data={"name": "A", "open": "false"})
    client.post("/api/projects/1/tasks", files=_files(paths[2:]), data={"name": "B", "open": "false"})
    assert client.patch("/api/projects/1/tasks/1", json={"name": "Renamed"}).json()["name"] == "Renamed"
    assert client.patch("/api/projects/1/tasks/1", json={"name": " "}).status_code == 400
    assert client.patch("/api/projects/1/tasks/1", json={"open": True}).status_code == 409
    assert client.request("DELETE", "/api/projects/1/tasks/1", json={}).status_code == 400
    assert client.get("/api/projects/1/images", params={"status": "all"}).json()["total"] == 3
    result = client.request("DELETE", "/api/projects/1/tasks/1", json={"confirm": True})
    assert result.json() == {"deleted": 2}
    assert [t["id"] for t in client.get("/api/projects/1/tasks").json()["tasks"]] == [2]
    assert client.get("/api/projects/1/images", params={"status": "all"}).json()["total"] == 1
    assert client.request("DELETE", "/api/projects/1/tasks/1", json={"confirm": True}).status_code == 404


def test_task_and_job_filters(tmp_path):
    client, _, paths = _setup(tmp_path, 5)
    client.post("/api/projects/1/tasks", files=_files(paths[:1]), data={"open": "false"})
    client.post("/api/projects/1/tasks", files=_files(list(reversed(paths[1:]))), data={"job_size": "3"})
    names = [p.name for p in paths]
    reverse = list(reversed(names[1:]))
    assert _names(client, task=1) == names[:1]
    assert _names(client, task=2) == reverse
    assert _names(client, task=2, job=1) == reverse[:3]
    assert _names(client, task=2, job=2) == reverse[3:]
    assert client.get("/api/projects/1/images", params={"job": 1}).status_code == 400
    assert client.get("/api/projects/1/images", params={"task": 7}).status_code == 404
    assert client.get("/api/projects/1/images", params={"task": 2, "job": 5}).status_code == 404


def test_view_counts_annotated_and_active(tmp_path):
    client, _, paths = _setup(tmp_path, 3)
    client.post("/api/projects/1/tasks", files=_files(paths), data={"job_size": "2"})
    items = client.get("/api/projects/1/images", params={"task": 1}).json()["items"]
    client.post("/api/projects/1/images/exclude", json={"ids": [items[2]["id"]]})
    task = client.get("/api/projects/1/tasks").json()["tasks"][0]
    assert (task["images"], task["active"], task["annotated"]) == (3, 2, 0)
    assert [j["active"] for j in task["jobs"]] == [2, 0]


def test_old_upload_creates_a_task(tmp_path):
    client, _, paths = _setup(tmp_path, 3)
    first = upload(client, 1, paths[:2])
    assert first.status_code == 200 and first.json()["added"] == 2 and first.json()["task"] == 1
    second = upload(client, 1, paths[1:])  # one duplicate, one new
    assert second.json()["added"] == 1 and second.json()["duplicates_count"] == 1
    tasks = client.get("/api/projects/1/tasks").json()["tasks"]
    assert [(t["name"], t["images"], t["open"]) for t in tasks] == [
        ("Task 1", 2, False),
        ("Task 2", 1, False),
    ]
    nothing = upload(client, 1, paths)
    assert nothing.json()["added"] == 0 and "task" not in nothing.json()
    assert len(client.get("/api/projects/1/tasks").json()["tasks"]) == 2


def test_upload_to_a_project_without_tasks_json_migrates_first(tmp_path):
    client, state, paths = _setup(tmp_path, 3)
    upload(client, 1, paths[:2])
    (state.store.dir(1) / "tasks.json").unlink()
    upload(client, 1, paths[2:])
    tasks = client.get("/api/projects/1/tasks").json()["tasks"]
    assert [t["images"] for t in tasks] == [2, 1]


def test_image_delete_removes_it_from_its_task(tmp_path):
    client, state, paths = _setup(tmp_path, 3)
    upload(client, 1, paths[:2])
    upload(client, 1, paths[2:])
    in_task_1 = client.get("/api/projects/1/images", params={"task": 1}).json()["items"]
    in_task_2 = client.get("/api/projects/1/images", params={"task": 2}).json()["items"]
    client.post("/api/projects/1/images/delete", json={"ids": [in_task_1[0]["id"]], "confirm": True})
    assert [len(t.images) for t in TaskStore(state.store.dir(1)).load()] == [1, 1]
    client.post("/api/projects/1/images/delete", json={"ids": [in_task_2[0]["id"]], "confirm": True})
    assert [t.id for t in TaskStore(state.store.dir(1)).load()] == [1]  # task 2 became empty


def test_folder_import_creates_a_task(tmp_path):
    root = tmp_path / "root"
    for k in range(2):
        make_image(root / "set" / f"{k}.png", seed=k, fmt="PNG")
    client, _ = make_client(tmp_path, import_root=root)
    client.post("/api/projects", json={"name": "P", "task": "classification"})
    job = client.post("/api/projects/1/images/folder", json={"path": str(root / "set")}).json()
    end = time.time() + 10
    status = {"status": "running"}
    while time.time() < end and status["status"] not in ("done", "failed"):
        status = next(j for j in client.get("/api/projects/1/jobs").json() if j["id"] == job["id"])
        time.sleep(0.05)
    assert status["status"] == "done"
    tasks = client.get("/api/projects/1/tasks").json()["tasks"]
    assert [(t["name"], t["images"]) for t in tasks] == [("set", 2)]  # named after the folder


def test_invalid_name_or_job_size_stores_no_image(tmp_path):
    client, state, paths = _setup(tmp_path, 2)
    assert (
        client.post("/api/projects/1/tasks", files=_files(paths), data={"name": "x" * 101}).status_code == 400
    )
    assert (
        client.post("/api/projects/1/tasks", files=_files(paths), data={"job_size": "-3"}).status_code == 400
    )
    assert client.get("/api/projects/1/images", params={"status": "all"}).json()["total"] == 0
    assert TaskStore(state.store.dir(1)).load() == []


def test_append_to_closed_or_unknown_task_stores_nothing(tmp_path):
    client, _, paths = _setup(tmp_path, 3)
    tid = client.post("/api/projects/1/tasks", files=_files(paths[:1])).json()["task"]["id"]
    client.patch(f"/api/projects/1/tasks/{tid}", json={"open": False})
    assert client.post(f"/api/projects/1/tasks/{tid}/images", files=_files(paths[1:])).status_code == 409
    assert client.post("/api/projects/1/tasks/9/images", files=_files(paths[1:])).status_code == 404
    assert client.get("/api/projects/1/images", params={"status": "all"}).json()["total"] == 1


def test_patch_open_true_is_idempotent_on_open_task_only(tmp_path):
    client, _, paths = _setup(tmp_path, 1)
    tid = client.post("/api/projects/1/tasks", files=_files(paths)).json()["task"]["id"]
    again = client.patch(f"/api/projects/1/tasks/{tid}", json={"open": True})
    assert again.status_code == 200 and again.json()["open"] is True
    client.patch(f"/api/projects/1/tasks/{tid}", json={"open": False})
    assert client.patch(f"/api/projects/1/tasks/{tid}", json={"open": True}).status_code == 409


def test_orphan_image_goes_to_a_new_task(tmp_path):
    client, state, paths = _setup(tmp_path, 2)
    upload(client, 1, paths[:1])

    manifest = state.manifest(1)
    report = ingest_files(manifest, [(paths[1].name, paths[1].open("rb"))])
    tasks = client.get("/api/projects/1/tasks").json()["tasks"]
    assert [(t["name"], t["images"], t["open"]) for t in tasks] == [
        ("Task 1", 1, False),
        ("Task 2", 1, False),
    ]
    assert TaskStore(state.store.dir(1)).get(2).images == report.ids


def test_tasks_show_cvat_jobs_when_linked(tmp_path, monkeypatch, remotes, fake_keyring):
    client, state, paths = _setup(tmp_path, 4)
    client.post(
        "/api/projects/1/tasks", files=_files(paths), data={"name": "A", "job_size": "2", "open": "false"}
    )
    assert client.get("/api/projects/1/tasks").json()["tasks"][0].get("remote") is None  # not linked
    assert client.get("/api/projects/1/tasks").json()["tasks"][0]["cvat"] == "not_configured"
    fake = FakeRemote("cvat")
    monkeypatch.setitem(registry.OVERRIDES, "cvat", fake)
    monkeypatch.setattr(remote_status, "_remote_cache", {})
    rid = fake.seed("P").id
    tid = fake.new_task(rid, "A", [(p.name, []) for p in paths], job_size=2)
    link = links.new_link("http://cvat", rid, "P")
    link["tasks"] = {"1": {"remote_task": tid}}
    links.save_link(state.store.dir(1), "cvat", link)
    body = {"url": "http://cvat", "username": "u", "secret": "pw"}
    assert client.put("/api/annotation-tools/cvat", json=body).status_code == 200
    listed = client.get("/api/projects/1/tasks").json()["tasks"][0]
    remote = listed["remote"]
    assert remote["task"] == tid and [j["n"] for j in remote["jobs"]] == [1, 2]
    assert listed["cvat"] == "ready" and remote["url"]
    plain = client.get("/api/projects/1/tasks?remote_state=false").json()["tasks"][0]
    assert "remote" not in plain and "cvat" not in plain  # the annotator's list leaves CVAT alone
    assert [j["n"] for j in plain["jobs"]] == [1, 2]
    fake.fail = "Cannot reach CVAT"  # cached for a minute; and a failure never breaks the list
    monkeypatch.setattr(remote_status, "_remote_cache", {})
    assert client.get("/api/projects/1/tasks").status_code == 200


def _cvat_reasons(client, monkeypatch):
    """What each task of the list says about opening it in CVAT, read afresh."""
    monkeypatch.setattr(remote_status, "_remote_cache", {})
    return [t["cvat"] for t in client.get("/api/projects/1/tasks").json()["tasks"]]


def test_a_task_says_why_it_cannot_be_opened_in_cvat(tmp_path, monkeypatch, remotes, fake_keyring):
    client, state, paths = _setup(tmp_path, 4)
    client.post("/api/projects/1/tasks", files=_files(paths[:2]), data={"name": "A", "open": "false"})
    client.post("/api/projects/1/tasks", files=_files(paths[2:]), data={"name": "B", "open": "false"})

    reasons = partial(_cvat_reasons, client, monkeypatch)
    assert reasons() == ["not_configured"] * 2
    body = {"url": "http://cvat", "username": "u", "secret": "pw"}
    assert client.put("/api/annotation-tools/cvat", json=body).status_code == 200
    assert reasons() == ["not_linked"] * 2
    fake = FakeRemote("cvat")
    monkeypatch.setitem(registry.OVERRIDES, "cvat", fake)
    rid = fake.seed("P").id
    tid = fake.new_task(rid, "A", [(p.name, []) for p in paths[:2]])
    link = links.new_link("http://cvat", rid, "P")
    link["tasks"] = {"1": {"remote_task": tid}}  # task 2 was never synchronized
    links.save_link(state.store.dir(1), "cvat", link)
    assert reasons() == ["ready", "not_synchronised"]
    link["tasks"]["2"] = {"remote_task": 999}  # synchronized once, but CVAT answers without it: deleted there
    links.save_link(state.store.dir(1), "cvat", link)
    assert reasons() == ["ready", "removed_remote"]


def test_bad_job_size_is_a_readable_400(tmp_path):
    client, _, paths = _setup(tmp_path, 2)
    r = client.post("/api/projects/1/tasks", files=_files(paths), data={"job_size": "two"})
    assert r.status_code == 400 and r.json()["code"] == "job_size_invalid"  # the code the screens translate
    assert r.json()["params"] == {"max": 100000}


def _link_cvat(client, state, fake):
    link = links.new_link("http://cvat", fake.seed("P").id, "P")
    link["tasks"] = {"1": {"remote_task": 1}}
    links.save_link(state.store.dir(1), "cvat", link)
    body = {"url": "http://cvat", "username": "u", "secret": "pw"}
    assert client.put("/api/annotation-tools/cvat", json=body).status_code == 200


class _BrokenRemote(FakeRemote):
    """A remote whose list of tasks fails, noting each try in ``calls``."""

    def __init__(self, name, calls):
        super().__init__(name)
        self.calls = calls

    def tasks(self, settings, remote_id):
        self.calls.append(1)
        raise RuntimeError("connection reset")


class _SlowRemote(FakeRemote):
    """A remote whose list of tasks waits for ``release``."""

    def __init__(self, name, release):
        super().__init__(name)
        self.release = release

    def tasks(self, settings, remote_id):
        self.release.wait(5)
        return []


def test_unreachable_cvat_is_cached_and_never_breaks_the_list(tmp_path, monkeypatch, remotes, fake_keyring):
    client, state, paths = _setup(tmp_path, 2)
    client.post("/api/projects/1/tasks", files=_files(paths), data={"name": "A", "open": "false"})
    calls: list = []
    fake = _BrokenRemote("cvat", calls)
    monkeypatch.setitem(registry.OVERRIDES, "cvat", fake)
    monkeypatch.setattr(remote_status, "_remote_cache", {})
    _link_cvat(client, state, fake)
    for _ in range(3):
        r = client.get("/api/projects/1/tasks")
        assert r.status_code == 200 and r.json()["tasks"][0].get("remote") is None
    assert len(calls) == 1  # the failure is remembered, CVAT is not asked on every refresh


def test_slow_cvat_does_not_hang_the_list(tmp_path, monkeypatch, remotes, fake_keyring):
    client, state, paths = _setup(tmp_path, 2)
    client.post("/api/projects/1/tasks", files=_files(paths), data={"name": "A", "open": "false"})
    release = threading.Event()

    fake = _SlowRemote("cvat", release)
    monkeypatch.setitem(registry.OVERRIDES, "cvat", fake)
    monkeypatch.setattr(remote_status, "_remote_cache", {})
    monkeypatch.setattr(remote_status, "REMOTE_TIMEOUT", 0.2)
    _link_cvat(client, state, fake)
    started = time.monotonic()
    try:
        assert client.get("/api/projects/1/tasks").status_code == 200
        assert time.monotonic() - started < 3
    finally:
        release.set()


def test_refresh_reads_the_cvat_states_again_instead_of_the_cached_ones(
    tmp_path, monkeypatch, remotes, fake_keyring
):
    client, state, paths = _setup(tmp_path, 2)
    client.post("/api/projects/1/tasks", files=_files(paths), data={"name": "A", "open": "false"})
    fake = FakeRemote("cvat")
    fake.tasks = MagicMock(return_value=[])
    monkeypatch.setitem(registry.OVERRIDES, "cvat", fake)
    monkeypatch.setattr(remote_status, "_remote_cache", {})
    _link_cvat(client, state, fake)
    client.get("/api/projects/1/tasks")
    client.get("/api/projects/1/tasks")
    assert fake.tasks.call_count == 1  # the second read came from the cache
    assert client.get("/api/projects/1/tasks", params={"refresh": "true"}).status_code == 200
    assert fake.tasks.call_count == 2  # an explicit refresh asks CVAT again


def test_an_upload_that_adds_nothing_does_not_use_up_a_task_number(tmp_path):
    client, _, paths = _setup(tmp_path, 2)
    junk = [("files", ("notes.png", b"this is text renamed to png"))]
    first = client.post("/api/projects/1/tasks", files=junk)
    assert first.json()["report"]["added"] == 0 and first.json()["task"]["name"] == "Task 1"
    closed = client.patch(f"/api/projects/1/tasks/{first.json()['task']['id']}", json={"open": False})
    assert closed.json()["removed"] is True
    made = client.post("/api/projects/1/tasks", files=_files(paths[:1]), data={"open": "false"}).json()
    assert made["task"]["name"] == "Task 1" and made["task"]["id"] == 2  # the id is never reused


def test_a_cut_off_upload_is_marked_incomplete_when_the_list_is_read(tmp_path):
    client, state, paths = _setup(tmp_path, 3)
    first = client.post("/api/projects/1/tasks", files=_files(paths[:2]), data={"name": "Big"}).json()["task"]
    assert first["open"] is True and first["incomplete"] is False
    store = TaskStore(state.store.dir(1))
    data = json.loads(store.path.read_text(encoding="utf-8"))
    data["tasks"][0]["touched"] = "2020-01-01T00:00:00+00:00"  # no chunk for years: the page was closed
    store.path.write_text(json.dumps(data), encoding="utf-8")
    (listed,) = client.get("/api/projects/1/tasks").json()["tasks"]
    assert (listed["open"], listed["incomplete"], listed["images"]) == (False, True, 2)
    assert client.post("/api/projects/1/tasks/1/images", files=_files(paths[2:])).status_code == 409


def test_closing_an_upload_properly_leaves_it_complete(tmp_path):
    client, _, paths = _setup(tmp_path, 2)
    first = client.post("/api/projects/1/tasks", files=_files(paths)).json()["task"]
    closed = client.patch(f"/api/projects/1/tasks/{first['id']}", json={"open": False}).json()
    assert closed["open"] is False and closed["incomplete"] is False


def test_annotated_is_the_same_number_on_the_step_bar_and_in_the_tasks(tmp_path):
    client, state, paths = _setup(tmp_path, 6)
    client.post("/api/projects/1/tasks", files=_files(paths), data={"name": "T", "job_size": "3"})
    project_dir = state.store.dir(1)
    ids = [r.id for r in Manifest(project_dir).all()]
    images = {
        ids[0]: [Label("cat", bbox=[0.1, 0.1, 0.2, 0.2])],
        ids[1]: [Label("cat", bbox=[0.1, 0.1, 0.2, 0.2], score=0.9)],  # waits for review
        ids[2]: [],  # reviewed without objects
        ids[3]: [],
        ids[4]: [Label("cat", bbox=[0.3, 0.3, 0.2, 0.2])],
    }
    save_annotations(project_dir, AnnotationSet(Task.CLASSIFICATION, ["cat"], images, {}))
    counts = client.get("/api/projects/1").json()["counts"]
    task = client.get("/api/projects/1/tasks").json()["tasks"][0]
    assert (
        counts["annotated"] == task["annotated"] == sum(j["annotated"] for j in task["jobs"]) == 4
    )  # #2720: with the 2 reviewed without objects
    assert (counts["empty"], counts["preannotated"]) == (2, 1)
    assert client.get("/api/projects/1").json()["steps"]["annotations"] == "loaded"


def _linked_task_without_remote(tmp_path, monkeypatch, tasks=1):
    """A project whose task 1 was synchronized with CVAT task 999, which CVAT does not list."""
    client, state, paths = _setup(tmp_path, 2)
    client.post("/api/projects/1/tasks", files=_files(paths), data={"name": "A", "open": "false"})
    fake = FakeRemote("cvat")
    monkeypatch.setitem(registry.OVERRIDES, "cvat", fake)
    monkeypatch.setattr(remote_status, "_remote_cache", {})
    rid = fake.seed("P").id
    link = links.new_link("http://cvat", rid, "P")
    link["tasks"] = {"1": {"remote_task": 999}}
    links.save_link(state.store.dir(1), "cvat", link)
    body = {"url": "http://cvat", "username": "u", "secret": "pw"}
    assert client.put("/api/annotation-tools/cvat", json=body).status_code == 200
    return client, state, fake, rid


def _listed(client, monkeypatch):
    monkeypatch.setattr(remote_status, "_remote_cache", {})
    (task,) = client.get("/api/projects/1/tasks").json()["tasks"]
    return task


def test_a_task_of_a_project_deleted_in_cvat_says_remote_gone(tmp_path, monkeypatch, remotes, fake_keyring):
    client, _, fake, rid = _linked_task_without_remote(tmp_path, monkeypatch)
    assert _listed(client, monkeypatch)["cvat"] == "removed_remote"  # the project is there, the task is not
    del fake.projects[rid]  # CVAT lists no task and answers 404 for the project
    task = _listed(client, monkeypatch)
    assert task["cvat"] == "remote_gone" and "remote" not in task


def test_a_cvat_that_does_not_answer_is_unreachable_not_deleted(tmp_path, monkeypatch, remotes, fake_keyring):
    client, _, fake, _ = _linked_task_without_remote(tmp_path, monkeypatch)
    fake.fail = "Cannot reach CVAT"  # the list of tasks fails: nothing is known about the task
    task = _listed(client, monkeypatch)
    assert task["cvat"] == "unreachable" and "remote" not in task


def test_a_failing_project_read_keeps_the_old_reason(tmp_path, monkeypatch, remotes, fake_keyring):
    client, _, fake, _ = _linked_task_without_remote(tmp_path, monkeypatch)

    monkeypatch.setattr(
        fake, "get", Raises(ToolError("CVAT is busy"))
    )  # the tasks answer (none), the project does not
    assert _listed(client, monkeypatch)["cvat"] == "unreachable"


def test_missing_reason_tells_gone_from_removed_and_unknown(monkeypatch):
    fake = FakeRemote("cvat")
    rid = fake.seed("P").id
    assert remote_status._missing_reason(fake, None, rid) == "removed_remote"
    assert remote_status._missing_reason(fake, None, "404") == "remote_gone"
    fake.fail = "down"
    assert remote_status._missing_reason(fake, None, rid) == ""
    other = MagicMock()
    other.get.side_effect = RemoteNotFound("gone")
    assert remote_status._missing_reason(other, None, rid) == "remote_gone"
    other.get.side_effect = RuntimeError("boom")
    assert remote_status._missing_reason(other, None, rid) == ""


def test_a_task_lists_its_newest_edit_session(tmp_path):
    client, state, paths = _setup(tmp_path, 4)
    client.post("/api/projects/1/tasks", files=_files(paths[:2]), data={"name": "A", "open": "false"})
    client.post("/api/projects/1/tasks", files=_files(paths[2:]), data={"name": "B", "open": "false"})
    assert all("last_session" not in t for t in client.get("/api/projects/1/tasks").json()["tasks"])
    folder = state.store.dir(1)
    ids = [r.id for r in Manifest(folder).all()]
    first = sessions.create(folder, "fiftyone", "task", ids[:2], [], {}, task=1)
    sessions.update(folder, first["id"], created="2020-01-01T00:00:00+00:00")  # older than the next one
    newest = sessions.create(folder, "fiftyone", "task", ids[:2], [], {}, task=1, job=1)
    sessions.create(folder, "fiftyone", "all", ids, [], {})  # a session of no task is nobody's last one
    sessions.update(folder, newest["id"], status=sessions.APPLIED)
    tasks = {t["name"]: t for t in client.get("/api/projects/1/tasks").json()["tasks"]}
    assert tasks["A"]["last_session"] == {"tool": "fiftyone", "at": newest["created"], "status": "applied"}
    assert "last_session" not in tasks["B"]


def test_a_save_of_the_annotator_is_the_last_edit_of_its_task(tmp_path):
    client, state, paths = _setup(tmp_path, 2)
    client.post("/api/projects/1/tasks", files=_files(paths), data={"name": "A", "open": "false"})
    image = Manifest(state.store.dir(1)).all()[0].id
    labels = client.get(f"/api/projects/1/images/{image}/labels").json()
    saved = client.put(
        f"/api/projects/1/images/{image}/labels", json={"labels": [], "revision": labels["revision"]}
    )
    assert saved.status_code == 200
    last = client.get("/api/projects/1/tasks").json()["tasks"][0]["last_session"]
    assert (last["tool"], last["status"]) == ("annotator", "saved")


def test_a_task_without_a_usable_image_answers_no_images_added_with_the_report(tmp_path):
    client, _, _ = _setup(tmp_path, 0)
    answer = client.post(
        "/api/projects/1/tasks",
        files=[("files", ("a.txt", b"not an image", "text/plain"))],
        data={"open": "false"},
    )
    body = answer.json()
    assert answer.status_code == 400
    assert body["code"] == "no_images_added" and body["detail"] == "No image was added to the task."
    assert "report" in body["params"]


def test_the_task_list_comes_in_pages_with_a_search(tmp_path):
    """#1701: one page of tasks without their jobs, how many the search keeps and how many the project has."""
    client, _, paths = _setup(tmp_path, 6)
    for k, name in enumerate(["Rua", "Praça", "Rua norte"]):
        client.post(
            "/api/projects/1/tasks",
            files=_files(paths[2 * k : 2 * k + 2]),
            data={"name": name, "job_size": "1", "open": "false"},
        )
    page = client.get("/api/projects/1/tasks", params={"limit": 2, "jobs": "false"}).json()
    assert [t["name"] for t in page["tasks"]] == ["Rua", "Praça"]
    assert (page["total"], page["count"], page["offset"], page["next_number"]) == (3, 3, 0, 1)
    assert "jobs" not in page["tasks"][0] and page["tasks"][0]["job_count"] == 2
    found = client.get("/api/projects/1/tasks", params={"q": "rua", "sort": "name", "desc": "true"}).json()
    assert [t["name"] for t in found["tasks"]] == ["Rua norte", "Rua"] and found["total"] == 2
    assert [
        t["name"] for t in client.get("/api/projects/1/tasks", params={"ids": "3,1,9"}).json()["tasks"]
    ] == ["Rua norte", "Rua"]
    assert client.get("/api/projects/1/tasks", params={"sort": "colour"}).status_code == 422
    assert client.get("/api/projects/1/tasks", params={"limit": 0}).status_code == 422


def test_the_jobs_of_a_task_come_in_pages(tmp_path):
    client, _, paths = _setup(tmp_path, 5)
    client.post(
        "/api/projects/1/tasks", files=_files(paths), data={"name": "A", "job_size": "1", "open": "false"}
    )
    page = client.get("/api/projects/1/tasks/1/jobs", params={"offset": 1, "limit": 2}).json()
    assert [j["n"] for j in page["jobs"]] == [2, 3] and (page["total"], page["count"]) == (5, 5)
    assert page["task"] == {"id": 1, "name": "A"}
    assert [j["n"] for j in client.get("/api/projects/1/tasks/1/jobs", params={"q": "4"}).json()["jobs"]] == [
        4
    ]
    assert client.get("/api/projects/1/tasks/9/jobs").status_code == 404


def test_the_cvat_state_is_read_apart_from_the_list(tmp_path, monkeypatch, remotes, fake_keyring):
    """#1701: the list answers without CVAT; .../tasks/remote and the jobs bring the CVAT state after."""
    client, state, paths = _setup(tmp_path, 4)
    client.post(
        "/api/projects/1/tasks", files=_files(paths), data={"name": "A", "job_size": "2", "open": "false"}
    )
    fake = FakeRemote("cvat")
    monkeypatch.setitem(registry.OVERRIDES, "cvat", fake)
    monkeypatch.setattr(remote_status, "_remote_cache", {})
    rid = fake.seed("P").id
    tid = fake.new_task(rid, "A", [(p.name, []) for p in paths], job_size=2)
    link = links.new_link("http://cvat", rid, "P")
    link["tasks"] = {"1": {"remote_task": tid}}
    links.save_link(state.store.dir(1), "cvat", link)
    assert (
        client.put(
            "/api/annotation-tools/cvat", json={"url": "http://cvat", "username": "u", "secret": "pw"}
        ).status_code
        == 200
    )
    answer = client.get("/api/projects/1/tasks/remote", params={"ids": "1"}).json()
    assert answer["linked"] is True and answer["tasks"]["1"]["cvat"] == "ready"
    assert [j["n"] for j in answer["tasks"]["1"]["remote"]["jobs"]] == [1, 2]
    jobs = client.get("/api/projects/1/tasks/1/jobs", params={"remote_state": "true"}).json()["jobs"]
    assert jobs[0]["remote"]["n"] == 1
    assert client.get("/api/projects/1/tasks/remote", params={"ids": "x"}).status_code == 422


def test_closing_an_empty_task_removes_it_and_says_so(tmp_path):
    """The front end relies on ``removed`` in the answer to PATCH (open: false) of a task with no image."""
    client, _ = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "classification", "classes": ["cat"]})
    bad = {"files": ("a.jpg", b"not an image", "image/jpeg")}
    made = client.post("/api/projects/1/tasks", files=[("files", bad["files"])], data={"open": "true"}).json()
    assert made["task"]["images"] == 0
    closed = client.patch(f"/api/projects/1/tasks/{made['task']['id']}", json={"open": False}).json()
    assert closed["removed"] is True
    assert client.get("/api/projects/1/tasks").json()["tasks"] == []


def test_deleting_a_task_while_training_changes_nothing(tmp_path):
    client, state = make_client(tmp_path)
    pid = create_project(client, "A")
    for k in range(2):
        upload(client, pid, [make_image(tmp_path / f"{k}.png", seed=10 + k, fmt="PNG")])
    tasks = TaskStore(state.store.dir(pid))
    before = [(t.id, t.images) for t in tasks.load()]
    state.runner.has_active = lambda project_id: True  # a training run is going
    response = client.request("DELETE", f"/api/projects/{pid}/tasks/1", json={"confirm": True})
    assert response.status_code == 409
    assert [(t.id, t.images) for t in tasks.load()] == before
    state.runner.has_active = lambda project_id: False
    assert client.request("DELETE", f"/api/projects/{pid}/tasks/1", json={"confirm": True}).status_code == 200
    upload(client, pid, [make_image(tmp_path / "n.png", seed=30, fmt="PNG")])
    assert [t.id for t in tasks.load()] == [2, 3]  # no task id used up by the delete


def test_control_characters_and_huge_job_sizes_are_refused(tmp_path):
    client, _ = make_projects(tmp_path, 1)
    bad = client.post("/api/projects", json={"name": "a\x00b", "task": "detection"})
    assert bad.status_code == 400 and "control characters" in bad.json()["detail"]
    assert (
        client.post(
            "/api/projects", json={"name": "ok", "description": "x\x07", "task": "detection"}
        ).status_code
        == 400
    )
    assert (
        client.post(
            "/api/projects", json={"name": "ok", "description": "l1\nl2", "task": "detection"}
        ).status_code
        == 200
    )
    assert client.post("/api/projects", json={"name": "x" * 101, "task": "detection"}).status_code == 400
    path = tmp_path / "a.png"
    make_image(path)
    files = [("files", ("a.png", path.read_bytes()))]
    assert client.post("/api/projects/1/tasks", files=files, data={"name": "t\x00"}).status_code == 400
    assert (
        client.post("/api/projects/1/tasks", files=files, data={"job_size": "999999999999"}).status_code
        == 400
    )
    assert client.post("/api/projects/1/tasks", files=files, data={"job_size": "10"}).status_code == 200
    assert upload(client, 1, [path]).status_code == 200


def test_an_upload_that_adds_nothing_leaves_no_empty_task(tmp_path):
    client, _ = make_projects(tmp_path, 1)
    path = tmp_path / "a.png"
    make_image(path)
    files = [("files", ("a.png", path.read_bytes()))]
    assert client.post("/api/projects/1/tasks", files=files).status_code == 200  # task 1, open
    again = client.post("/api/projects/1/tasks", files=files)  # a duplicate: nothing added
    assert again.status_code == 200 and again.json()["task"]["images"] == 0
    closed = client.patch(f"/api/projects/1/tasks/{again.json()['task']['id']}", json={"open": False})
    assert closed.status_code == 200 and closed.json()["removed"] is True
    assert [t["images"] for t in client.get("/api/projects/1/tasks").json()["tasks"]] == [1]
    assert upload(client, 1, [path]).json().get("task") is None  # POST /images makes none either


def test_reopening_a_closed_task_is_a_conflict_and_checks_come_before_settings(tmp_path):
    client, _ = make_projects(tmp_path, 1)
    path = tmp_path / "a.png"
    make_image(path)
    assert (
        client.post("/api/projects/1/tasks", files=[("files", ("a.png", path.read_bytes()))]).status_code
        == 200
    )
    client.patch("/api/projects/1/tasks/1", json={"open": False})
    assert client.patch("/api/projects/1/tasks/1", json={"open": True}).status_code == 409
    # nothing is configured: a wrong direction or scope is still reported as such
    wrong = client.post("/api/projects/1/sync/cvat", json={"direction": "sideways"})
    assert wrong.status_code == 400 and "direction" in wrong.json()["detail"]
    wrong = client.post("/api/projects/1/annotate", json={"tool": "fiftyone", "scope": "nope"})
    assert wrong.status_code == 400 and "scope" in wrong.json()["detail"]


def _new_task(client, path, name, seed):
    """Upload a new image (made from ``seed``) as the task ``name``."""
    make_image(path, seed=seed)
    return client.post(
        "/api/projects/1/tasks", files=[("files", ("a.png", path.read_bytes()))], data={"name": name}
    )


def test_task_names_are_unique_per_project_ignoring_case(tmp_path):
    client, _ = make_projects(tmp_path, 1)
    path = tmp_path / "a.png"
    make_image(path)

    new_task = partial(_new_task, client, path)
    assert new_task("T A", 1).status_code == 200
    dup = new_task("t a", 2)
    assert dup.status_code == 409 and dup.json()["code"] == "task_name_taken"
    assert dup.json()["params"] == {"name": "T A"}
    assert len(client.get("/api/projects/1/images").json()["items"]) == 1  # nothing stored by the refused one
    assert new_task("T B", 3).status_code == 200
    renamed = client.patch("/api/projects/1/tasks/2", json={"name": "T a"})
    assert renamed.status_code == 409 and renamed.json()["code"] == "task_name_taken"
    assert client.patch("/api/projects/1/tasks/2", json={"name": "t b"}).status_code == 200  # its own name


def test_task_and_classes_wait_for_a_run_or_pre_annotation_but_a_rename_does_not(tmp_path):
    client, state = make_projects(tmp_path, 1)
    state.runner.has_active = lambda project_id: True  # a pre-annotation is running
    state.scheduler.snapshot = lambda project_id=None: {"items": [{"kind": "similarity", "project_id": 1}]}  # type: ignore[method-assign]
    task = client.patch("/api/projects/1", json={"task": "classification"})
    assert task.status_code == 409 and task.json()["code"] == "busy_training"
    assert task.json()["params"] == {"job": "similarity", "project": state.store.get(1).name}
    classes = client.patch("/api/projects/1", json={"classes": ["cat"]})
    assert classes.status_code == 409 and classes.json()["code"] == "busy_training"
    assert (
        client.patch("/api/projects/1", json={"classes": [], "task": "detection"}).status_code == 200
    )  # no change
    assert client.patch("/api/projects/1", json={"name": "Renamed"}).status_code == 200
    state.runner.has_active = lambda project_id: False
    assert client.patch("/api/projects/1", json={"classes": ["cat"]}).status_code == 200


def test_a_task_with_labels_and_no_session_shows_when_its_own_labels_changed(tmp_path):
    store = TaskStore(tmp_path)
    tasks = [store.create(name, None, [image]) for name, image in (("T", "a"), ("U", "b"), ("V", "c"))]
    _write_history(tmp_path, {"a": "2026-12-20T00:00:00+00:00"})
    views = [
        {"id": 1, "annotated": 3, "waiting": 0},
        {"id": 2, "annotated": 0, "waiting": 2},
        {"id": 3, "annotated": 0, "waiting": 0},
    ]
    tasks_api._add_sessions(tmp_path, views, tasks)
    assert views[0]["last_session"] == {
        "tool": "project",
        "at": "2026-12-20T00:00:00+00:00",
        "status": "saved",
    }
    assert views[1]["last_session"]["at"] == tasks[1].created, "no history: the creation of the task"
    assert "last_session" not in views[2], "a task with no label has no last edit"


def test_saving_labels_in_one_task_does_not_change_the_last_edit_of_another_task(tmp_path):
    store = TaskStore(tmp_path)
    tasks = [store.create("T", None, ["a"]), store.create("U", None, ["b"])]
    _write_history(tmp_path, {"a": "2026-12-20T00:00:00+00:00", "b": "2026-12-21T00:00:00+00:00"})
    views = [{"id": 1, "annotated": 3, "waiting": 0}, {"id": 2, "annotated": 2, "waiting": 0}]
    tasks_api._add_sessions(tmp_path, views, tasks)
    first = views[0]["last_session"]["at"]
    _write_history(tmp_path, {"a": "2026-12-20T00:00:00+00:00", "b": "2027-01-01T00:00:00+00:00"})
    (tmp_path / "annotator_edits.json").write_text('{"2": "2027-01-01T00:00:00+00:00"}', encoding="utf-8")
    before = sorted(p.name for p in tmp_path.iterdir())
    views = [{"id": 1, "annotated": 3, "waiting": 0}, {"id": 2, "annotated": 2, "waiting": 0}]
    tasks_api._add_sessions(tmp_path, views, tasks)
    assert views[0]["last_session"] == {"tool": "project", "at": first, "status": "saved"}
    assert views[1]["last_session"]["tool"] == "annotator"
    assert sorted(p.name for p in tmp_path.iterdir()) == before, "reading the tasks writes no file"


def _write_history(project_dir, times):
    """Writes ``label_history.json`` with one stamp per image.

    Args:
        project_dir: Folder of the project.
        times: ``{image id: ISO time}`` of the stamp of each image.
    """
    images = {image: {"stamps": {"k": {"at": at, "by": "human"}}} for image, at in times.items()}
    (project_dir / "label_history.json").write_text(json.dumps({"images": images}), encoding="utf-8")


def test_an_offset_above_the_bound_is_refused_with_422_and_the_bound_itself_is_not(tmp_path):
    client, _ = make_client(tmp_path)
    url = "/api/projects/1/tasks"
    assert client.get(url, params={"offset": OFFSET_MAX + 1}).status_code == 422
    assert client.get(url, params={"offset": 99999999999}).status_code == 422
    assert client.get(url, params={"offset": OFFSET_MAX}).status_code != 422
