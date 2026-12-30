import pytest
from api_client import cancel_by_job
from sample_images import make_image
from training_fakes import saved_model_project, wait_for

from activelabel.training.environment import devices
from activelabel.training.environment.processes import RunnerError
from activelabel.training.inference import batch_predict
from activelabel.web.api.model import batch_predict as batch_api

URL = "/api/projects/1/batch-predict"


@pytest.fixture
def project(tmp_path, monkeypatch):
    """A classification project with a saved model m1 (fake workers); any device is accepted here."""
    client, state, runner = saved_model_project(tmp_path, images=4)
    monkeypatch.setattr(devices, "check_here", lambda device, workspace: device)
    yield client, state, runner
    runner.shutdown()


def send(client, tmp_path, count=2):
    paths = [make_image(tmp_path / "batch" / f"{k}.png", seed=k, fmt="PNG") for k in range(count)]
    files = [("files", (p.name, p.read_bytes())) for p in paths] + [("files", ("notes.txt", b"text"))]
    return client.post(URL + "/files", files=files)


def finished(client):
    return lambda: client.get(URL).json().get("status") in ("done", "failed", "cancelled")


def test_a_batch_is_uploaded_predicted_and_downloaded(project, tmp_path):
    client, state, runner = project
    assert client.get(URL).json()["waiting"] == 0
    answer = send(client, tmp_path)
    assert answer.status_code == 200 and answer.json() == {"files": 2, "rejected": ["notes.txt"]}
    assert client.get(URL).json()["waiting"] == 2
    started = client.post(URL, json={"model": 1})
    assert started.status_code == 200, started.text
    wait_for(finished(client))
    data = client.get(URL).json()
    assert (data["status"], data["rows"], data["result"]) == ("done", 2, True)
    pt = client.get(URL + "/csv", params={"lang": "pt"})
    assert pt.status_code == 200 and "attachment" in pt.headers["content-disposition"]
    assert pt.content.decode("utf-8-sig").splitlines()[0].startswith("Arquivo;Classe;Confiança")
    en = client.get(URL + "/csv", headers={"accept-language": "en"})
    assert en.content.decode("utf-8-sig").splitlines()[1].startswith("0.png,a,0.8808")
    assert client.delete(URL).json()["result"] is False
    assert client.get(URL + "/csv").status_code == 404


def test_starting_is_refused_with_a_reason(project, tmp_path):
    client, state, runner = project
    empty = client.post(URL, json={"model": 1})
    assert empty.status_code == 400 and empty.json()["code"] == "batch_prediction_no_images"
    send(client, tmp_path)
    assert client.post(URL, json={"model": 9}).status_code == 404
    assert client.post(URL, json={"model": 1, "confidence": 2}).status_code == 422


def test_a_wrong_device_is_refused(project, tmp_path, monkeypatch):
    client, state, runner = project
    monkeypatch.setattr(devices, "check_here", _refuse)
    send(client, tmp_path)
    response = client.post(URL, json={"model": 1, "device": "cuda:7"})
    assert response.status_code == 400


def _refuse(device, workspace):
    raise devices.DeviceError("device_unavailable", "No such device.")


def test_a_model_that_cannot_predict_is_refused(project, tmp_path, monkeypatch):
    client, state, runner = project
    send(client, tmp_path)
    monkeypatch.setattr(runner, "predictor", _unusable)
    response = client.post(URL, json={"model": 1})
    assert response.status_code == 400 and response.json()["code"] == "run_failed"


def _unusable(project_id, model):
    raise RunnerError("The classes differ.")


def test_a_running_batch_is_left_alone_until_cancelled(project, tmp_path):
    client, state, runner = project
    send(client, tmp_path)
    assert client.post(URL, json={"model": 1, "device": "slow"}).status_code == 200
    wait_for(lambda: client.get(URL).json().get("done") == 1)
    assert client.post(URL + "/files", files=[("files", ("a.png", b"x"))]).status_code == 409
    assert client.delete(URL).status_code == 409
    again = client.post(URL, json={"model": 1})
    assert again.status_code == 409 and again.json()["code"] == "batch_prediction_running"
    cancel_by_job(client, URL)
    wait_for(finished(client))
    assert client.get(URL).json()["status"] == "cancelled"


def test_a_cancelled_batch_goes_on_and_a_restart_queues_a_cut_one_again(project, tmp_path):
    """#3437: POST .../resume goes on with a stopped batch; the restorer of a restart does the same."""
    client, state, runner = project
    assert client.post(URL + "/resume").json()["code"] == "batch_prediction_not_resumable"
    send(client, tmp_path)
    client.post(URL, json={"model": 1, "device": "slow"})
    wait_for(lambda: client.get(URL).json().get("done") == 1)
    cancel_by_job(client, URL)
    wait_for(finished(client))
    assert client.get(URL).json()["left"] == 1  # the cancel kept the row of the first image
    batch_predict.store(state.store.dir(1)).update(device="cpu")
    assert client.post(URL + "/resume").status_code == 200
    wait_for(finished(client))
    assert client.get(URL).json()["status"] == "done"
    batch_api.restore_batch(state, {"project_id": 1})  # finished: nothing to go on with, only logged
    batch_api.restore_batch(state, {"project_id": 99})
    send(client, tmp_path)
    batch_predict.store(state.store.dir(1)).update(status="running", job="gone", model=1, options={})
    batch_api.restore_batch(state, {"project_id": 1})
    wait_for(finished(client))
    assert client.get(URL).json()["status"] == "done"
