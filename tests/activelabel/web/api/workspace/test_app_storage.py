"""HTTP API of App settings › Storage: the caches and their Clear (#4059)."""

from api_client import make_client

from activelabel.core.storage import THUMBS_DIR
from activelabel.curation.similarity.parts import FOLDER
from activelabel.exporting.version import EXPORTS_DIR
from activelabel.web.api.workspace import app_storage


def _client(tmp_path):
    client, state = make_client(tmp_path)
    client.app.include_router(app_storage.router)
    client.post("/api/projects", json={"name": "P", "task": "classification", "classes": ["a", "b"]})
    folder = state.store.dir(1)
    (folder / THUMBS_DIR).mkdir(parents=True, exist_ok=True)
    (folder / THUMBS_DIR / "x.jpg").write_bytes(b"t")
    (folder / FOLDER / "m").mkdir(parents=True)
    (folder / FOLDER / "m" / "part-1.npz").write_bytes(b"p")
    return client, state


def test_the_report_counts_the_caches_and_says_nothing_runs(tmp_path):
    client, state = _client(tmp_path)
    body = client.get("/api/storage").json()
    assert body["files"] == {THUMBS_DIR: 1, "embeddings": 1, "exports": 0}
    assert body["embeddings"] == [{"id": 1, "name": "P", "files": 1}]
    assert body["busy"] is None and body["environment"] == {"installed": False}
    assert set(body["paths"]) == {"home", "weights", "exports", "environment"}


def test_each_kind_clears_its_own_files(tmp_path):
    client, state = _client(tmp_path)
    (state.settings.workspace / EXPORTS_DIR).mkdir(parents=True, exist_ok=True)
    (state.settings.workspace / EXPORTS_DIR / "e.zip").write_bytes(b"z")
    assert client.post("/api/storage/thumbs/clear").json() == {"kind": THUMBS_DIR, "files": 1}
    assert client.post("/api/storage/embeddings/clear?project=1").json() == {"kind": "embeddings", "files": 1}
    assert client.post("/api/storage/exports/clear").json() == {"kind": "exports", "files": 1}
    assert client.get("/api/storage").json()["files"] == {THUMBS_DIR: 0, "embeddings": 0, "exports": 0}


def test_an_unknown_kind_a_project_with_another_kind_and_a_missing_project_are_refused(tmp_path):
    client, _state = _client(tmp_path)
    unknown = client.post("/api/storage/images/clear")
    assert unknown.status_code == 404 and unknown.json()["code"] == "unknown_cache"
    wrong = client.post("/api/storage/thumbs/clear?project=1")
    assert wrong.status_code == 400 and wrong.json()["code"] == "cache_project_kind"
    assert client.post("/api/storage/embeddings/clear?project=9").status_code == 404


def test_while_a_job_waits_or_runs_the_report_names_it_and_clearing_is_refused(tmp_path, monkeypatch):
    client, state = _client(tmp_path)
    monkeypatch.setattr(state.scheduler, "snapshot", lambda: {"items": [{"kind": "export", "project_id": 1}]})
    assert client.get("/api/storage").json()["busy"] == {"job": "export", "project": "P"}
    busy = client.post("/api/storage/thumbs/clear")
    assert busy.status_code == 409 and busy.json()["code"] == "busy_training"
    assert (state.store.dir(1) / THUMBS_DIR / "x.jpg").is_file()
