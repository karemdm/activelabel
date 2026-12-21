"""fiftyone_follow: the update starts only while an App of this server may show the project (#1828)."""

from api_client import make_client

from activelabel.web.core import fiftyone_follow


class _Dataset:
    name = "ds"


def test_nothing_starts_without_an_app(tmp_path, monkeypatch):
    _, state = make_client(tmp_path)
    pid = state.store.create("P", "", "detection", ["a"]).id
    monkeypatch.setattr(fiftyone_follow.app, "has_session", lambda: False)
    assert fiftyone_follow.follow_images(state, pid) is False


def test_the_dataset_is_updated_only_while_the_app_shows_it(tmp_path, monkeypatch):
    _, state = make_client(tmp_path)
    pid = state.store.create("P", "", "detection", ["a"]).id
    calls = []
    monkeypatch.setattr(fiftyone_follow.bridge_datasets, "dataset_name", lambda folder, project_id: "ds")
    monkeypatch.setattr(
        fiftyone_follow.bridge_datasets, "existing_dataset", lambda folder, project_id: _Dataset()
    )
    monkeypatch.setattr(fiftyone_follow.follow, "follow_images", lambda ds, m: {"removed": 1, "changed": 0})
    monkeypatch.setattr(fiftyone_follow.app, "refresh_app", lambda ds: calls.append(ds.name))
    monkeypatch.setattr(fiftyone_follow.app, "shown_dataset", lambda: "other")
    folder, manifest = state.store.dir(pid), state.manifest(pid)
    assert fiftyone_follow.update_dataset(folder, pid, manifest) is None
    monkeypatch.setattr(fiftyone_follow.app, "shown_dataset", lambda: "ds")
    assert fiftyone_follow.update_dataset(folder, pid, manifest) == {"removed": 1, "changed": 0}
    assert calls == ["ds"]


def test_a_failure_is_logged_and_never_raised(tmp_path, monkeypatch):
    _, state = make_client(tmp_path)
    pid = state.store.create("P", "", "detection", ["a"]).id

    monkeypatch.setattr(fiftyone_follow.app, "shown_dataset", lambda: 1 / 0)
    assert fiftyone_follow.update_dataset(state.store.dir(pid), pid, state.manifest(pid)) is None
