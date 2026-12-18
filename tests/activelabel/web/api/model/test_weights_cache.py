"""HTTP API of the optional cache of pretrained weights (#891)."""

from api_client import make_client

from activelabel.training.environment import weights_cache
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
