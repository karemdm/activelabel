"""Tests of what depends on a dataset version (``activelabel.web.core.dataset_usage``)."""

from api_client import make_client

from activelabel.web.core.dataset_usage import prune_kept_versions, runs_using, versions_using_images


def test_nothing_depends_on_a_project_without_versions_or_runs(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    assert runs_using(state, 1, 1) == ([], [])
    assert versions_using_images(state, 1, {"a"})["versions"] == []


def test_pruning_the_kept_versions_of_a_project_without_models_removes_them(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    kept = state.store.dir(1) / "datasets" / "deleted"
    kept.mkdir(parents=True)
    (kept / "v1.json").write_text("{}", encoding="utf-8")
    prune_kept_versions(state, 1)
    assert not kept.exists()
