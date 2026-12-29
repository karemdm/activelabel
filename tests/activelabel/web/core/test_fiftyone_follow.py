"""fiftyone_follow: a project with a FiftyOne dataset follows its images, App open or not (#1828, #3647)."""

from api_client import make_client

from activelabel.fiftyone_bridge.names import record_name
from activelabel.web.core import fiftyone_follow


class _Dataset:
    name = "ds"


def test_nothing_starts_for_a_project_that_never_used_fiftyone(tmp_path, monkeypatch):
    _, state = make_client(tmp_path)
    pid = state.store.create("P", "", "detection", ["a"]).id
    monkeypatch.setattr(
        fiftyone_follow.threading, "Thread", lambda **kw: (_ for _ in ()).throw(AssertionError)
    )
    assert fiftyone_follow.follow_images(state, pid) is False


def test_a_project_with_a_dataset_follows_without_an_app(tmp_path, monkeypatch):
    _, state = make_client(tmp_path)
    pid = state.store.create("P", "", "detection", ["a"]).id
    record_name(state.store.dir(pid), "ds")
    started = []
    monkeypatch.setattr(fiftyone_follow.app, "has_session", lambda: False)
    monkeypatch.setattr(fiftyone_follow, "update_dataset", lambda *args: started.append(args[1]))
    assert fiftyone_follow.follow_images(state, pid) is True
    for thread in fiftyone_follow.threading.enumerate():
        if thread.name == f"fiftyone-follow-{pid}":
            thread.join(5)
    assert started == [pid]


def test_the_dataset_is_updated_and_only_the_app_showing_it_reads_it_again(tmp_path, monkeypatch):
    _, state = make_client(tmp_path)
    pid = state.store.create("P", "", "detection", ["a"]).id
    calls = []
    monkeypatch.setattr(
        fiftyone_follow.bridge_datasets, "existing_dataset", lambda folder, project_id: _Dataset()
    )
    monkeypatch.setattr(fiftyone_follow.follow, "follow_images", lambda ds, m: {"removed": 1, "changed": 0})
    monkeypatch.setattr(fiftyone_follow.app, "refresh_app", lambda ds: calls.append(ds.name))
    monkeypatch.setattr(fiftyone_follow.app, "shown_dataset", lambda: None)  # no App: updated all the same
    folder, manifest = state.store.dir(pid), state.manifest(pid)
    assert fiftyone_follow.update_dataset(folder, pid, manifest) == {"removed": 1, "changed": 0}
    assert calls == []
    monkeypatch.setattr(fiftyone_follow.app, "shown_dataset", lambda: "ds")
    assert fiftyone_follow.update_dataset(folder, pid, manifest) == {"removed": 1, "changed": 0}
    assert calls == ["ds"]


def test_a_project_without_a_dataset_is_left_alone(tmp_path, monkeypatch):
    _, state = make_client(tmp_path)
    pid = state.store.create("P", "", "detection", ["a"]).id
    monkeypatch.setattr(fiftyone_follow.bridge_datasets, "existing_dataset", lambda folder, project_id: None)
    monkeypatch.setattr(fiftyone_follow.follow, "follow_images", lambda ds, m: 1 / 0)
    assert fiftyone_follow.update_dataset(state.store.dir(pid), pid, state.manifest(pid)) is None


def test_a_failure_is_logged_and_never_raised(tmp_path, monkeypatch):
    _, state = make_client(tmp_path)
    pid = state.store.create("P", "", "detection", ["a"]).id
    monkeypatch.setattr(fiftyone_follow.bridge_datasets, "existing_dataset", lambda folder, project_id: 1 / 0)
    assert fiftyone_follow.update_dataset(state.store.dir(pid), pid, state.manifest(pid)) is None
