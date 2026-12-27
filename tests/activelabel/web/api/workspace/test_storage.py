"""HTTP API of the disk usage of a project and the cleanup of its runs (#892)."""

from api_client import make_client

from activelabel.training.runs.config import RunConfig
from activelabel.training.runs.store import RunStore
from activelabel.web.api.workspace import storage as storage_api


def _project(tmp_path):
    client, state = make_client(tmp_path)
    client.app.include_router(storage_api.router)
    client.post("/api/projects", json={"name": "P", "task": "classification", "classes": ["a", "b"]})
    store = RunStore(state.store.dir(1))
    number = store.create(RunConfig(dataset=1, model="resnet18"))["number"]
    store.update(number, status="failed", finished="2020-01-01T00:00:00+00:00")
    (store.path(number) / "best.pt").write_bytes(b"b" * 10)
    (store.path(number) / "last.pt").write_bytes(b"l" * 100)
    return client, state, store, number


def test_usage_by_category_with_what_the_checkpoints_free(tmp_path):
    client, _state, store, _number = _project(tmp_path)
    body = client.get("/api/projects/1/storage").json()
    assert body["categories"]["checkpoints"] == 100 and body["checkpoints"] == {
        "runs": 0,
        "bytes": 0,
        "resume_runs": 1,
        "resume_bytes": 100,
    }
    assert body["total"] == sum(body["categories"].values()) and body["trash"] == 0
    assert client.get("/api/projects/9/storage").status_code == 404


def test_remove_checkpoints_needs_confirmation_and_keeps_the_resume_point_of_a_failed_run(tmp_path):
    client, _state, store, number = _project(tmp_path)
    url = "/api/projects/1/storage/remove-checkpoints"
    refused = client.post(url, json={})
    assert refused.status_code == 400 and refused.json()["code"] == "confirm_required"
    assert client.post(url).status_code == 422
    assert client.get(f"/api/projects/1/runs/{number}").json()["has_checkpoint"] is True
    assert client.post(url, json={"confirm": True}).json() == {"runs": 0, "bytes": 0}  # the failed run stays
    assert client.get(f"/api/projects/1/runs/{number}").json()["has_checkpoint"] is True


def test_remove_checkpoints_with_the_resume_points_hides_resume_and_keeps_the_best_weights(tmp_path):
    client, _state, store, number = _project(tmp_path)
    url = "/api/projects/1/storage/remove-checkpoints"
    assert client.post(url, json={"confirm": True, "resume_points": True}).json() == {"runs": 1, "bytes": 100}
    assert client.get(f"/api/projects/1/runs/{number}").json()["has_checkpoint"] is False
    assert (store.path(number) / "best.pt").exists()
    assert client.post(f"/api/projects/1/runs/{number}/resume").status_code in (400, 409)


def test_old_runs_are_previewed_and_deleted_only_with_confirmation(tmp_path):
    client, _state, store, number = _project(tmp_path)
    preview = client.get("/api/projects/1/storage/old-runs", params={"days": 30}).json()
    assert [r["number"] for r in preview["runs"]] == [number] and preview["bytes"] > 110
    assert client.get("/api/projects/1/storage/old-runs", params={"days": 0}).status_code == 422
    refused = client.post("/api/projects/1/storage/delete-old-runs", json={"days": 30})
    assert refused.status_code == 400 and refused.json()["code"] == "confirm_required"
    bad = client.post("/api/projects/1/storage/delete-old-runs", json={"days": 0, "confirm": True})
    assert bad.status_code == 400 and bad.json()["code"] == "invalid_days"
    assert store.numbers() == [number]
    done = client.post("/api/projects/1/storage/delete-old-runs", json={"days": 30, "confirm": True}).json()
    assert done == {"deleted": [number], "bytes": preview["bytes"]} and store.numbers() == []
