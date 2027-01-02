"""The YOLO worker's checkpoints and state always tell the same epoch, even when it is killed between them."""

import json

import pytest

from activelabel.training.workers import yolo_checkpoint
from activelabel.training.workers.coded_failure import CodedFailure


def _epoch(out, epoch, best):
    """Stage and commit one epoch whose checkpoint holds its number; ``best`` is the best epoch after it."""
    source = out / "ultralytics-last.pt"
    source.write_text(f"epoch {epoch}", encoding="utf-8")
    yolo_checkpoint.stage_epoch(out, source, epoch, best == epoch)
    yolo_checkpoint.commit_epoch(out, {"epoch": epoch, "digest": "d", "best": {"epoch": best}})


def _killed():
    """A worker whose server is gone, just before its epoch counts."""
    raise SystemExit(3)


def _parts(out):
    return sorted(p.name for p in out.glob("*.part"))


def test_each_epoch_puts_its_checkpoints_and_state_in_place(tmp_path):
    _epoch(tmp_path, 1, 1)
    _epoch(tmp_path, 2, 1)
    assert (tmp_path / "last.pt").read_text(encoding="utf-8") == "epoch 2"
    assert (tmp_path / "best.pt").read_text(encoding="utf-8") == "epoch 1"
    assert yolo_checkpoint.read_state(tmp_path)["epoch"] == 2 and not _parts(tmp_path)


def test_a_kill_before_the_state_leaves_the_previous_epoch_whole(tmp_path, monkeypatch):
    _epoch(tmp_path, 1, 1)
    monkeypatch.setattr(yolo_checkpoint.parent_watch, "stop_if_orphan", _killed)
    with pytest.raises(SystemExit):
        _epoch(tmp_path, 2, 2)  # a better epoch, killed before it counts
    assert (tmp_path / "best.pt").read_text(encoding="utf-8") == "epoch 1"  # never overwritten
    state = yolo_checkpoint.read_state(tmp_path)
    assert state["epoch"] == 1 and state["best"] == {"epoch": 1}
    assert (tmp_path / "last.pt").read_text(encoding="utf-8") == "epoch 1"
    assert not _parts(tmp_path)  # the copies of the epoch that never counted are gone


def test_a_kill_after_the_state_is_finished_when_the_run_resumes(tmp_path, monkeypatch):
    _epoch(tmp_path, 1, 1)
    monkeypatch.setattr(yolo_checkpoint, "settle", lambda out, state: None)
    _epoch(tmp_path, 2, 2)  # the state counts epoch 2, its checkpoints are not in place yet
    assert (tmp_path / "last.pt").read_text(encoding="utf-8") == "epoch 1"
    monkeypatch.undo()
    assert yolo_checkpoint.read_state(tmp_path)["epoch"] == 2
    assert (tmp_path / "last.pt").read_text(encoding="utf-8") == "epoch 2"
    assert (tmp_path / "best.pt").read_text(encoding="utf-8") == "epoch 2"
    assert not _parts(tmp_path)


def test_a_state_file_that_cannot_be_read_is_a_coded_failure(tmp_path):
    assert yolo_checkpoint.read_state(tmp_path) == {}
    for broken in ("", '{"epoch": 3', "[1, 2]"):
        (tmp_path / yolo_checkpoint.STATE_FILE).write_text(broken, encoding="utf-8")
        with pytest.raises(CodedFailure) as failure:
            yolo_checkpoint.read_state(tmp_path)
        assert failure.value.code == "resume_state_unreadable"


def test_the_state_is_never_left_half_written(tmp_path, monkeypatch):
    _epoch(tmp_path, 1, 1)
    monkeypatch.setattr(yolo_checkpoint.parent_watch, "stop_if_orphan", _killed)
    with pytest.raises(SystemExit):
        _epoch(tmp_path, 2, 1)
    state = json.loads((tmp_path / yolo_checkpoint.STATE_FILE).read_text(encoding="utf-8"))
    assert state["epoch"] == 1
