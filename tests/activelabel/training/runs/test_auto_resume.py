"""Tests of ``activelabel.training.runs.auto_resume`` (#3436)."""

import json

from activelabel.training.runs import auto_resume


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
