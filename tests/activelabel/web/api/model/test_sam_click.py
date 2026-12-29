import numpy as np
import pytest
from api_client import make_client

from activelabel.core.errors import CodedError
from activelabel.training.inference import sam_click
from activelabel.training.workers.predict_labels import encode_mask
from activelabel.web.api.model import sam_click as sam_click_api

URL = "/api/projects/1/sam"


@pytest.fixture
def client(tmp_path, monkeypatch):
    """A segmentation project; prepare and decode only recorded."""
    test_client, state = make_client(tmp_path)
    test_client.post("/api/projects", json={"name": "P", "task": "segmentation", "classes": ["a"]})
    calls = []
    monkeypatch.setattr(
        sam_click_api.sam_click,
        "prepare",
        lambda runner, project, project_dir, ws, images, model, device: (
            calls.append(("prepare", images, model.key, device)) or {"ready": {}, "job": {"status": "queued"}}
        ),
    )
    yield test_client, state, calls


def test_the_overview_lists_what_each_model_needs(client):
    test_client, _, _ = client
    data = test_client.get(URL).json()
    assert data["default_model"] == sam_click.DEFAULT and data["job"] == {} and "cpu" in data["devices"]
    tiny = data["models"][0]
    assert tiny["key"] == "sam2.1-tiny" and tiny["weights_mb"] == tiny["size_mb"] == 156
    assert tiny["licence"] == "Apache-2.0" and "transformers" in tiny["packages"]  # no environment yet


def test_prepare_asks_for_consent_before_any_download(client):
    test_client, state, calls = client
    refused = test_client.post(f"{URL}/prepare", json={"images": ["i1"], "model": "mobilesam"})
    body = refused.json()
    assert refused.status_code == 409 and body["code"] == "sam_consent_required" and calls == []
    assert body["params"]["weights_mb"] == 41 and body["params"]["licence"] == "MIT"
    ok = test_client.post(f"{URL}/prepare", json={"images": ["i1", "i2"], "consent": True, "device": "cpu"})
    assert ok.status_code == 200 and calls == [("prepare", ["i1", "i2"], "sam2.1-tiny", "cpu")]
    assert test_client.post(f"{URL}/prepare", json={"images": ["i1"], "model": "sam9"}).status_code == 400
    cached = sam_click.cache_path(state.settings.workspace, sam_click.get_model("mobilesam"), 1, "i1")
    cached.parent.mkdir(parents=True)
    cached.write_bytes(b"x")
    again = test_client.post(f"{URL}/prepare", json={"images": ["i1"], "model": "mobilesam"})
    assert again.status_code == 200, "#1666: a cached image skips the check of the environment"
    assert test_client.post(f"{URL}/prepare", json={"images": []}).status_code == 422


def test_warm_loads_nothing_without_the_weights(client):
    test_client, _, calls = client
    answer = test_client.post(f"{URL}/warm", json={"device": "cpu"})
    assert answer.status_code == 200 and answer.json() == {"loaded": False, "loading": False} and calls == []
    assert test_client.post(f"{URL}/warm", json={"model": "sam9"}).status_code == 400
    assert test_client.post(f"{URL}/warm", json={"wait": 5}).json() == {"loaded": False, "loading": False}
    too_long = test_client.post(f"{URL}/warm", json={"wait": 31})
    assert too_long.status_code in (400, 422), "#3496: the wait is bounded"


class _FailInTurn:
    """A callable that fails, each time, with the next code of the list."""

    def __init__(self, codes):
        self.codes = iter(codes)

    def __call__(self, *args):
        raise CodedError(next(self.codes), "no")


def test_decode_maps_the_errors_of_the_worker(client, monkeypatch):
    test_client, _, _ = client
    fail = _FailInTurn(["sam_not_prepared", "sam_unavailable", "sam_bad_prompt"])
    monkeypatch.setattr(sam_click_api.sam_click, "decode", fail)
    body = {"image": "i1", "points": [[0.5, 0.5, 1]]}
    assert [test_client.post(f"{URL}/decode", json=body).status_code for _ in range(3)] == [409, 503, 400]
    assert test_client.post(f"{URL}/decode", json={"image": "i1", "box": [0, 0, 1]}).status_code == 422


def test_outline_gives_one_object_per_part(client):
    test_client, _, _ = client
    mask = np.zeros((20, 20), dtype=bool)
    mask[2:8, 2:8] = mask[12:18, 12:18] = True
    objects = test_client.post(f"{URL}/outline", json={"mask": encode_mask(mask)}).json()["objects"]
    assert len(objects) == 2 and objects[0]["polygons"][0][0] == [0.1, 0.1]
    bad = test_client.post(f"{URL}/outline", json={"mask": {"size": [2, 2], "counts": [1]}})
    assert bad.status_code == 400 and bad.json()["code"] == "sam_bad_mask"
    assert test_client.post("/api/sam/close").json() == {"stopped": 0}


def test_only_a_segmentation_project_segments_by_click(tmp_path):
    test_client, _ = make_client(tmp_path)
    test_client.post("/api/projects", json={"name": "D", "task": "detection", "classes": ["a"]})
    answer = test_client.get(URL)
    assert answer.status_code == 400 and answer.json()["code"] == "sam_needs_segmentation"
