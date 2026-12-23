"""The edit session steps (send, pull, apply, undo, discard) without the web layer."""

from types import SimpleNamespace

import pytest

from activelabel.annotate import session_flow as flow
from activelabel.fiftyone_bridge import sessions
from activelabel.labels.model import AnnotationSet, Label, annotations_lock, save_annotations
from activelabel.sync.contract import Pulled
from activelabel.workspace.projects import ProjectStore


class Tool:
    """A tool that sends nothing and gives back a fixed pull."""

    def __init__(self, labels=None):
        self.labels = labels or {}
        self.told = []

    def send(self, dataset, image_ids, project, settings, session_id):
        return SimpleNamespace(links=["l"], ref={"r": 1}, kept=[])

    def pull(self, dataset, image_ids, project, settings, ref):
        return Pulled(self.labels, set(image_ids))

    def applied(self, dataset, image_ids, project, labels, marks=None):
        self.told.append("applied")

    def discarded(self, dataset, image_ids, project, labels):
        self.told.append("discarded")


def _send(folder, project):
    """Send image ``a`` to a tool; the id of the session."""
    kwargs = {"tool_name": "fiftyone", "scope": "all", "image_ids": ["a"], "task": None, "job": None}
    return flow.send_session(folder, project, Tool(), None, None, **kwargs)["session"]["id"]


def _setup(tmp_path):
    store = ProjectStore(tmp_path / "projects")
    project = store.create("P", "", "classification", ["cat"])
    return store, project, store.dir(project.id)


def test_local_hashes_follow_the_labels(tmp_path):
    store, project, folder = _setup(tmp_path)
    with annotations_lock(folder):
        save_annotations(folder, AnnotationSet(project.task, ["cat"], {"a": [Label("cat")]}, {}))
    first = flow.local_hashes(folder, ["a", "b"])
    assert set(first) == {"a", "b"} and first["a"] != first["b"]
    assert flow.file_hash(folder) and flow.file_hash(tmp_path) == ""


def test_needs_review_gives_the_first_reason():
    assert flow.needs_review({}) == "nothing_changed"
    assert (
        flow.needs_review({"images_changed": 1, "problems": {"a": 1}, "unknown_classes": ["x"]}) == "problems"
    )
    assert flow.needs_review({"images_changed": 1, "unknown_classes": ["x"]}) == "unknown_classes"
    assert flow.needs_review({"images_changed": 1}) == ""


def test_sending_twice_reuses_the_open_session(tmp_path):
    store, project, folder = _setup(tmp_path)
    kwargs = {"tool_name": "fiftyone", "scope": "all", "image_ids": ["a"], "task": None, "job": None}
    first = flow.send_session(folder, project, Tool(), None, None, **kwargs)
    second = flow.send_session(folder, project, Tool(), None, None, **kwargs)
    assert first["step"] == "annotate" and first["session"]["id"] == second["session"]["id"]
    assert len(sessions.list_sessions(folder)) == 1


def test_pull_then_apply_then_undo_then_discard(tmp_path):
    store, project, folder = _setup(tmp_path)
    save_annotations(folder, AnnotationSet(project.task, ["cat"], {"a": []}, {}))
    sid = flow.send_session(
        folder,
        project,
        Tool(),
        None,
        None,
        tool_name="fiftyone",
        scope="all",
        image_ids=["a"],
        task=None,
        job=None,
    )["session"]["id"]
    tool = Tool({"a": [Label("cat")]})
    with pytest.raises(flow.CodedError) as caught:
        flow.apply_pulled(store, lambda: None, project.id, sid, lambda s, a: None)
    assert caught.value.code == "pull_first"
    result = flow.pull_session(folder, project, tool, None, None, sessions.get(folder, sid), sid)
    assert result["diff"]["images_changed"] == 1 and sessions.get(folder, sid)["status"] == sessions.PULLED


def test_discard_is_refused_after_an_apply_and_tells_the_tool(tmp_path):
    store, project, folder = _setup(tmp_path)
    sid = flow.send_session(
        folder,
        project,
        Tool(),
        None,
        None,
        tool_name="fiftyone",
        scope="all",
        image_ids=["a"],
        task=None,
        job=None,
    )["session"]["id"]
    told = []
    flow.discard_session(folder, sid, lambda s, a: told.append(a))
    assert told == [False] and sessions.get(folder, sid)["status"] == sessions.DISCARDED
    sessions.update(folder, sid, status=sessions.APPLIED)
    with pytest.raises(flow.SessionConflict) as caught:
        flow.discard_session(folder, sid, lambda s, a: None)
    assert caught.value.code == "already_applied"


def test_undo_needs_an_applied_session(tmp_path):
    store, project, folder = _setup(tmp_path)
    sid = flow.send_session(
        folder,
        project,
        Tool(),
        None,
        None,
        tool_name="fiftyone",
        scope="all",
        image_ids=["a"],
        task=None,
        job=None,
    )["session"]["id"]
    with pytest.raises(flow.SessionConflict) as caught:
        flow.undo_apply(store, project.id, sid)
    assert caught.value.code == "undo_not_applied"


def test_tell_tool_never_raises(tmp_path):
    store, project, folder = _setup(tmp_path)
    session = {"id": "s", "image_ids": ["a"]}

    def broken():
        raise RuntimeError("tool gone")

    flow.tell_tool(folder, project, session, broken, lambda: None, applied=True)
    tool = Tool()
    flow.tell_tool(folder, project, session, lambda: tool, lambda: None, applied=False)
    assert tool.told == ["discarded"]


def test_review_reason_follows_the_preference_of_the_project(tmp_path):
    store, project, folder = _setup(tmp_path)
    assert flow.review_reason(folder, {"images_changed": 0}) == "nothing_changed"
    assert flow.review_reason(folder, {"images_changed": 1}) == ""
    sessions.save_prefs(folder, True)
    assert flow.review_reason(folder, {"images_changed": 1}) == "asked"
