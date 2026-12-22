from api_client import make_client

from activelabel.core.storage import write_json
from activelabel.preannotate import run as preannotate
from activelabel.training.models.store import ModelStore


def test_a_yolo_model_cannot_pre_annotate_and_the_message_has_a_code(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection", "classes": ["a"]})
    folder = ModelStore(state.store.dir(1)).path(1)
    folder.mkdir(parents=True)
    write_json(folder / "model.json", {"number": 1, "model": "yolov8n", "task_kind": "detection"})
    response = client.post("/api/projects/1/preannotations", json={"model": 1, "task": 1, "threshold": 0.5})
    body = response.json()
    assert response.status_code == 400 and body["code"] == "preannotation_kind_unsupported"
    assert body["params"] == {"kind": "detection"}
    assert "later" not in body["detail"] and "YOLO" in body["detail"]


def test_a_model_that_cannot_run_says_why_in_the_list(tmp_path):
    """#1809: the tab explains a YOLO model or one of another type instead of letting it vanish."""
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection", "classes": ["a"]})
    store = ModelStore(state.store.dir(1))
    for number, card in (
        (1, {"model": "yolov8n", "task_kind": "detection"}),
        (2, {"model": "resnet18", "task_kind": "classification"}),
    ):
        folder = store.path(number)
        folder.mkdir(parents=True)
        write_json(folder / "model.json", {"number": number, **card})
    models = {m["number"]: m for m in client.get("/api/projects/1/preannotations").json()["models"]}
    assert (models[1]["why_not"], models[1]["supported"]) == ("family", False)
    assert (models[2]["why_not"], models[2]["supported"]) == ("mismatch", False)


def test_the_log_of_a_run_is_read_from_its_end(tmp_path):
    """#1809: the history opens a run log; an unknown run is a 404 and a run without a log has no lines."""
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection", "classes": ["a"]})
    folder = state.store.dir(1)
    assert client.get("/api/projects/1/preannotations/1/log").status_code == 404
    run = preannotate.PreannotationStore(folder).create(model=1, task=1, scope="unlabeled")
    assert client.get(f"/api/projects/1/preannotations/{run['number']}/log").json() == {"lines": []}
    log = preannotate.log_path(folder, run["number"])
    log.parent.mkdir(parents=True, exist_ok=True)
    log.write_text("one\ntwo\nthree\n", encoding="utf-8")
    response = client.get(f"/api/projects/1/preannotations/{run['number']}/log?lines=2")
    assert response.json() == {"lines": ["two", "three"]}
