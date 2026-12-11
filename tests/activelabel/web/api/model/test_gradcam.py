import pytest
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
    assert client.post(URL, json={"model": 1, "count": 99}).status_code == 422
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
    assert client.post(URL + "/cancel").status_code == 200
    wait_for(lambda: client.get(URL).json().get("status") == "cancelled")
