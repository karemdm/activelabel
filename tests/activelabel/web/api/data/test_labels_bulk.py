import pytest
from api_client import make_client, upload
from sample_images import make_image

from activelabel.web.api.data import labels as labels_api

BOX = [0.1, 0.1, 0.3, 0.3]


@pytest.fixture(autouse=True)
def refreshes(monkeypatch):
    """The FiftyOne refresh is never run (it must not load FiftyOne)."""
    monkeypatch.setattr(labels_api, "refresh_fiftyone", lambda *args: None)


def setup(tmp_path):
    client, state = make_client(tmp_path)
    state.store.create("P", "", "detection", ["cat", "dog"])
    paths = [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(2)]
    assert upload(client, 1, paths).json()["added"] == 2
    ids = [item["id"] for item in client.get("/api/projects/1/images").json()["items"]]
    return client, state, ids


def url(image_id):
    return f"/api/projects/1/images/{image_id}/labels"


def save(client, image_id, labels):
    revision = client.get(url(image_id)).json()["revision"]
    return client.put(url(image_id), json={"labels": labels, "revision": revision})


def post(client, **body):
    return client.post("/api/projects/1/labels/bulk", json=body)


def test_bulk_by_ids_then_undo(tmp_path):
    client, _state, ids = setup(tmp_path)
    assert save(client, ids[0], [{"label": "cat", "bbox": BOX}]).status_code == 200
    answer = post(client, ids=ids, label="dog", mode="replace")
    assert answer.status_code == 200
    body = answer.json()
    assert body["changed"] == 1 and body["backup"] and body["classes"] == ["cat", "dog"]
    assert client.get(url(ids[0])).json()["labels"][0]["label"] == "dog"
    undone = client.post("/api/projects/1/labels/bulk/undo", json={"token": body["undo"]})
    assert undone.json()["restored"] == 1
    assert client.get(url(ids[0])).json()["labels"][0]["label"] == "cat"
    again = client.post("/api/projects/1/labels/bulk/undo", json={"token": body["undo"]})
    assert again.status_code == 404 and again.json()["code"] == "undo_not_found"


def test_bulk_by_filter_and_conflict_report(tmp_path):
    client, _state, ids = setup(tmp_path)
    save(client, ids[0], [{"label": "cat", "bbox": BOX}])
    by_filter = post(client, filter={"classes": "cat"}, label="dog", mode="replace")
    assert by_filter.json()["changed"] == 1
    conflict = post(client, ids=ids, label="cat", mode="replace", revisions={ids[0]: "old"})
    assert conflict.status_code == 409
    assert (
        conflict.json()["params"]["images"][0]["id"] == ids[0] or conflict.json()["images"][0]["id"] == ids[0]
    )


def test_bulk_rejects_bad_requests(tmp_path):
    client, _state, ids = setup(tmp_path)
    assert post(client, label="dog").status_code == 400
    assert post(client, ids=ids, filter={}, label="dog").status_code == 400
    assert post(client, ids=["nope"], label="dog").status_code == 404
    assert post(client, filter={"bogus": 1}, label="dog").status_code == 400
    save(client, ids[0], [{"label": "cat", "bbox": BOX}])
    assert post(client, ids=ids, label="bird").status_code == 409


def test_the_origin_of_the_images_is_checked(tmp_path):
    client, _state, ids = setup(tmp_path)
    save(client, ids[0], [{"label": "cat", "bbox": BOX}])
    assert post(client, ids=ids, label="dog", mode="replace", origin="cluster").status_code == 200
    assert post(client, ids=ids, label="dog", mode="replace", origin="elsewhere").status_code == 422
