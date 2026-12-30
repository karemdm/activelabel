from api_client import make_client

from activelabel.core.storage import write_json
from activelabel.preannotate import run as preannotate
from activelabel.training.models.store import ModelStore


def test_a_model_that_cannot_run_says_why_in_the_list(tmp_path):
    """#1809: the tab explains a model of another type instead of letting it vanish; a YOLO model can run."""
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
    assert (models[1]["why_not"], models[1]["supported"]) == ("", True)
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


def test_one_run_is_read_by_its_number_however_many_runs_came_after_it(tmp_path):
    """#3759: what ``activelabel preannotate`` follows; it does not leave the page of the last 50 runs."""
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection", "classes": ["a"]})
    store = preannotate.PreannotationStore(state.store.dir(1))
    first = store.create(model=1, task=1, scope="unlabeled")
    for _ in range(51):
        store.create(model=1, task=1, scope="unlabeled")
    assert first["number"] not in [
        r["number"] for r in client.get("/api/projects/1/preannotations").json()["runs"]
    ]
    run = client.get(f"/api/projects/1/preannotations/{first['number']}").json()
    assert (run["number"], run["status"], run["done"], run["total"]) == (first["number"], "queued", 0, 0)
    missing = client.get("/api/projects/1/preannotations/999")
    assert (missing.status_code, missing.json()["code"]) == (404, "preannotation_not_found")
