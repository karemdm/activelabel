"""Tests of a project's progress as the project list gives it (``activelabel.web.core.project_progress``)."""

from activelabel.core.storage import write_json
from activelabel.web.core.project_progress import project_progress


def project_with_history(folder):
    """A project folder: 2 versions, 4 runs (done, failed, running, queued) and 2 models, the 2nd current."""
    for n in (1, 2):
        write_json(folder / "datasets" / f"v{n}.json", {"version": n})
    for n, status in enumerate(("done", "failed", "running", "queued"), start=1):
        write_json(
            folder / "runs" / f"r{n}" / "run.json", {"number": n, "status": status, "created": "2026-01-01"}
        )
    for n in (1, 2):
        write_json(folder / "models" / f"m{n}" / "model.json", {"number": n, "metric": "map50"})
        write_json(folder / "models" / f"m{n}" / "results.json", {"val": {"map50": 0.5 + n / 10}})
    write_json(folder / "models" / "current.json", {"model": 2})


def test_the_progress_counts_versions_finished_and_active_runs_and_names_the_current_model(tmp_path):
    project_with_history(tmp_path)
    assert project_progress(tmp_path) == {
        "versions": 2,
        "runs_done": 1,  # a failed run is not a training done (#2219)
        "runs_active": 2,
        "models": 2,
        "model": {"number": 2, "metric": "map50", "value": 0.7},
    }


def test_a_new_project_has_nothing_and_a_damaged_part_is_left_out(tmp_path):
    assert project_progress(tmp_path) == {
        "versions": 0,
        "runs_done": 0,
        "runs_active": 0,
        "models": 0,
        "model": None,
    }
    (tmp_path / "models" / "m1").mkdir(parents=True)
    (tmp_path / "models" / "m1" / "model.json").write_text("{not json", encoding="utf-8")
    damaged = project_progress(tmp_path)
    assert damaged["models"] is None and damaged["model"] is None and damaged["versions"] == 0


def test_a_regression_model_of_two_targets_is_named_by_its_normalised_error(tmp_path):
    card = {"number": 1, "metric": "rmse", "task_kind": "regression", "classes": ["brightness", "redness"]}
    write_json(tmp_path / "models" / "m1" / "model.json", card)
    results = {"val": {"rmse": 10.8377, "rmse_norm": 1.1143}}
    write_json(tmp_path / "models" / "m1" / "results.json", results)
    write_json(tmp_path / "models" / "current.json", {"model": 1})
    assert project_progress(tmp_path)["model"] == {"number": 1, "metric": "rmse_norm", "value": 1.1143}


def test_without_a_current_model_the_newest_is_named_as_the_one_pre_annotation_uses(tmp_path):
    """The list showed a dash for a project with a model but none marked as current (#3699)."""
    for n in (1, 2):
        write_json(tmp_path / "models" / f"m{n}" / "model.json", {"number": n, "metric": "map50"})
        write_json(tmp_path / "models" / f"m{n}" / "results.json", {"val": {"map50": n / 10}})
    progress = project_progress(tmp_path)
    assert progress["models"] == 2
    assert progress["model"] == {"number": 2, "metric": "map50", "value": 0.2, "latest": True}
