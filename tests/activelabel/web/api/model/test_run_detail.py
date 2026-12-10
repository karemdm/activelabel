import random

from training_api_cases import BODY, RUNS, fake_gpus, training_project

from activelabel.training.runs.store import RunStore
from activelabel.web.api.model.run_detail import _tail


def test_running_run_is_not_deleted(tmp_path):
    client, state = training_project(tmp_path)
    client.post(RUNS, json={"dataset": 1, "model": "fasterrcnn_resnet50_fpn"})
    RunStore(state.store.dir(1)).update(1, status="running")
    assert client.request("DELETE", f"{RUNS}/1", json={"confirm": True}).status_code == 409


def test_cancel_queued_run_and_unknown(tmp_path):
    client, _ = training_project(tmp_path)
    client.post(RUNS, json={"dataset": 1, "model": "fasterrcnn_resnet50_fpn"})
    assert client.post(f"{RUNS}/1/cancel").json()["status"] == "cancelled"
    assert client.post(f"{RUNS}/7/cancel").status_code == 404


def test_log_tail_reads_only_the_end(tmp_path):
    rng = random.Random(7)
    for case in range(60):
        lines = ["x" * rng.randint(0, 40) + f" {k} ção" for k in range(rng.randint(0, 120))]
        path = tmp_path / f"log{case}.txt"
        path.write_text("\n".join(lines) + ("\n" if rng.random() < 0.5 else ""), encoding="utf-8")
        for count in (1, 3, 50, 2000):
            assert _tail(path, count, chunk=rng.randint(1, 64)) == lines[-count:], (case, count)
    assert _tail(tmp_path / "missing.txt", 5) == []


def test_reproducing_keeps_the_device_choice(tmp_path, monkeypatch):
    fake_gpus(monkeypatch, count=1)
    client, state = training_project(tmp_path)
    assert client.post(RUNS, json={**BODY, "device": "cuda:0"}).status_code == 200
    assert client.post(RUNS, json=BODY).status_code == 200
    assert client.post(f"{RUNS}/1/reproduce").json()["number"] == 3
    assert client.post(f"{RUNS}/2/reproduce").json()["number"] == 4
    store = RunStore(state.store.dir(1))
    assert [store.get(n)["device_choice"] for n in (3, 4)] == ["cuda:0", "auto"]


def test_reproducing_a_run_without_a_stored_device_uses_auto(tmp_path, monkeypatch):
    fake_gpus(monkeypatch)
    client, state = training_project(tmp_path)
    client.post(RUNS, json=BODY)
    store = RunStore(state.store.dir(1))
    store.update(1, device_choice=None)
    assert client.post(f"{RUNS}/1/reproduce").status_code == 200
    assert store.get(2)["device_choice"] == "auto"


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
    assert client.post(f"{RUNS}/1/reproduce").json()["name"] == ""  # a new run starts unnamed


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
