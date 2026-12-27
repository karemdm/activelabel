"""Disk usage of a project and the cleanup of its runs (#892)."""

from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from activelabel.core.storage import write_json
from activelabel.training import storage
from activelabel.training.runs.config import RunConfig
from activelabel.training.runs.store import RunStore
from activelabel.training.storage import folder_size, walk_sizes

NOW = datetime(2026, 12, 8, tzinfo=UTC)


def _file(path: Path, size: int) -> int:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"x" * size)
    return size


def _run(project: Path, status: str, days_ago: int = 0, weights: int = 10, checkpoint: int = 100) -> int:
    """A run in ``status`` that ended ``days_ago`` days before :data:`NOW`, with best.pt and last.pt."""
    store = RunStore(project)
    number = store.create(RunConfig(dataset=1, model="resnet18"))["number"]
    when = (NOW - timedelta(days=days_ago)).isoformat()
    store.update(number, status=status, finished=when)
    folder = store.path(number)
    _file(folder / "best.pt", weights)
    if checkpoint:
        _file(folder / "last.pt", checkpoint)
    return number


def _save(project: Path, run: int) -> None:
    """A model card that came from ``run`` (its weights moved out of the run)."""
    store = RunStore(project)
    (store.path(run) / "best.pt").unlink(missing_ok=True)
    (store.path(run) / "last.pt").unlink(missing_ok=True)
    write_json(project / "models" / "m1" / "model.json", {"number": 1, "created": "t", "run": run})
    _file(project / "models" / "m1" / "best.pt", 7)
    _file(project / "models" / "m1" / "model.onnx", 3)


def test_usage_adds_each_file_to_its_category_and_matches_the_disk(tmp_path):
    _file(tmp_path / "images" / "a.png", 11)
    _file(tmp_path / "videos" / "v.mp4", 12)
    _file(tmp_path / "thumbs" / "t.jpg", 1)
    _file(tmp_path / "datasets" / "v1.json", 2)
    _file(tmp_path / "runs" / "r1" / "best.pt", 20)
    _file(tmp_path / "runs" / "r1" / "last.pt", 30)
    _file(tmp_path / "runs" / "r1" / "c1" / "last.pt", 5)
    _file(tmp_path / "models" / "m1" / "best.pt", 40)
    _file(tmp_path / "models" / "m1" / "model.onnx", 6)
    _file(tmp_path / "annotations.20261208T010101Z.bak.json", 8)
    _file(tmp_path / "similarity.npz", 9)
    _file(tmp_path / "preannotations" / "p.json", 4)
    _file(tmp_path / "export.log", 3)
    _file(tmp_path / "annotations.json", 50)
    totals = storage.usage(tmp_path)
    assert totals == {
        "images": 24,
        "datasets": 2,
        "runs": 20,
        "checkpoints": 35,
        "models": 40,
        "exports": 6,
        "backups": 8,
        "analyses": 16,
        "other": 50,
    }
    assert sum(totals.values()) == sum(f.stat().st_size for f in tmp_path.rglob("*") if f.is_file())
    assert set(storage.usage(tmp_path / "missing").values()) == {0}


def test_trash_counts_the_folders_of_deleted_projects_only(tmp_path):
    assert storage.trash_size(tmp_path / "missing") == 0
    _file(tmp_path / ".trash-3-abc" / "images" / "a.png", 25)
    _file(tmp_path / "1" / "images" / "b.png", 99)
    assert storage.trash_size(tmp_path) == 25


def test_remove_checkpoints_keeps_best_weights_and_leaves_active_and_saved_runs(tmp_path):
    done = _run(tmp_path, "done")
    running = _run(tmp_path, "running")
    queued = _run(tmp_path, "queued")
    saved = _run(tmp_path, "done")
    _save(tmp_path, saved)
    _file(RunStore(tmp_path).path(saved) / "last.pt", 100)  # a checkpoint left in a saved run is not touched
    assert storage.checkpoints(tmp_path) == {"runs": 1, "bytes": 100, "resume_runs": 0, "resume_bytes": 0}
    assert storage.remove_checkpoints(tmp_path) == {"runs": 1, "bytes": 100}
    runs = RunStore(tmp_path)
    assert not (runs.path(done) / "last.pt").exists() and (runs.path(done) / "best.pt").exists()
    for number in (running, queued, saved):
        assert (runs.path(number) / "last.pt").exists()
    assert (tmp_path / "models" / "m1" / "best.pt").exists()
    assert storage.remove_checkpoints(tmp_path) == {"runs": 0, "bytes": 0}


def test_the_resume_point_of_a_failed_or_canceled_run_stays_unless_asked_for(tmp_path):
    """#3113: the checkpoint is the only way to resume a run that failed or was canceled."""
    done = _run(tmp_path, "done")
    failed = _run(tmp_path, "failed", checkpoint=300)
    canceled = _run(tmp_path, "cancelled", checkpoint=200)
    assert storage.checkpoints(tmp_path) == {"runs": 1, "bytes": 100, "resume_runs": 2, "resume_bytes": 500}
    assert storage.remove_checkpoints(tmp_path) == {"runs": 1, "bytes": 100}
    runs = RunStore(tmp_path)
    assert not (runs.path(done) / "last.pt").exists()
    assert (runs.path(failed) / "last.pt").exists() and (runs.path(canceled) / "last.pt").exists()
    assert storage.checkpoints(tmp_path) == {"runs": 0, "bytes": 0, "resume_runs": 2, "resume_bytes": 500}
    assert storage.remove_checkpoints(tmp_path, resume_points=True) == {"runs": 2, "bytes": 500}
    for number in (failed, canceled):
        assert not (runs.path(number) / "last.pt").exists() and (runs.path(number) / "best.pt").exists()
    assert storage.checkpoints(tmp_path) == {"runs": 0, "bytes": 0, "resume_runs": 0, "resume_bytes": 0}


def test_old_runs_are_the_ended_unsaved_ones_past_the_age(tmp_path):
    old = _run(tmp_path, "done", days_ago=40)
    _run(tmp_path, "cancelled", days_ago=5)
    _run(tmp_path, "running", days_ago=90)
    saved = _run(tmp_path, "done", days_ago=90)
    _save(tmp_path, saved)
    size = folder_size(RunStore(tmp_path).path(old))  # the weights, the configuration and run.json
    assert size > 110
    assert storage.old_runs(tmp_path, 30, NOW) == [{"number": old, "bytes": size}]
    assert [r["number"] for r in storage.old_runs(tmp_path, 1, NOW)] == [old, old + 1]


def test_run_without_an_end_time_counts_from_its_creation(tmp_path):
    number = _run(tmp_path, "failed")
    RunStore(tmp_path).update(number, finished=None)
    created = datetime.fromisoformat(RunStore(tmp_path).get(number)["created"])
    assert [r["number"] for r in storage.old_runs(tmp_path, 1, created + timedelta(days=2))] == [number]
    RunStore(tmp_path).update(number, finished="garbage")
    assert storage.old_runs(tmp_path, 1, NOW) == []


def test_delete_old_runs_removes_only_those_and_reports_the_space(tmp_path):
    old = _run(tmp_path, "done", days_ago=40)
    young = _run(tmp_path, "done", days_ago=2)
    active = _run(tmp_path, "queued", days_ago=40)
    saved = _run(tmp_path, "done", days_ago=40)
    _save(tmp_path, saved)
    runs = RunStore(tmp_path)
    size = folder_size(runs.path(old))
    assert storage.delete_old_runs(tmp_path, 30, NOW) == {"deleted": [old], "bytes": size}
    assert runs.numbers() == [young, active, saved]
    assert (tmp_path / "models" / "m1" / "best.pt").exists()


def test_folder_size_adds_the_files_and_is_zero_for_a_missing_folder(tmp_path):
    _file(tmp_path / "lib" / "a.bin", 10)
    _file(tmp_path / "b.bin", 5)
    assert folder_size(tmp_path) == 15
    assert folder_size(tmp_path / "missing") == 0
    assert sorted(walk_sizes(tmp_path)) == [(("b.bin",), 5), (("lib", "a.bin"), 10)]


def test_walk_sizes_takes_the_sizes_from_the_listing_not_one_lstat_per_file(tmp_path, monkeypatch):
    """#2143: a project of 50 000 images took one ``lstat`` per image (8 s for the Storage card)."""
    _file(tmp_path / "images" / "deep" / "a.png", 3)
    _file(tmp_path / "c.json", 4)
    monkeypatch.setattr(storage.os, "lstat", lambda *args, **kwargs: pytest.fail("one lstat per file"))
    assert sorted(walk_sizes(tmp_path)) == [(("c.json",), 4), (("images", "deep", "a.png"), 3)]
