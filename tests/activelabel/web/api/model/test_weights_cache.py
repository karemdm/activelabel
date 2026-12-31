"""HTTP API of the optional cache of pretrained weights (#891)."""

from api_client import make_client

from activelabel.curation.text_search.warm import TEXT_HELPERS
from activelabel.training.environment import weights_cache
from activelabel.training.inference.sam_helper import HELPERS
from activelabel.web.api.model import weights_cache as weights_cache_api
from activelabel.web.core import features_report


def _client(tmp_path):
    client, state = make_client(tmp_path)
    client.app.include_router(weights_cache_api.router)
    return client, state


def test_the_cache_is_off_until_it_is_turned_on(tmp_path, monkeypatch):
    monkeypatch.delenv("ACTIVELABEL_OFFLINE", raising=False)
    client, state = _client(tmp_path)
    assert client.get("/api/training/weights-cache").json() == {
        "enabled": False,
        "bytes": 0,
        "offline": False,
        "models": [],
        "path": str(weights_cache.cache_dir(state.settings.workspace)),
        "busy": None,
    }
    assert client.put("/api/training/weights-cache", json={"enabled": True}).json()["enabled"] is True
    assert weights_cache.enabled(state.settings.workspace) is True
    assert client.put("/api/training/weights-cache", json={"enabled": False}).json()["enabled"] is False


def test_the_state_says_when_the_offline_mode_is_on(tmp_path, monkeypatch):
    monkeypatch.setenv("ACTIVELABEL_OFFLINE", "1")
    client, _state = _client(tmp_path)
    assert client.get("/api/training/weights-cache").json()["offline"] is True


def test_clearing_needs_confirmation_and_reports_the_bytes_freed(tmp_path):
    client, state = _client(tmp_path)
    folder = weights_cache.cache_dir(state.settings.workspace) / "t"
    folder.mkdir(parents=True)
    (folder / "a.pth").write_bytes(b"x" * 8)
    refused = client.request("DELETE", "/api/training/weights-cache", json={})
    assert refused.status_code == 400 and refused.json()["code"] == "confirm_required"
    assert client.get("/api/training/weights-cache").json()["bytes"] == 8
    done = client.request("DELETE", "/api/training/weights-cache", json={"confirm": True}).json()
    assert done["freed"] == 8 and done["bytes"] == 0


def test_clearing_is_refused_while_a_job_may_use_the_cache(tmp_path, monkeypatch):
    client, state = _client(tmp_path)
    monkeypatch.setattr(state.scheduler, "snapshot", lambda: {"items": [{"kind": "train", "project_id": 1}]})
    monkeypatch.setattr(features_report, "ENVIRONMENT_KINDS", ("train",))
    busy = client.request("DELETE", "/api/training/weights-cache", json={"confirm": True})
    assert busy.status_code == 409 and busy.json()["code"] == "busy_training"
    assert (
        client.get("/api/training/weights-cache").json()["busy"]["job"] == "train"
    )  # Clear is off, with the reason


def test_clearing_stops_the_warm_workers_and_refuses_a_cache_left_on_disk(tmp_path, monkeypatch):
    # #3862: a warm worker may hold weights of the cache open; what stays is not reported as cleared
    client, state = _client(tmp_path)
    folder = weights_cache.cache_dir(state.settings.workspace) / "t"
    folder.mkdir(parents=True)
    (folder / "a.pth").write_bytes(b"x" * 8)
    steps: list[str] = []
    monkeypatch.setattr(HELPERS, "close", lambda: steps.append("sam") or 0)
    monkeypatch.setattr(TEXT_HELPERS, "close", lambda: steps.append("text") or 0)
    real = weights_cache.clear
    monkeypatch.setattr(weights_cache, "clear", lambda workspace: steps.append("clear") or 0)
    held = client.request("DELETE", "/api/training/weights-cache", json={"confirm": True})
    assert held.status_code == 409 and held.json()["code"] == "weights_cache_in_use"
    assert steps == ["sam", "text", "clear"] and folder.exists()
    monkeypatch.setattr(weights_cache, "clear", real)
    assert client.request("DELETE", "/api/training/weights-cache", json={"confirm": True}).status_code == 200
