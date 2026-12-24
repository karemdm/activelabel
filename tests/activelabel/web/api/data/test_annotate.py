"""The edit-session API: send, pull, apply, undo and the helpers of those routes."""

from __future__ import annotations

import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace

import pytest
from api_client import make_client, upload
from raisers import Raises
from sample_images import make_image

from activelabel.annotate import registry
from activelabel.annotations.links import label_hash
from activelabel.core import optional
from activelabel.fiftyone_bridge import sessions
from activelabel.images.tags import load_tags, set_tags
from activelabel.labels.model import (
    AnnotationSet,
    Label,
    annotations_lock,
    load_annotations,
    save_annotations,
)
from activelabel.labels.tasks import Task
from activelabel.sync.contract import Pulled, Sent, ToolError, ToolSettings
from activelabel.web.api.data import annotate as annotate_api
from activelabel.web.core.errors import ApiError


@pytest.fixture(autouse=True)
def _no_real_keyring(fake_keyring) -> None:
    """No test of this file may reach the real system keyring."""


def test_sending_to_fiftyone_without_it_installed_has_the_code_the_interface_translates(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Light install (#218): "Send to FiftyOne" answered an English 400 without a code, so the Portuguese
    interface showed English; now it is the 501 ``fiftyone_not_installed`` of the other FiftyOne parts."""
    monkeypatch.setattr(optional, "FIFTYONE", False)
    client, _ = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection", "classes": ["a"]})
    response = client.post("/api/projects/1/annotate", json={"tool": "fiftyone", "scope": "all"})
    assert response.status_code == 501
    assert response.json()["code"] == "fiftyone_not_installed" and "install" in response.json()["params"]


class TaggedTool:
    """A tool that gives back a fixed pull: a tagged label and the tags of two images."""

    def __init__(self, labels: dict[str, list[Label]], tags: dict[str, list[str]] | None) -> None:
        self.labels = labels
        self.tags = tags

    def pull(self, dataset, image_ids, project, settings, ref) -> Pulled:
        return Pulled(self.labels, set(image_ids), tags=self.tags)

    def applied(self, dataset, image_ids, project, labels, marks=None) -> None:
        """Nothing to bring in line: there is no real tool."""


class Quiet:
    """A progress handle that reports nowhere."""

    def update(self, **kwargs) -> None:
        """Ignore the report."""


def _tagged_session(tmp_path: Path, tags: dict[str, list[str]] | None):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection", "classes": ["cat"]})
    paths = [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(2)]
    assert upload(client, 1, paths).json()["added"] == 2
    ids = [item["id"] for item in client.get("/api/projects/1/images").json()["items"]]
    folder = state.store.dir(1)
    session = sessions.create(folder, "fiftyone", "all", ids, [], {})
    labels = {ids[0]: [Label("cat", bbox=[0.1, 0.1, 0.3, 0.3], tags=["hard"])], ids[1]: []}
    return client, state, folder, ids, session["id"], TaggedTool(labels, None if tags is None else tags)


def test_pull_keeps_the_image_tags_in_the_session_and_apply_stores_them(tmp_path, monkeypatch) -> None:
    client, state, folder, ids, sid, tool = _tagged_session(tmp_path, None)
    tool.tags = {ids[0]: ["check", "excluded"], ids[1]: []}
    monkeypatch.setattr(annotate_api, "open_dataset", lambda project, state: None)
    monkeypatch.setattr(annotate_api, "tool_adapter", lambda name: tool)
    project = state.project(1)
    result = annotate_api._pull_job(
        state, project, tool, ToolSettings("fiftyone"), sessions.get(folder, sid), sid, Quiet()
    )
    assert result["diff"]["tags"] == {"added": 2, "removed": 0}  # the image tag and the label tag
    assert "image_tags" not in result["session"]  # never shown by the API
    assert sessions.get(folder, sid)["image_tags"] == {ids[0]: ["check", "excluded"], ids[1]: []}
    assert load_tags(folder) == {}  # nothing is stored before the apply
    reply = client.post(f"/api/projects/1/annotate/{sid}/apply")
    assert reply.status_code == 200, reply.text
    assert reply.json()["applied"]["tags"] == {"added": 2, "removed": 0}
    assert load_tags(folder) == {ids[0]: ["check"]}
    assert load_annotations(folder).images[ids[0]][0].tags == ["hard"]


def test_a_pull_of_a_tool_without_image_tags_changes_no_stored_tags(tmp_path, monkeypatch) -> None:
    client, state, folder, ids, sid, tool = _tagged_session(tmp_path, None)
    set_tags(folder, {ids[1]: ["keep"]})
    monkeypatch.setattr(annotate_api, "open_dataset", lambda project, state: None)
    monkeypatch.setattr(annotate_api, "tool_adapter", lambda name: tool)
    annotate_api._pull_job(
        state, state.project(1), tool, ToolSettings("fiftyone"), sessions.get(folder, sid), sid, Quiet()
    )
    assert not sessions.get(folder, sid).get("image_tags")
    assert client.post(f"/api/projects/1/annotate/{sid}/apply").status_code == 200
    assert load_tags(folder) == {ids[1]: ["keep"]}


class MovedTool(TaggedTool):
    """A tool that says only the first image was edited, and gives the origin of the labels of both."""

    def __init__(
        self, labels: dict[str, list[Label]], origins: dict[str, list[str | None]], edited: str
    ) -> None:
        super().__init__(labels, None)
        self.origins = origins
        self.edited = edited

    def pull(self, dataset, image_ids, project, settings, ref) -> Pulled:
        return Pulled(self.labels, {self.edited}, origins=self.origins)


def test_origins_pair_a_moved_box_and_are_kept_only_for_the_edited_images(tmp_path, monkeypatch) -> None:
    client, state, folder, ids, sid, _ = _tagged_session(tmp_path, None)
    cat = Label("cat", bbox=[0.1, 0.1, 0.2, 0.2])
    other = Label("cat", bbox=[0.5, 0.5, 0.2, 0.2])
    save_annotations(folder, AnnotationSet(Task.DETECTION, ["cat"], {ids[0]: [cat], ids[1]: [other]}, {}))
    moved = Label("cat", bbox=[0.7, 0.7, 0.2, 0.2])  # far from where it was: no overlap with the old box
    tool = MovedTool(
        {ids[0]: [moved], ids[1]: [moved]},
        {ids[0]: [label_hash([cat])], ids[1]: [label_hash([other])]},
        edited=ids[0],
    )
    monkeypatch.setattr(annotate_api, "open_dataset", lambda project, state: None)
    monkeypatch.setattr(annotate_api, "tool_adapter", lambda name: tool)
    result = annotate_api._pull_job(
        state, state.project(1), tool, ToolSettings("fiftyone"), sessions.get(folder, sid), sid, Quiet()
    )
    diff = result["diff"]
    assert (diff["added"], diff["removed"], diff["edited"], diff["images_changed"]) == (0, 0, 1, 1)
    assert "origins" not in result["session"]  # never shown by the API
    assert sessions.get(folder, sid)["origins"] == {
        ids[0]: [label_hash([cat])]
    }  # the other image was not edited
    reply = client.post(f"/api/projects/1/annotate/{sid}/apply")
    assert reply.status_code == 200, reply.text
    applied = reply.json()["applied"]
    assert (applied["added"], applied["removed"], applied["edited"]) == (0, 0, 1)
    saved = load_annotations(folder).images
    assert saved[ids[0]][0].bbox == moved.bbox and saved[ids[1]] == [other]


def _auto_pull(state, folder, sid, tool):
    return annotate_api._pull_job(
        state, state.project(1), tool, ToolSettings("fiftyone"), sessions.get(folder, sid), sid, Quiet(), True
    )


def test_a_pull_from_the_app_applies_at_once_and_the_apply_can_be_undone(tmp_path, monkeypatch) -> None:
    client, state, folder, ids, sid, tool = _tagged_session(tmp_path, {})
    monkeypatch.setattr(annotate_api, "open_dataset", lambda project, state: None)
    result = _auto_pull(state, folder, sid, tool)
    assert result["applied"]["images_changed"] == 1 and "review" not in result
    assert result["session"]["status"] == "applied"
    assert load_annotations(folder).images[ids[0]][0].label == "cat"
    undone = client.post(f"/api/projects/1/annotate/{sid}/undo")
    assert undone.status_code == 200, undone.text
    assert undone.json()["session"]["status"] == "pulled"  # can be applied again, or discarded
    annotations = load_annotations(folder)
    assert not (annotations and annotations.images.get(ids[0]))  # the project is as before the apply
    again = client.post(f"/api/projects/1/annotate/{sid}/undo")
    assert again.status_code == 409 and again.json()["code"] == "undo_not_applied"
    assert client.post(f"/api/projects/1/annotate/{sid}/apply").status_code == 200


def test_an_apply_cannot_be_undone_after_the_annotations_changed(tmp_path, monkeypatch) -> None:
    client, state, folder, ids, sid, tool = _tagged_session(tmp_path, {})
    monkeypatch.setattr(annotate_api, "open_dataset", lambda project, state: None)
    _auto_pull(state, folder, sid, tool)
    with annotations_lock(folder):
        current = load_annotations(folder)
        current.images[ids[1]] = [Label("cat", bbox=[0.5, 0.5, 0.2, 0.2])]
        save_annotations(folder, current)
    reply = client.post(f"/api/projects/1/annotate/{sid}/undo")
    assert reply.status_code == 409 and reply.json()["code"] == "undo_changed_since"


def test_a_project_that_asks_for_a_review_keeps_the_pull_for_the_review(tmp_path, monkeypatch) -> None:
    client, state, folder, ids, sid, tool = _tagged_session(tmp_path, {})
    monkeypatch.setattr(annotate_api, "open_dataset", lambda project, state: None)
    assert client.get("/api/projects/1/annotate/prefs").json() == {"review_first": False}
    assert client.put("/api/projects/1/annotate/prefs", json={"review_first": True}).json() == {
        "review_first": True
    }
    result = _auto_pull(state, folder, sid, tool)
    assert result["review"] == "asked" and "applied" not in result
    assert sessions.get(folder, sid)["status"] == "pulled"


@pytest.mark.parametrize(
    ("summary", "why"),
    [
        ({"images_changed": 0}, "nothing_changed"),
        ({"images_changed": 1, "problems": [{"code": "box_invalid"}]}, "problems"),
        ({"images_changed": 1, "problems": [], "unknown_classes": ["dog"]}, "unknown_classes"),
        ({"images_changed": 2, "problems": [], "unknown_classes": []}, ""),
    ],
)
def test_what_needs_a_review(summary, why) -> None:
    assert annotate_api._needs_review(summary) == why


def test_an_apply_that_fails_leaves_the_edits_for_the_review(tmp_path, monkeypatch) -> None:
    client, state, folder, ids, sid, tool = _tagged_session(tmp_path, {})
    monkeypatch.setattr(annotate_api, "open_dataset", lambda project, state: None)

    monkeypatch.setattr(
        annotate_api, "_apply_pulled", Raises(ApiError(409, "annotations_changed", "changed"))
    )
    result = _auto_pull(state, folder, sid, tool)
    assert result["review"] == "annotations_changed" and "applied" not in result


def test_a_session_whose_safety_copy_is_gone_cannot_be_undone(tmp_path, monkeypatch) -> None:
    client, state, folder, ids, sid, tool = _tagged_session(tmp_path, {})
    monkeypatch.setattr(annotate_api, "open_dataset", lambda project, state: None)
    with annotations_lock(folder):  # the project has annotations before the apply: a safety copy is made
        save_annotations(folder, AnnotationSet(Task.DETECTION, ["cat"], {ids[1]: []}, {}))
    result = _auto_pull(state, folder, sid, tool)
    (folder / result["applied"]["backup"]).unlink()
    reply = client.post(f"/api/projects/1/annotate/{sid}/undo")
    assert reply.status_code == 409 and reply.json()["code"] == "undo_not_applied"


def test_an_applied_session_is_read_again_only_by_a_send_from_the_app(tmp_path, monkeypatch) -> None:
    client, state, folder, ids, sid, tool = _tagged_session(tmp_path, {})
    monkeypatch.setattr(annotate_api, "open_dataset", lambda project, state: None)
    _auto_pull(state, folder, sid, tool)
    monkeypatch.setattr(annotate_api, "session_tool", lambda name: tool)
    plain = client.post(f"/api/projects/1/annotate/{sid}/pull")
    assert plain.status_code == 409 and plain.json()["code"] == "session_finished"
    again = client.post(f"/api/projects/1/annotate/{sid}/pull?apply=auto")
    assert again.status_code == 200, again.text  # the image was edited again after the send: read it again


class FakeTool:
    name = "fiftyone"

    def __init__(self):
        self.pulled: dict[str, list[Label]] = {}
        self.closed: list[dict] = []
        self.fail = ""
        self.told: tuple[str, list[str]] | None = None

    def check(self, settings):
        if self.fail:
            raise ToolError(self.fail)
        return f"connected to {settings.url}"

    def send(self, dataset, image_ids, project, settings, session_id):
        if self.fail:
            raise ToolError(self.fail)
        return Sent([{"label": "Task", "url": "http://cvat/tasks/1"}], {"anno_key": session_id})

    def pull(self, dataset, image_ids, project, settings, ref):
        return {i: self.pulled.get(i, []) for i in image_ids}

    def applied(self, dataset, image_ids, project, labels, marks=None):
        self.told = ("applied", list(image_ids))

    def discarded(self, dataset, image_ids, project, labels):
        self.told = ("discarded", list(image_ids))

    def close(self, dataset, settings, ref):
        self.closed.append(ref)


@pytest.fixture
def env(tmp_path, monkeypatch):
    client, state = make_client(tmp_path)
    tool = FakeTool()
    monkeypatch.setitem(registry.OVERRIDES, "fiftyone", tool)
    monkeypatch.setattr(
        annotate_api, "prepare_dataset", lambda project, state, on_progress=None: SimpleNamespace()
    )
    monkeypatch.setattr(annotate_api, "open_dataset", lambda project, state: SimpleNamespace())
    body = {"name": "p", "task": "detection", "classes": ["cat"]}
    pid = client.post("/api/projects", json=body).json()["id"]
    paths = []
    for i in range(2):
        paths.append(tmp_path / "img" / f"i{i}.png")
        make_image(paths[-1], seed=i)
    assert upload(client, pid, paths).status_code == 200
    ids = [i["id"] for i in client.get(f"/api/projects/{pid}/images").json()["items"]]
    return SimpleNamespace(client=client, tool=tool, pid=pid, ids=ids, state=state)


def wait(env, job):
    for _ in range(200):
        jobs = env.client.get(f"/api/projects/{env.pid}/jobs").json()
        data = next(j for j in jobs if j["id"] == job["id"])
        if data["status"] in ("done", "failed", "cancelled"):
            return data
        time.sleep(0.05)
    raise AssertionError("job did not finish")


def configure(env):
    body = {"url": "http://cvat", "username": "u", "secret": "pw-123"}
    r = env.client.put("/api/annotation-tools/cvat", json=body)
    assert r.status_code == 200
    return r.json()


def start(env, **body):
    return env.client.post(f"/api/projects/{env.pid}/annotate", json={"tool": "fiftyone", **body})


def test_tools_settings_never_return_secret(env, remotes):
    assert "pw-123" not in str(configure(env))
    tools = env.client.get("/api/annotation-tools").json()
    assert [t["tool"] for t in tools] == ["fiftyone", "cvat"]
    assert "pw-123" not in str(tools) and next(t for t in tools if t["tool"] == "cvat")["configured"]
    assert "pw-123" not in (env.state.settings.workspace / "tools.json").read_text()
    ok = env.client.post("/api/annotation-tools/cvat/test").json()
    assert (ok["ok"], ok["message"], ok["code"]) == (True, "connected to http://cvat", "test_connected")
    assert ok["params"] == {"url": "http://cvat", "user": "u"}
    remotes["cvat"].fail = "Bad login."
    bad = env.client.post("/api/annotation-tools/cvat/test").json()
    assert (bad["ok"], bad["message"], bad["code"]) == (False, "Bad login.", "tool_error")
    assert env.client.delete("/api/annotation-tools/cvat").json() == {"removed": True}
    after = next(t for t in env.client.get("/api/annotation-tools").json() if t["tool"] == "cvat")
    assert not after["configured"]
    assert env.client.put("/api/annotation-tools/cvat", json={"url": ""}).status_code == 400
    assert env.client.put("/api/annotation-tools/nope", json={}).status_code == 404
    old = env.client.put("/api/annotation-tools/labelstudio", json={"url": "http://ls", "secret": "x"})
    assert old.status_code == 404 and old.json()["code"] == "tool_unknown"  # a tool that was removed


def test_send_requires_a_selection(env):
    r = start(env, scope="selected", ids=["zz"])
    assert r.status_code == 400 and "No images" in r.json()["detail"]
    assert env.client.post("/api/projects/99/annotate", json={"tool": "fiftyone"}).status_code == 404


def test_full_flow(env):
    job = wait(env, start(env, scope="all").json())
    assert job["status"] == "done", job
    assert (job["done"], job["total"]) == (100, 100)  # the bar ends full
    session = job["result"]["session"]
    assert job["result"]["links"][0]["url"] == "http://cvat/tasks/1"
    assert session["status"] == "open" and session["images"] == 2 and "image_ids" not in session

    base = f"/api/projects/{env.pid}/annotate/{session['id']}"
    assert env.client.post(f"{base}/apply").status_code == 400  # not pulled yet
    first = [Label("cat", bbox=[0.1, 0.1, 0.3, 0.3]), Label("Bird", bbox=[0.5, 0.5, 0.2, 0.2])]
    env.tool.pulled = {env.ids[0]: first}
    pulled = wait(env, env.client.post(f"{base}/pull").json())
    assert pulled["status"] == "done", pulled
    diff = pulled["result"]["diff"]
    assert diff["added"] == 2 and diff["unknown_classes"] == ["Bird"]
    assert load_annotations(env.state.store.dir(env.pid)) is None  # nothing applied yet

    env.tool.pulled[env.ids[1]] = [Label("cat", bbox=[0, 0, 0.5, 0.5])]  # people keep editing: pull again
    again = wait(env, env.client.post(f"{base}/pull").json())
    assert again["result"]["diff"]["added"] == 3
    listed = env.client.get(f"/api/projects/{env.pid}/annotate").json()["sessions"]
    assert listed[0]["status"] == "pulled" and listed[0]["diff"]["added"] == 3

    applied = env.client.post(f"{base}/apply").json()["applied"]
    assert applied["added"] == 3 and applied["new_classes"] == ["Bird"]
    saved = load_annotations(env.state.store.dir(env.pid))
    assert len(saved.images[env.ids[0]]) == 2 and env.state.store.get(env.pid).classes == ["cat", "Bird"]
    assert env.client.post(f"{base}/pull").status_code == 409
    assert env.client.post(f"{base}/discard").status_code == 409  # applied: nothing to discard
    assert env.client.post(f"{base}/apply").status_code in (400, 409)  # a second click changes nothing
    listed = env.client.get(f"/api/projects/{env.pid}/annotate").json()["sessions"]
    assert listed[0]["status"] == "applied"

    r = env.client.delete(base)
    assert r.json() == {"closed": True} and env.tool.closed == [{"anno_key": session["id"]}]
    assert env.client.get(f"/api/projects/{env.pid}/annotate").json() == {
        "sessions": [],
        "edited_count": 0,
        "edited": {},
    }
    assert env.client.delete(base).status_code == 404


def test_discard_and_tool_errors(env):
    env.tool.fail = "Cannot reach the server."
    job = wait(env, start(env).json())
    assert job["status"] == "failed" and "Cannot reach the server." in job["error"]
    env.tool.fail = ""
    job = wait(env, start(env).json())
    base = f"/api/projects/{env.pid}/annotate/{job['result']['session']['id']}"
    assert env.client.post(f"{base}/discard").json() == {"discarded": True}
    assert env.client.post(f"{base}/pull").status_code == 409
    assert env.client.post(f"/api/projects/{env.pid}/annotate/nope/pull").status_code == 404


def test_a_task_or_job_can_be_sent_for_editing(env):
    """Scope ``task`` sends exactly the active images of one task (or of one of its jobs)."""
    task = env.client.get(f"/api/projects/{env.pid}/tasks").json()["tasks"][0]
    assert task["images"] == 2
    job = wait(env, start(env, scope="task", task=task["id"]).json())
    assert job["status"] == "done", job
    session = job["result"]["session"]
    assert (session["scope"], session["task"], session["images"]) == ("task", task["id"], 2)
    assert "job" not in session
    whole = start(env, scope="task", task=task["id"], job=1).json()  # a single job holds the whole task
    assert wait(env, whole)["result"]["session"]["job"] == 1


def test_sending_a_task_that_does_not_exist_or_without_one_is_refused(env):
    assert start(env, scope="task", task=99).status_code == 404
    assert start(env, scope="task", task=1, job=9).json()["code"] == "job_not_found"
    assert start(env, scope="task").json()["code"] == "task_required"


def _pulled_session(env):
    session = wait(env, start(env, scope="all").json())["result"]["session"]
    base = f"/api/projects/{env.pid}/annotate/{session['id']}"
    env.tool.pulled = {env.ids[0]: [Label("cat", bbox=[0.1, 0.1, 0.3, 0.3])]}
    assert wait(env, env.client.post(f"{base}/pull").json())["status"] == "done"
    return base


def test_apply_refused_when_local_labels_changed_since_pull(env):
    base = _pulled_session(env)
    other = {env.ids[1]: [Label("cat", bbox=[0.2, 0.2, 0.2, 0.2])]}  # e.g. a sync or an import
    save_annotations(env.state.store.dir(env.pid), AnnotationSet(Task.DETECTION, ["cat"], other, {}))
    r = env.client.post(f"{base}/apply")
    assert r.status_code == 409
    assert r.json()["detail"] == (
        "The annotations of 1 images changed since you brought them back: bring them back again."
    )
    listed = env.client.get(f"/api/projects/{env.pid}/annotate").json()["sessions"][0]
    assert listed["status"] == "pulled" and "base" not in listed
    wait(env, env.client.post(f"{base}/pull").json())  # pulling again records the new state
    assert env.client.post(f"{base}/apply").status_code == 200


def test_apply_and_discard_of_the_same_session_cannot_both_succeed(env):
    """Both wait for the annotations lock; the one that gets it first wins and the other is refused (409)."""
    base = _pulled_session(env)
    with ThreadPoolExecutor(max_workers=2) as pool, annotations_lock(env.state.store.dir(env.pid)):
        apply = pool.submit(env.client.post, f"{base}/apply")
        discard = pool.submit(env.client.post, f"{base}/discard")
        time.sleep(0.5)  # both requests are past their first checks and wait for the lock
    codes = sorted([apply.result().status_code, discard.result().status_code])
    assert codes == [200, 409]
    final = env.client.get(f"/api/projects/{env.pid}/annotate").json()["sessions"][0]["status"]
    assert final == ("applied" if apply.result().status_code == 200 else "discarded")
    saved = load_annotations(env.state.store.dir(env.pid))
    assert bool(saved and saved.images.get(env.ids[0])) == (final == "applied")


def test_apply_after_discard_is_refused(env):
    base = _pulled_session(env)
    assert env.client.post(f"{base}/discard").status_code == 200
    r = env.client.post(f"{base}/apply")
    assert r.status_code in (400, 409)
    assert load_annotations(env.state.store.dir(env.pid)) is None


def _legacy_session(env, tool):
    """A session an old workspace may hold: made when ActiveLabel still had edit sessions in other tools."""

    return sessions.create(
        env.state.store.dir(env.pid),
        tool,
        "all",
        env.ids,
        [{"label": "Task", "url": "http://cvat/tasks/1"}],
        {"anno_key": "al_old"},
    )


@pytest.mark.parametrize(
    ("tool", "status", "code"), [("cvat", 400, "tool_unsupported"), ("labelstudio", 404, "tool_unknown")]
)
def test_only_fiftyone_opens_edit_sessions(env, tool, status, code):
    assert start(env).status_code == 200  # the fiftyone fake still works
    r = env.client.post(f"/api/projects/{env.pid}/annotate", json={"tool": tool})
    assert r.status_code == status and r.json()["code"] == code
    assert env.client.post(f"/api/projects/{env.pid}/annotate", json={"tool": "nope"}).status_code == 404


@pytest.mark.parametrize("tool", ["cvat", "labelstudio"])
def test_old_session_of_a_removed_tool_is_listed_and_closed_without_contacting_anything(env, remotes, tool):
    old = _legacy_session(env, tool)
    listed = env.client.get(f"/api/projects/{env.pid}/annotate").json()["sessions"]
    assert [x["id"] for x in listed] == [old["id"]] and listed[0]["tool"] == tool
    base = f"/api/projects/{env.pid}/annotate/{old['id']}"
    assert env.client.post(f"{base}/pull").json()["code"] == "tool_unsupported"
    r = env.client.request("DELETE", base, json={"delete_remote": True})  # an old client may still send this
    assert r.status_code == 200 and r.json() == {"closed": True}
    assert env.client.get(f"/api/projects/{env.pid}/annotate").json() == {
        "sessions": [],
        "edited_count": 0,
        "edited": {},
    }
    assert not env.tool.closed and not remotes["cvat"].calls  # no tool was contacted


def test_a_tool_url_with_spaces_or_without_a_server_is_refused_and_spaces_around_it_are_dropped(env, remotes):
    for bad in ("  http://127.0.0.1:8113  /x y", "cvat.local:8080", "http://my host"):
        r = env.client.put("/api/annotation-tools/cvat", json={"url": bad, "username": "u", "secret": "pw"})
        assert r.status_code == 400 and r.json()["code"] == "url_invalid", bad
    cvat = next(t for t in env.client.get("/api/annotation-tools").json() if t["tool"] == "cvat")
    assert cvat["url"] == ""  # nothing was saved
    body = {"url": "  http://cvat.local:8080/  ", "username": " u ", "secret": "pw"}
    saved = env.client.put("/api/annotation-tools/cvat", json=body)
    assert saved.status_code == 200 and saved.json()["url"] == "http://cvat.local:8080"


def test_apply_and_discard_tell_the_tool_and_a_failing_tool_does_not_undo_them(env):
    job = wait(env, start(env, scope="all").json())
    session = job["result"]["session"]
    base = f"/api/projects/{env.pid}/annotate/{session['id']}"
    assert env.client.post(f"{base}/discard").json() == {"discarded": True}
    assert env.tool.told == ("discarded", env.ids)

    second = wait(env, start(env, scope="all").json())["result"]["session"]
    base = f"/api/projects/{env.pid}/annotate/{second['id']}"
    env.tool.pulled = {env.ids[0]: [Label("cat", bbox=[0.1, 0.1, 0.3, 0.3])]}
    assert wait(env, env.client.post(f"{base}/pull").json())["status"] == "done"

    env.tool.applied = Raises(RuntimeError("FiftyOne is down"))
    assert env.client.post(f"{base}/apply").status_code == 200  # the apply already happened
    listed = env.client.get(f"/api/projects/{env.pid}/annotate").json()["sessions"]
    assert next(s for s in listed if s["id"] == second["id"])["status"] == "applied"


def test_a_keypoints_project_cannot_open_a_fiftyone_session(env):
    """#458: the App cannot edit keypoints, so the API refuses instead of only the interface."""
    body = {"name": "k", "task": "keypoints", "classes": ["person"], "keypoint_names": ["nose"]}
    pid = env.client.post("/api/projects", json=body).json()["id"]
    for scope in ("all", "task"):
        reply = env.client.post(f"/api/projects/{pid}/annotate", json={"tool": "fiftyone", "scope": scope})
        assert reply.status_code == 400 and reply.json()["code"] == "fiftyone_keypoints_not_editable", (
            reply.text
        )
    assert env.client.get(f"/api/projects/{pid}/annotate").json() == {
        "sessions": [],
        "edited_count": 0,
        "edited": {},
    }


def test_a_regression_project_cannot_open_a_fiftyone_session(env):
    """#619: values are edited in ActiveLabel; FiftyOne only shows them, so the API refuses a session."""
    body = {"name": "r", "task": "regression", "classes": ["age"]}
    pid = env.client.post("/api/projects", json=body).json()["id"]
    reply = env.client.post(f"/api/projects/{pid}/annotate", json={"tool": "fiftyone", "scope": "all"})
    assert reply.status_code == 400 and reply.json()["code"] == "fiftyone_regression_not_editable", reply.text
    assert env.client.get(f"/api/projects/{pid}/annotate").json() == {
        "sessions": [],
        "edited_count": 0,
        "edited": {},
    }


def test_summary_source_says_the_labels_were_last_sessiond_by_a_fiftyone_session(env):
    """#459: after an apply the annotations summary keeps the original source and names the session."""
    save_annotations(
        env.state.store.dir(env.pid),
        AnnotationSet(Task.DETECTION, ["cat"], {}, {"format": "coco", "files": ["a.json"]}),
    )
    session = wait(env, start(env, scope="all").json())["result"]["session"]
    base = f"/api/projects/{env.pid}/annotate/{session['id']}"
    env.tool.pulled = {env.ids[0]: [Label("cat", bbox=[0.1, 0.1, 0.3, 0.3])]}
    assert wait(env, env.client.post(f"{base}/pull").json())["status"] == "done"
    assert env.client.post(f"{base}/apply").status_code == 200
    source = env.client.get(f"/api/projects/{env.pid}/annotations").json()["source"]
    assert source["format"] == "coco" and source["files"] == ["a.json"]  # the import is still told
    assert source["last_session"]["tool"] == "fiftyone" and source["last_session"]["session"] == session["id"]
    assert source["last_session"]["at"]


def test_sending_the_same_images_again_reuses_the_open_session(env):
    """#699: "Edit in FiftyOne" twice does not make a second session; a pulled one is not reused."""
    first = wait(env, start(env, scope="all").json())["result"]["session"]
    again = wait(env, start(env, scope="all").json())["result"]
    assert again["session"]["id"] == first["id"]
    listed = env.client.get(f"/api/projects/{env.pid}/annotate").json()["sessions"]
    assert [s["id"] for s in listed] == [first["id"]]
    other = wait(env, start(env, scope="selected", ids=env.ids[:1]).json())["result"]["session"]
    assert other["id"] != first["id"]  # other images: another session
    wait(env, env.client.post(f"/api/projects/{env.pid}/annotate/{first['id']}/pull").json())
    third = wait(env, start(env, scope="all").json())["result"]["session"]
    assert third["id"] not in (first["id"], other["id"])  # the first one was pulled: a new one is opened
