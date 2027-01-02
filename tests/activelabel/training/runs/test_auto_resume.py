"""Tests of ``activelabel.training.runs.auto_resume`` (#3436)."""

import json

from activelabel.training.runs import auto_resume
from activelabel.training.runs.config import RunConfig
from activelabel.training.runs.listing import duration_ms
from activelabel.training.runs.store import RunStore


def test_the_setting_keeps_the_other_settings_of_the_workspace(tmp_path):
    (tmp_path / "settings.json").write_text(json.dumps({"licences": {"x": 1}}), encoding="utf-8")
    assert auto_resume.enabled(tmp_path) is True
    auto_resume.set_enabled(tmp_path, False)
    data = json.loads((tmp_path / "settings.json").read_text(encoding="utf-8"))
    assert data["licences"] == {"x": 1} and data["auto_resume"] == {"enabled": False}
    (tmp_path / "settings.json").write_text("[]", encoding="utf-8")
    assert auto_resume.enabled(tmp_path) is True  # a damaged file keeps the default


def test_a_run_is_resumed_by_itself_once_per_point_it_reached():
    assert auto_resume.moved_on({}, "from_epoch", 0)
    by_hand = {"resumes": [{"from_epoch": 3}]}
    assert auto_resume.moved_on(by_hand, "from_epoch", 3)  # a resume by hand does not count
    once = {"resumes": [{"from_epoch": 3, "auto": True}]}
    assert not auto_resume.moved_on(once, "from_epoch", 3)
    assert auto_resume.moved_on(once, "from_epoch", 4)


def test_a_job_says_its_run_went_on_by_itself_only_while_its_last_resume_was_automatic():
    assert auto_resume.restart_note({}) == {}
    assert auto_resume.restart_note({"resumes": [{"from": 3, "auto": True}]}) == {"resumed": "restart"}
    assert auto_resume.restart_note({"resumes": [{"from": 3, "auto": True}, {"from": 5}]}) == {}


def test_a_grid_reached_the_epochs_of_its_finished_trainings_and_the_checkpoints_of_the_others():
    children = [
        {"status": "done", "epoch": 3, "checkpoint_epoch": 3},
        {"status": "failed", "epoch": 2, "checkpoint_epoch": 1},
        {"status": "skipped"},
    ]
    assert auto_resume.composite_reached({"children": children}) == 4
    assert auto_resume.composite_reached({}) == 0


def test_a_queued_resume_has_no_start_until_it_trains_and_keeps_what_it_trained(tmp_path):
    """#4525: a resume canceled in the queue counts the earlier training once, not the wait."""
    store = RunStore(tmp_path)
    n = store.create(RunConfig(dataset=1, model="resnet18"))["number"]
    store.update(
        n, status="failed", started="2026-01-01T10:00:00+00:00", finished="2026-01-01T10:01:00+00:00"
    )
    auto_resume.queue_resume(store, n, True)
    queued = store.get(n)
    assert queued["started"] is None and queued["trained_before_ms"] == 60000
    cancelled = store.update(n, status="cancelled", finished="2026-01-05T10:00:00+00:00", phase="")
    assert duration_ms(cancelled) == 60000
    auto_resume.queue_resume(store, n, True)
    assert store.get(n)["trained_before_ms"] == 60000  # the next resume does not add it again


def test_a_resumed_training_keeps_when_it_first_began(tmp_path):
    """#4616: the Activity says when the training began, not when its last resume started."""
    store = RunStore(tmp_path)
    n = store.create(RunConfig(dataset=1, model="resnet18"))["number"]
    first, later = "2026-01-01T12:06:00+00:00", "2026-01-01T12:11:00+00:00"
    store.update(n, status="cancelled", started=first, finished="2026-01-01T12:08:00+00:00")
    auto_resume.queue_resume(store, n, True)
    assert store.get(n)["first_started"] == first
    store.update(n, status="cancelled", started=later, finished="2026-01-01T12:12:00+00:00")
    auto_resume.queue_resume(store, n, True)
    assert store.get(n)["first_started"] == first  # a second resume keeps the first start
