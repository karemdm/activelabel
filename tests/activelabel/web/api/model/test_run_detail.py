import json
import random
from pathlib import Path

from training_api_cases import RUNS, training_project

from activelabel.training.models.store import WEIGHTS
from activelabel.training.runs.store import RunStore
from activelabel.web.api.model.run_detail import tail_lines


def _rename_in_use(path, target):
    raise PermissionError(f"in use: {path}")


def test_running_run_is_not_deleted(tmp_path):
    client, state = training_project(tmp_path)
    client.post(RUNS, json={"dataset": 1, "model": "fasterrcnn_resnet50_fpn"})
    RunStore(state.store.dir(1)).update(1, status="running")
    assert client.request("DELETE", f"{RUNS}/1", json={"confirm": True}).status_code == 409


def test_deleting_a_run_with_a_file_in_use_is_refused_and_keeps_the_run(tmp_path, monkeypatch):
    client, state = training_project(tmp_path)
    client.post(RUNS, json={"dataset": 1, "model": "fasterrcnn_resnet50_fpn"})
    RunStore(state.store.dir(1)).update(1, status="done")
    monkeypatch.setattr("activelabel.core.storage.time.sleep", lambda seconds: None)
    monkeypatch.setattr(Path, "rename", _rename_in_use)
    answer = client.request("DELETE", f"{RUNS}/1", json={"confirm": True})
    monkeypatch.undo()
    assert (answer.status_code, answer.json()["code"]) == (409, "run_file_in_use")
    assert client.get(f"{RUNS}/1").json()["status"] == "done"
    assert client.request("DELETE", f"{RUNS}/1", json={"confirm": True}).json() == {"deleted": True}
    assert not (state.store.dir(1) / "runs" / "r1").exists()


def test_cancel_queued_run_and_unknown(tmp_path):
    client, _ = training_project(tmp_path)
    client.post(RUNS, json={"dataset": 1, "model": "fasterrcnn_resnet50_fpn"})
    assert client.post(f"{RUNS}/1/cancel").json()["status"] == "cancelled"
    assert client.post(f"{RUNS}/7/cancel").status_code == 404


def test_cancelling_a_run_that_is_not_active_is_refused(tmp_path):
    client, state = training_project(tmp_path)
    client.post(RUNS, json={"dataset": 1, "model": "fasterrcnn_resnet50_fpn"})
    for status in ("done", "failed", "cancelled"):
        RunStore(state.store.dir(1)).update(1, status=status)
        answer = client.post(f"{RUNS}/1/cancel")
        assert (answer.status_code, answer.json()["code"]) == (409, "run_not_active")
        assert client.get(f"{RUNS}/1").json()["status"] == status


def test_log_tail_reads_only_the_end(tmp_path):
    rng = random.Random(7)
    for case in range(60):
        lines = ["x" * rng.randint(0, 40) + f" {k} ção" for k in range(rng.randint(0, 120))]
        path = tmp_path / f"log{case}.txt"
        path.write_text("\n".join(lines) + ("\n" if rng.random() < 0.5 else ""), encoding="utf-8")
        for count in (1, 3, 50, 2000):
            assert tail_lines(path, count, chunk=rng.randint(1, 64)) == lines[-count:], (case, count)
    assert tail_lines(tmp_path / "missing.txt", 5) == []


# -- the model as a grid dimension and the plan of a run (#730) --------------------------------------------


def test_describe_run_name_note_tags(tmp_path):
    client, _ = training_project(tmp_path)
    client.post(RUNS, json={"dataset": 1, "model": "fasterrcnn_resnet50_fpn"})
    fresh = client.get(f"{RUNS}/1").json()
    assert fresh["name"] == "" and fresh["note"] == "" and fresh["tags"] == []
    done = client.patch(f"{RUNS}/1", json={"name": " Strong aug ", "tags": ["x", "X", "y"]})
    assert done.status_code == 200, done.text
    assert done.json()["name"] == "Strong aug" and done.json()["tags"] == ["x", "y"]
    assert done.json()["model"] == "fasterrcnn_resnet50_fpn"
    assert client.patch(f"{RUNS}/1", json={"note": "good"}).json()["name"] == "Strong aug"
    listed = client.get(RUNS).json()["runs"][0]
    assert (listed["name"], listed["note"], listed["tags"]) == ("Strong aug", "good", ["x", "y"])
    assert client.get(f"{RUNS}/1").json()["note"] == "good"


def test_describe_run_refusals_have_codes(tmp_path):
    client, _ = training_project(tmp_path)
    client.post(RUNS, json={"dataset": 1, "model": "fasterrcnn_resnet50_fpn"})
    long_name = client.patch(f"{RUNS}/1", json={"name": "x" * 81})
    assert long_name.status_code == 400
    assert long_name.json()["code"] == "run_name_too_long" and long_name.json()["params"] == {"max": 80}
    assert client.patch(f"{RUNS}/1", json={"tags": "a"}).json()["code"] == "run_tags_invalid"
    assert client.patch(f"{RUNS}/1", json={}).json()["code"] == "run_labels_missing"
    assert client.patch(f"{RUNS}/9", json={"name": "a"}).json()["code"] == "run_not_found"
    assert client.get(f"{RUNS}/1").json()["name"] == ""


def test_the_detail_tells_when_the_run_was_saved_as_a_model(tmp_path):
    client, state = training_project(tmp_path)
    client.post(RUNS, json={"dataset": 1, "model": "fasterrcnn_resnet50_fpn"})
    store = RunStore(state.store.dir(1))
    store.update(1, status="done")
    (store.path(1) / WEIGHTS).write_bytes(b"weights")
    before = client.get(f"{RUNS}/1").json()
    assert (before["model_number"], before["has_weights"]) == (None, True)
    assert client.post("/api/projects/1/models", json={"run": 1, "note": ""}).status_code == 200
    after = client.get(f"{RUNS}/1").json()
    assert (after["model_number"], after["has_weights"]) == (1, False)


def test_the_log_is_read_by_its_end_and_downloaded_whole(tmp_path):
    client, state = training_project(tmp_path)
    client.post(RUNS, json={"dataset": 1, "model": "fasterrcnn_resnet50_fpn"})
    store = RunStore(state.store.dir(1))
    assert client.get(f"{RUNS}/1/log").json() == {"lines": []}
    empty = client.get(f"{RUNS}/1/log.txt")
    assert (empty.status_code, empty.content) == (200, b"")
    assert "run-1-log.txt" in empty.headers["content-disposition"]
    (store.path(1) / "log.txt").write_bytes(b"one\ntwo\nthree\n")
    assert client.get(f"{RUNS}/1/log?lines=2").json() == {"lines": ["two", "three"]}
    assert client.get(f"{RUNS}/1/log.txt").content == b"one\ntwo\nthree\n"
    assert client.get(f"{RUNS}/9/log.txt").status_code == 404


UNKNOWN = [
    ("GET", f"{RUNS}/9", "run_not_found", "This run does not exist."),
    ("GET", f"{RUNS}/9/log", "run_not_found", "This run does not exist."),
    ("GET", f"{RUNS}/9/children/c1", "child_not_found", "This training does not exist."),
    ("DELETE", f"{RUNS}/9", "run_not_found", "This run does not exist."),
    ("POST", f"{RUNS}/9/resume", "run_not_found", "This run does not exist."),
    ("GET", "/api/projects/1/models/9", "model_not_found", "This model does not exist."),
    ("GET", "/api/projects/1/models/9/download/pytorch", "model_not_found", "This model does not exist."),
]


def test_an_unknown_run_model_or_file_keeps_its_status_code_and_text(tmp_path):
    client, _ = training_project(tmp_path)
    for method, url, code, text in UNKNOWN:
        answer = client.request(method, url, json={"confirm": True} if method == "DELETE" else None)
        body = answer.json()
        assert (answer.status_code, body["code"]) == (404, code), url
        assert body["detail"].startswith(text), url


def test_an_unknown_training_of_a_known_run_is_a_child_not_found(tmp_path):
    client, _ = training_project(tmp_path)
    client.post(RUNS, json={"dataset": 1, "model": "fasterrcnn_resnet50_fpn"})
    answer = client.get(f"{RUNS}/1/children/c9")
    assert (answer.status_code, answer.json()["code"]) == (404, "child_not_found")


def test_deleting_a_running_run_answers_run_running(tmp_path):
    client, state = training_project(tmp_path)
    client.post(RUNS, json={"dataset": 1, "model": "fasterrcnn_resnet50_fpn"})
    RunStore(state.store.dir(1)).update(1, status="running")
    answer = client.request("DELETE", f"{RUNS}/1", json={"confirm": True})
    assert (answer.status_code, answer.json()["code"]) == (409, "run_running")


def test_delete_stopped_runs_deletes_the_canceled_and_failed_ones_and_keeps_the_others(tmp_path):
    client, state = training_project(tmp_path)
    store = RunStore(state.store.dir(1))
    for _ in range(5):
        client.post(RUNS, json={"dataset": 1, "model": "fasterrcnn_resnet50_fpn"})
    for number, fields in {
        1: {"status": "cancelled"},
        2: {"status": "done"},
        3: {"status": "failed"},
        4: {"status": "cancelled", "paused": True},
        5: {"status": "cancelled"},
    }.items():
        store.update(number, **fields)
    assert client.get(RUNS).json()["stopped"] == 3
    refused = client.request("DELETE", f"{RUNS}/stopped", json={})
    assert (refused.status_code, refused.json()["code"]) == (400, "confirm_required")
    answer = client.request("DELETE", f"{RUNS}/stopped", json={"confirm": True})
    assert answer.json() == {"deleted": [5, 3, 1], "left": []}
    assert sorted(store.numbers()) == [2, 4]
    assert client.get(RUNS).json()["stopped"] == 0


def test_delete_stopped_runs_leaves_a_run_with_a_file_in_use(tmp_path, monkeypatch):
    client, state = training_project(tmp_path)
    client.post(RUNS, json={"dataset": 1, "model": "fasterrcnn_resnet50_fpn"})
    RunStore(state.store.dir(1)).update(1, status="failed")
    monkeypatch.setattr("activelabel.core.storage.time.sleep", lambda seconds: None)
    monkeypatch.setattr(Path, "rename", _rename_in_use)
    answer = client.request("DELETE", f"{RUNS}/stopped", json={"confirm": True})
    monkeypatch.undo()
    assert answer.json() == {"deleted": [], "left": [1]}
    assert client.get(f"{RUNS}/1").json()["status"] == "failed"


def test_the_detail_gives_the_validation_macro_f1_its_interval(tmp_path):
    """#4235: a classification's macro F1 of validation comes with the interval drawn from its matrix."""
    client, state = training_project(tmp_path)
    client.post(RUNS, json={"dataset": 1, "model": "fasterrcnn_resnet50_fpn"})
    store = RunStore(state.store.dir(1))
    store.update(1, status="done")
    val = {"accuracy": 0.75, "macro_f1": 0.756, "confusion_matrix": [[4, 2, 0], [1, 5, 0], [1, 0, 3]]}
    (store.path(1) / "results.json").write_text(
        json.dumps({"metric": "macro_f1", "val": val}), encoding="utf-8"
    )
    cis = client.get(f"{RUNS}/1").json()["results"]["val"]["cis"]
    assert set(cis) == {"macro_f1"}
    assert cis["macro_f1"]["part"] == "val" and cis["macro_f1"]["images"] == 16
    assert cis["macro_f1"]["low"] <= 0.756 <= cis["macro_f1"]["high"]
