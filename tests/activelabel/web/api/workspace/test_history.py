"""Tests of the activity history endpoint (``activelabel.web.api.workspace.history``)."""

import json
import time
from datetime import UTC, datetime, timedelta

from api_client import make_client
from raisers import Raises

from activelabel.jobs.jobs import Job
from activelabel.web.api.workspace import history as history_api
from activelabel.web.core.api_common import OFFSET_MAX


def _job(state, job_id, project_id, kind, status, finished, error="", error_code="", error_params=None):
    state.jobs._jobs[job_id] = Job(
        id=job_id,
        project_id=project_id,
        kind=kind,
        status=status,
        finished=finished,
        created=finished,
        error=error,
        error_code=error_code,
        error_params=error_params or {},
    )


def _ago(days):
    return (datetime.now(UTC) - timedelta(days=days)).isoformat(timespec="seconds")


def _setup(tmp_path):
    client, state = make_client(tmp_path)
    for name in ("A", "B"):
        client.post("/api/projects", json={"name": name, "task": "classification"})
    _job(state, "j1", 1, "analyze", "done", _ago(0))
    _job(
        state,
        "j2",
        2,
        "sync_apply",
        "failed",
        _ago(3),
        error="boom\ntrace",
        error_code="process_stopped",
        error_params={"code": 1},
    )
    _job(state, "j3", 2, "import_folder", "done", _ago(40))
    _job(state, "j4", 1, "training", "done", _ago(0))
    _job(state, "j5", 1, "analyze", "running", "")
    return client, state


def _ids(response):
    return [e["id"] for e in response.json()["items"]]


def test_lists_finished_events_newest_first_without_running_or_training_jobs(tmp_path):
    client, _ = _setup(tmp_path)
    body = client.get("/api/activity/history").json()
    assert [e["id"] for e in body["items"]] == ["j1", "j2", "j3"] and body["total"] == 3


def test_filters_by_project_type_period_and_status(tmp_path):
    client, _ = _setup(tmp_path)
    assert _ids(client.get("/api/activity/history?project=2")) == ["j2", "j3"]
    assert _ids(client.get("/api/activity/history?type=sync")) == ["j2"]
    assert _ids(client.get("/api/activity/history?period=7d")) == ["j1", "j2"]
    assert _ids(client.get("/api/activity/history?period=today")) == ["j1"]
    failed = client.get("/api/activity/history?status=failed").json()["items"]
    assert [e["id"] for e in failed] == ["j2"] and failed[0]["error"] == "boom"
    assert (failed[0]["error_code"], failed[0]["error_params"]) == ("process_stopped", {"code": 1})  # #2963
    assert client.get("/api/activity/history?type=nope").status_code == 422


def test_status_done_leaves_out_versions_and_stopped_keeps_failed_and_cancelled(tmp_path):
    client, state = _setup(tmp_path)
    _job(state, "j6", 1, "export", "cancelled", _ago(1))
    state.jobs._jobs["j1"].finished = _ago(0)
    assert _ids(client.get("/api/activity/history?status=done")) == ["j1", "j3"]
    assert _ids(client.get("/api/activity/history?status=stopped")) == ["j6", "j2"]
    assert client.get("/api/activity/history?status=nope").status_code == 422


def test_paginates_and_counts_the_total(tmp_path):
    client, _ = _setup(tmp_path)
    page = client.get("/api/activity/history?limit=2&offset=1").json()
    assert [e["id"] for e in page["items"]] == ["j2", "j3"] and page["total"] == 3
    assert client.get("/api/activity/history?limit=2&offset=3").json()["items"] == []


def test_includes_the_trainings_saved_in_a_project(tmp_path):
    client, state = _setup(tmp_path)
    run_dir = state.store.dir(1) / "runs" / "r1"
    run_dir.mkdir(parents=True)
    run = {"number": 1, "status": "done", "created": "2020-01-01T00:00:00+00:00"}
    (run_dir / "run.json").write_text(json.dumps(run), encoding="utf-8")
    events = client.get("/api/activity/history?type=training").json()["items"]
    assert [(e["project_id"], e["result"]) for e in events] == [(1, {"number": 1})]


def test_a_paused_training_says_so_in_its_params(tmp_path):
    """#3435: the Activity shows a paused run as Paused and offers Resume."""
    client, state = _setup(tmp_path)
    for number, paused in ((1, True), (2, False)):
        run_dir = state.store.dir(1) / "runs" / f"r{number}"
        run_dir.mkdir(parents=True)
        run = {"number": number, "status": "cancelled", "created": "2020-01-01T00:00:00Z", "paused": paused}
        (run_dir / "run.json").write_text(json.dumps(run), encoding="utf-8")
    events = client.get("/api/activity/history?type=training").json()["items"]
    assert sorted((e["result"]["number"], e["params"]) for e in events) == [(1, {"paused": True}), (2, {})]


def test_a_training_a_restart_resumed_says_so(tmp_path):
    """#3436: the Activity says "Resumed after a restart" on the line of the run."""
    client, state = _setup(tmp_path)
    run_dir = state.store.dir(1) / "runs" / "r1"
    run_dir.mkdir(parents=True)
    run = {"number": 1, "status": "done", "created": "2020-01-01T00:00:00Z", "resumes": [{"auto": True}]}
    (run_dir / "run.json").write_text(json.dumps(run), encoding="utf-8")
    (event,) = client.get("/api/activity/history?type=training").json()["items"]
    assert event["params"] == {"resumed": "restart"}


def test_a_training_lasts_from_its_start_not_from_its_place_in_the_queue(tmp_path):
    """The list of trainings counts from ``started``: so does the activity (#3264)."""
    client, state = _setup(tmp_path)
    run_dir = state.store.dir(1) / "runs" / "r1"
    run_dir.mkdir(parents=True)
    run = {
        "number": 1,
        "status": "done",
        "created": "2020-01-01T00:00:00+00:00",
        "started": "2020-01-01T00:00:18+00:00",
        "finished": "2020-01-01T00:20:59+00:00",
    }
    (run_dir / "run.json").write_text(json.dumps(run), encoding="utf-8")
    events = client.get("/api/activity/history?type=training").json()["items"]
    assert [e["duration"] for e in events] == [1241]  # 20m 41s, as the list of trainings says


def test_event_of_a_deleted_project_is_marked_deleted(tmp_path):
    client, _ = _setup(tmp_path)
    assert client.request("DELETE", "/api/projects/2", json={"confirm_name": "B"}).status_code == 200
    items = {e["id"]: e for e in client.get("/api/activity/history?project=2").json()["items"]}
    assert set(items) == {"j2", "j3"}
    assert all(e["project_deleted"] and e["project_name"] == "B" for e in items.values())
    live = client.get("/api/activity/history?project=1").json()["items"][0]
    assert live["project_name"] == "A" and not live["project_deleted"]


def test_event_of_a_deleted_project_keeps_the_name_its_job_recorded(tmp_path):
    client, state = _setup(tmp_path)
    state.history.record(state.jobs._jobs["j3"])  # recorded while project 2 exists: the name is kept with it
    assert client.request("DELETE", "/api/projects/2", json={"confirm_name": "B"}).status_code == 200
    items = {e["id"]: e for e in client.get("/api/activity/history?project=2").json()["items"]}
    assert (items["j3"]["project_deleted"], items["j3"]["project_name"]) == (True, "B")
    assert (items["j2"]["project_deleted"], items["j2"]["project_name"]) == (True, "B")  # the Trash's name
    assert items["j2"]["project_trashed"] and items["j3"]["project_trashed"]


def test_a_project_in_the_trash_gives_its_name_first_and_one_deleted_for_good_falls_back_to_the_job(tmp_path):
    client, state = _setup(tmp_path)
    state.history.record(state.jobs._jobs["j3"])  # kept with the name "B"
    assert client.request("DELETE", "/api/projects/2", json={"confirm_name": "B"}).status_code == 200
    copy = client.get("/api/trash").json()["projects"][0]
    event = next(e for e in client.get("/api/activity/history").json()["items"] if e["id"] == "j2")
    assert (event["project_name"], event["project_trashed"], event["project_deleted"]) == ("B", True, True)
    assert client.request("DELETE", f"/api/trash/{copy['id']}", json={"confirm": True}).status_code == 200
    items = {e["id"]: e for e in client.get("/api/activity/history").json()["items"]}
    assert (items["j3"]["project_name"], items["j3"]["project_trashed"]) == ("B", False)
    assert (items["j2"]["project_name"], items["j2"]["project_trashed"]) == ("", False)


def test_4485_the_trash_is_read_only_when_a_job_names_a_project_that_is_gone(tmp_path, monkeypatch):
    client, _ = _setup(tmp_path)
    reads = []
    real = history_api.project_trash.list_trash
    monkeypatch.setattr(
        history_api.project_trash, "list_trash", lambda *a, **k: reads.append(1) or real(*a, **k)
    )
    assert client.get("/api/activity/history").status_code == 200
    assert reads == [], "every project of the jobs is there"
    assert client.request("DELETE", "/api/projects/2", json={"confirm_name": "B"}).status_code == 200
    items = {e["id"]: e for e in client.get("/api/activity/history").json()["items"]}
    assert reads == [1] and items["j2"]["project_trashed"]


def test_an_import_that_made_a_project_belongs_to_it(tmp_path):
    client, state = _setup(tmp_path)
    _job(state, "j6", 0, "import_project", "done", _ago(0))
    state.jobs._jobs["j6"].result = {"project_id": 2}
    item = next(e for e in client.get("/api/activity/history").json()["items"] if e["id"] == "j6")
    assert (item["project_id"], item["project_name"], item["project_deleted"]) == (2, "B", False)
    assert "j6" in _ids(client.get("/api/activity/history?project=2"))
    assert client.request("DELETE", "/api/projects/2", json={"confirm_name": "B"}).status_code == 200
    gone = next(e for e in client.get("/api/activity/history").json()["items"] if e["id"] == "j6")
    assert gone["project_deleted"]


def test_events_carry_their_start_and_duration(tmp_path):
    client, state = _setup(tmp_path)
    state.jobs._jobs["j1"].started = "2020-01-01T00:00:00+00:00"
    state.jobs._jobs["j1"].finished = "2020-01-01T00:01:05+00:00"
    state.jobs._jobs["j2"].started = ""
    items = {e["id"]: e for e in client.get("/api/activity/history").json()["items"]}
    assert items["j1"]["started"] == "2020-01-01T00:00:00+00:00" and items["j1"]["duration"] == 65
    assert items["j2"]["started"] == "" and items["j2"]["duration"] is None


def test_every_queue_kind_is_in_the_history_with_its_type(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "A", "task": "classification"})
    expected = {
        "similarity": "map",
        "clustering": "map",
        "uniqueness": "map",
        "mistakenness": "curation",
        "analyze": "curation",
        "evaluation": "model",
        "gradcam": "model",
        "own_check": "model",
        "batch_prediction": "model",
        "export": "export",
        "dataset_export": "export",
        "project_export": "export",
        "preannotate": "preannotate",
        "box_masks": "preannotate",
    }
    for n, kind in enumerate(expected):
        _job(state, f"k{n}", 1, kind, "done", _ago(0))
    items = client.get("/api/activity/history").json()["items"]
    assert {e["kind"]: e["type"] for e in items} == expected
    assert [e["id"] for e in client.get("/api/activity/history?type=model").json()["items"]].__len__() == 4


def test_a_map_of_the_runner_and_jobs_from_before_a_restart_stay_in_the_history(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "A", "task": "classification"})
    job_id = state.runner.enqueue_tool(1, "similarity", lambda progress: {"images": 3}, {}, device="cpu")
    while state.history.get(job_id) is None:
        time.sleep(0.01)
    assert _ids(client.get("/api/activity/history?status=done")) == [job_id]
    restarted, _ = make_client(tmp_path)
    items = restarted.get("/api/activity/history").json()["items"]
    assert [(e["id"], e["type"], e["result"]) for e in items] == [(job_id, "map", {"images": 3})]
    assert items[0]["params"] == {}  # what the job started with, for the details (#1693)


def test_a_run_that_changes_is_read_again_and_the_failures_count_reads_no_version(tmp_path, monkeypatch):
    """#2583: the runs are kept until a run.json changes; a filter that cannot keep a version reads none."""
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "A", "task": "classification"})
    run = state.store.dir(1) / "runs" / "r1" / "run.json"
    run.parent.mkdir(parents=True)
    run.write_text(
        json.dumps({"number": 1, "status": "done", "created": _ago(0), "finished": _ago(0)}), "utf-8"
    )
    url = "/api/activity/history?status=failed&period=today&limit=1"
    assert client.get(url).json()["total"] == 0
    time.sleep(0.01)
    run.write_text(
        json.dumps({"number": 1, "status": "failed", "created": _ago(0), "finished": _ago(0)}), "utf-8"
    )

    no_versions = Raises(AssertionError("the versions are read"))
    monkeypatch.setattr("activelabel.datasets.store.DatasetStore.versions", no_versions)
    assert _ids(client.get(url)) == ["run-1-1"]
    assert client.get("/api/activity/history?type=import").json()["total"] == 0


def test_a_resumed_training_counts_what_it_trained_before_it_stopped(tmp_path):
    """#3643, #3436: a pause or a restart does not shorten the run in the Activity."""
    client, state = _setup(tmp_path)
    run_dir = state.store.dir(1) / "runs" / "r1"
    run_dir.mkdir(parents=True)
    run = {
        "number": 1,
        "status": "done",
        "created": "2020-01-01T00:00:00+00:00",
        "started": "2020-01-01T01:00:00+00:00",
        "finished": "2020-01-01T01:01:00+00:00",
        "trained_before_ms": 240000,
    }
    (run_dir / "run.json").write_text(json.dumps(run), encoding="utf-8")
    (event,) = client.get("/api/activity/history?type=training").json()["items"]
    assert event["duration"] == 300


def test_an_offset_above_the_bound_is_refused_with_422_and_the_bound_itself_is_not(tmp_path):
    client, _ = make_client(tmp_path)
    url = "/api/activity/history"
    assert client.get(url, params={"offset": OFFSET_MAX + 1}).status_code == 422
    assert client.get(url, params={"offset": 99999999999}).status_code == 422
    assert client.get(url, params={"offset": OFFSET_MAX}).status_code != 422


def test_clear_takes_the_finished_processes_out_and_keeps_running_paused_and_trainings(tmp_path):
    client, state = _setup(tmp_path)
    _job(state, "j6", 2, "preannotate", "cancelled", _ago(1))
    state.jobs._jobs["j6"].params = {"paused": True}
    state.history.record(state.jobs._jobs["j3"])
    assert client.delete("/api/activity/history?project=1").json() == {"removed": 1}
    assert _ids(client.get("/api/activity/history")) == ["j6", "j2", "j3"]
    assert client.delete("/api/activity/history").json() == {"removed": 2}
    assert _ids(client.get("/api/activity/history")) == ["j6"]
    assert {"j4", "j5"} <= set(state.jobs._jobs)  # the training job and the running one stay
    restarted, _ = make_client(tmp_path)
    assert "j3" not in _ids(restarted.get("/api/activity/history"))


def test_hide_internal_leaves_out_the_jobs_the_app_started_unless_they_failed(tmp_path):
    client, state = _setup(tmp_path)
    _job(state, "s1", 1, "sam_prepare", "done", _ago(0))
    _job(state, "s2", 1, "sam_prepare", "failed", _ago(0))
    every = _ids(client.get("/api/activity/history"))
    assert {"s1", "s2"} <= set(every)
    shown = _ids(client.get("/api/activity/history", params={"hide_internal": True}))
    assert "s1" not in shown and "s2" in shown  # a failure stays in sight
    assert set(every) - set(shown) == {"s1"}


def _write_run(state, number, **fields):
    run_dir = state.store.dir(1) / "runs" / f"r{number}"
    run_dir.mkdir(parents=True)
    run = {"number": number, "created": "2020-01-01T00:00:00Z", **fields}
    (run_dir / "run.json").write_text(json.dumps(run), encoding="utf-8")


def test_4613_a_training_says_its_best_value_and_epochs_and_a_paused_one_what_it_kept(tmp_path):
    """#4613: a finished training line says its best value and epochs; a paused one the epochs it kept."""
    client, state = _setup(tmp_path)
    best = {"epoch": 7, "value": 0.81}
    _write_run(state, 1, status="done", epoch=9, epochs=9, best=best, selection="accuracy")
    _write_run(state, 2, status="cancelled", paused=True, checkpoint_epoch=6, epochs=40, epoch=7)
    _write_run(state, 3, status="failed", epoch=2, epochs=9, best=best, selection="accuracy")
    events = client.get("/api/activity/history?type=training").json()["items"]
    results = {e["result"]["number"]: e["result"] for e in events}
    assert results[1] == {"number": 1, "epochs": 9, "best": 0.81, "metric": "accuracy"}
    assert results[2] == {"number": 2, "kept": 6, "epochs": 40}
    assert results[3] == {"number": 3}  # a failure says its error, not a best value
    stopped = client.get("/api/activity/history?status=stopped&type=training").json()["items"]
    assert {e["result"]["number"] for e in stopped} == {
        2,
        3,
    }  # the paused one is under "Failed, paused or canceled"


class _Config:
    """A run configuration that names a metric and a model, as a saved run does."""

    metric = "macro_f1"
    model = "resnet18"


def test_4613_a_training_without_a_named_metric_takes_the_one_of_its_configuration(tmp_path, monkeypatch):
    client, state = _setup(tmp_path)
    _write_run(state, 1, status="done", epoch=2, best={"epoch": 2, "value": 0.5})
    monkeypatch.setattr("activelabel.training.runs.store.RunStore.config", lambda self, n: _Config())
    (event,) = client.get("/api/activity/history?type=training").json()["items"]
    assert event["result"]["metric"] == "macro_f1"
    monkeypatch.setattr("activelabel.training.runs.store.RunStore.config", Raises(OSError("gone")))
    history_api.forget_runs(state.store.dir(1))
    (event,) = client.get("/api/activity/history?type=training").json()["items"]
    assert "best" not in event["result"] and event["result"]["epochs"] == 2  # no metric: no best value


def test_4613_a_version_says_the_images_of_each_part(tmp_path, monkeypatch):
    client, _ = _setup(tmp_path)
    stats = {"train": {"images": 56}, "val": {"images": 16}, "test": {"images": 8}}
    version = {"version": 1, "created": "2020-01-01T00:00:00Z", "stats": stats}
    monkeypatch.setattr("activelabel.datasets.store.DatasetStore.versions", lambda self, **kw: [version])
    events = client.get("/api/activity/history?type=version&project=1").json()["items"]
    assert events[0]["result"] == {"version": 1, "parts": {"train": 56, "val": 16, "test": 8}}
