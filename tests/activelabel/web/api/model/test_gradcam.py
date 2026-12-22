import pytest
from api_client import cancel_by_job
from training_fakes import FAKE_GRADCAM, saved_model_project, wait_for

from activelabel.training.inference import gradcam
from activelabel.training.models.store import ModelStore

URL = "/api/projects/1/gradcam"


@pytest.fixture
def project(tmp_path):
    """A classification project with a saved resnet18 m1 and a fake Grad-CAM worker."""
    client, state, runner = saved_model_project(tmp_path, images=8)
    (tmp_path / "gradcam.py").write_text(FAKE_GRADCAM)
    yield client, state, runner
    runner.shutdown()


def test_maps_are_asked_for_shown_and_their_pictures_served(project):
    client, state, runner = project
    assert client.get(URL).json() == {}
    started = client.post(URL, json={"model": 1, "part": "val", "count": 2})
    assert started.status_code == 200, started.text
    wait_for(lambda: client.get(URL).json().get("status") in ("done", "failed"))
    data = client.get(URL).json()
    assert data["status"] == "done" and data["images"]
    name = data["images"][0]["files"]["predicted"]
    response = client.get(f"{URL}/pictures/{name}")
    assert response.status_code == 200 and response.headers["content-type"] == "image/jpeg"
    assert client.get(f"{URL}/pictures/nothing_predicted.jpg").status_code == 404


def test_refusals_have_their_codes(project, monkeypatch):
    client, state, runner = project
    assert client.post(URL, json={"model": 7}).status_code == 404
    over = client.post(URL, json={"model": 1, "count": 30})
    assert over.status_code == 400 and over.json()["code"] == "gradcam_count_invalid"
    assert over.json()["params"] == {"max": 24}
    pick = client.post(URL, json={"model": 1, "pick": "random"})
    assert pick.status_code == 400 and pick.json()["code"] == "gradcam_pick_invalid"
    blank = client.post(URL, json={"model": 1, "pick": "names", "names": [" "]})
    assert blank.status_code == 400 and blank.json()["code"] == "gradcam_no_names"
    unknown = client.post(URL, json={"model": 1, "pick": "names", "names": ["nothing.png"]})
    assert unknown.status_code == 400 and unknown.json()["code"] == "gradcam_names_not_found"
    wrong = client.post(URL, json={"model": 1, "part": "train"})
    assert wrong.status_code == 400 and wrong.json()["code"] == "gradcam_part_invalid"
    monkeypatch.setattr(gradcam, "target_layer", lambda spec: None)
    unsupported = client.post(URL, json={"model": 1})
    assert unsupported.status_code == 400 and unsupported.json()["code"] == "gradcam_unsupported"


def test_maps_being_drawn_answer_409_until_cancelled(project):
    client, state, runner = project
    (ModelStore(state.store.dir(1)).path(1) / "slow").write_text("")
    assert client.post(URL, json={"model": 1}).status_code == 200
    wait_for(lambda: client.get(URL).json().get("done") == 1)
    busy = client.post(URL, json={"model": 1})
    assert busy.status_code == 409 and busy.json()["code"] == "gradcam_running"
    cancel_by_job(client, URL)
    wait_for(lambda: client.get(URL).json().get("status") == "cancelled")


def test_the_models_list_says_which_models_have_maps(project, monkeypatch):
    client, state, runner = project
    assert client.get("/api/projects/1/models").json()["models"][0]["can_explain"] is True
    monkeypatch.setattr(gradcam, "target_layer", lambda spec: None)  # a YOLO26 classifier has none (#1763)
    assert client.get("/api/projects/1/models").json()["models"][0]["can_explain"] is False


def test_deleting_the_model_of_the_maps_deletes_them(project):
    client, state, runner = project
    project_dir = state.store.dir(1)
    assert client.post(URL, json={"model": 1, "count": 2}).status_code == 200
    wait_for(lambda: client.get(URL).json().get("status") == "done")
    assert list(gradcam.pictures(project_dir).iterdir())
    deleted = client.request("DELETE", "/api/projects/1/models/1", json={"confirm": True})
    assert deleted.status_code == 200, deleted.text
    assert not gradcam.pictures(project_dir).exists() and not (project_dir / gradcam.STATE_FILE).exists()
    assert client.get(URL).json() == {}
