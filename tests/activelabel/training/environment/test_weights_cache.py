"""The optional cache of pretrained weights and the offline mode (#891)."""

import json
from pathlib import Path

import pytest
from training_fakes import FAKE_WORKER, settled, wait_for

from activelabel.training.environment import weights_cache
from activelabel.training.runs.config import RunConfig
from activelabel.training.runs.store import RunStore

#: A worker that "downloads" its weights where TORCH_HOME says, once, then trains as the fake worker does.
DOWNLOADING = (
    "import os\n"
    "from pathlib import Path\n"
    "_w = Path(os.environ['TORCH_HOME']) / 'hub' / 'r18.pth'\n"
    "if not _w.exists():\n"
    "    _w.parent.mkdir(parents=True, exist_ok=True)\n"
    "    _w.write_bytes(b'w' * 100)\n"
)


def _job_folder(workspace: Path) -> Path:
    folder = workspace / "training" / "tmp" / "r1"
    folder.mkdir(parents=True)
    return folder


def test_the_cache_is_off_by_default_and_keeps_the_other_settings(tmp_path):
    assert weights_cache.enabled(tmp_path) is False
    (tmp_path / "settings.json").write_text(json.dumps({"licences": {"x": 1}}), encoding="utf-8")
    weights_cache.set_enabled(tmp_path, True)
    assert weights_cache.enabled(tmp_path) is True
    assert json.loads((tmp_path / "settings.json").read_text())["licences"] == {"x": 1}
    weights_cache.set_enabled(tmp_path, False)
    assert weights_cache.enabled(tmp_path) is False
    (tmp_path / "settings.json").write_text("[1]", encoding="utf-8")  # not a mapping: read as off
    assert weights_cache.enabled(tmp_path) is False
    weights_cache.set_enabled(tmp_path, True)
    assert weights_cache.enabled(tmp_path) is True


def test_with_the_cache_off_the_workers_get_no_extra_variables(tmp_path, monkeypatch):
    monkeypatch.delenv("ACTIVELABEL_OFFLINE", raising=False)
    assert weights_cache.env(_job_folder(tmp_path)) == {}


def test_with_the_cache_on_the_downloads_go_to_the_cache_and_the_job_reports_what_it_added(
    tmp_path, monkeypatch
):
    monkeypatch.delenv("ACTIVELABEL_OFFLINE", raising=False)
    weights_cache.set_enabled(tmp_path, True)
    cache = weights_cache.cache_dir(tmp_path)
    (cache / "t" / "hub").mkdir(parents=True)
    (cache / "t" / "hub" / "old.pth").write_bytes(b"o" * 4)
    tmp = _job_folder(tmp_path)
    env = weights_cache.env(tmp)
    assert env == {
        "TORCH_HOME": str(cache / "t"),
        "HF_HOME": str(cache / "h"),
        "HF_HUB_CACHE": str(cache / "h"),
        "ACTIVELABEL_DOWNLOADS": str(cache / "parts"),  # a cut download goes on from its part (#3437)
    }
    (cache / "t" / "hub" / "new.pth").write_bytes(b"n" * 9)
    weights_cache.env(tmp)  # a second process of the same job does not move the starting point
    assert weights_cache.added(tmp) == [{"name": "cache/t/hub/new.pth", "bytes": 9}]
    assert weights_cache.size(tmp_path) == 13
    assert weights_cache.added(tmp_path / "never-used") == []  # a job that never used the cache


def test_a_damaged_starting_point_counts_everything_as_added(tmp_path):
    tmp = _job_folder(tmp_path)
    (tmp / weights_cache.BEFORE_FILE).write_text("not json", encoding="utf-8")
    (weights_cache.cache_dir(tmp_path) / "h").mkdir(parents=True)
    (weights_cache.cache_dir(tmp_path) / "h" / "m.safetensors").write_bytes(b"m")
    assert [f["bytes"] for f in weights_cache.added(tmp)] == [1]


def test_clear_deletes_the_cache_and_reports_the_bytes(tmp_path):
    assert weights_cache.size(tmp_path) == 0 and weights_cache.clear(tmp_path) == 0
    (weights_cache.cache_dir(tmp_path) / "t").mkdir(parents=True)
    (weights_cache.cache_dir(tmp_path) / "t" / "a.pth").write_bytes(b"x" * 6)
    assert weights_cache.clear(tmp_path) == 6
    assert not weights_cache.cache_dir(tmp_path).exists()


@pytest.mark.parametrize(
    ("value", "expected"), [("1", True), ("TRUE", True), (" yes ", True), ("0", False), ("", False)]
)
def test_the_offline_mode_reads_its_variable(monkeypatch, value, expected):
    monkeypatch.setenv("ACTIVELABEL_OFFLINE", value)
    assert weights_cache.offline() is expected


def test_the_offline_mode_keeps_the_workers_off_the_network(tmp_path, monkeypatch):
    monkeypatch.setenv("ACTIVELABEL_OFFLINE", "1")
    assert weights_cache.env(_job_folder(tmp_path)) == {
        "HF_HUB_OFFLINE": "1",
        "TRANSFORMERS_OFFLINE": "1",
        "YOLO_OFFLINE": "1",
    }


def test_the_folder_of_wheels_is_the_one_in_the_variable_or_the_default(tmp_path, monkeypatch):
    monkeypatch.delenv("ACTIVELABEL_WHEELS", raising=False)
    assert weights_cache.wheels_dir(tmp_path) == tmp_path / "training" / "wheels"
    monkeypatch.setenv("ACTIVELABEL_WHEELS", str(tmp_path / "mine"))
    assert weights_cache.wheels_dir(tmp_path) == tmp_path / "mine"


def _train(state, runner, tmp_path) -> dict:
    (tmp_path / "fake_worker.py").write_text(DOWNLOADING + FAKE_WORKER, encoding="utf-8")
    store = RunStore(state.store.dir(1))
    config = RunConfig(dataset=1, model="resnet18", params={"epochs": 1}, metric="accuracy")
    number = store.create(config)["number"]
    runner.enqueue(1, number)
    return wait_for(settled(store, number))


def test_with_the_cache_on_the_second_run_of_a_model_downloads_nothing(setup, tmp_path, monkeypatch):
    monkeypatch.delenv("ACTIVELABEL_OFFLINE", raising=False)
    _client, state, runner = setup
    weights_cache.set_enabled(state.settings.workspace, True)
    first = _train(state, runner, tmp_path)
    second = _train(state, runner, tmp_path)
    assert first["status"] == "done" and first["downloads"]["bytes"] == 100
    assert (
        second["status"] == "done"
        and second["downloads"]["bytes"] == 0
        and second["downloads"]["files"] == []
    )
    assert weights_cache.size(state.settings.workspace) >= 100


def test_with_the_cache_off_every_run_downloads_and_deletes_its_own(setup, tmp_path, monkeypatch):
    monkeypatch.delenv("ACTIVELABEL_OFFLINE", raising=False)
    _client, state, runner = setup
    first = _train(state, runner, tmp_path)
    second = _train(state, runner, tmp_path)
    assert first["downloads"]["bytes"] == second["downloads"]["bytes"] == 100
    assert weights_cache.size(state.settings.workspace) == 0


@pytest.mark.parametrize("prefix", weights_cache.ALWAYS_CACHED)
def test_the_embedding_jobs_of_the_curation_always_use_the_cache(tmp_path, monkeypatch, prefix):
    """#1736: the map, the text search and the zero-shot downloaded up to 815 MB on every job."""
    monkeypatch.delenv("ACTIVELABEL_OFFLINE", raising=False)
    tmp = tmp_path / "training" / "tmp" / f"{prefix}abc"
    tmp.mkdir(parents=True)
    assert weights_cache.enabled(tmp_path) is False
    assert weights_cache.env(tmp)["TORCH_HOME"] == str(weights_cache.cache_dir(tmp_path) / "t")


def test_a_model_is_known_as_cached_once_a_job_left_its_weights(tmp_path):
    assert weights_cache.has_model(tmp_path, "m") is False
    weights_cache.remember_model(tmp_path, "m")
    assert weights_cache.has_model(tmp_path, "m") is False  # recorded, but no weight file in the cache
    (weights_cache.cache_dir(tmp_path) / "t" / "m.pth").parent.mkdir(parents=True)
    (weights_cache.cache_dir(tmp_path) / "t" / "m.pth").write_bytes(b"w")
    weights_cache.remember_model(tmp_path, "m")
    assert weights_cache.has_model(tmp_path, "m") is True
    assert weights_cache.has_model(tmp_path, "other") is False
    weights_cache.clear(tmp_path)
    assert weights_cache.has_model(tmp_path, "m") is False
