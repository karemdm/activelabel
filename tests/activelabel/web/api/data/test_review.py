import json
import shutil

import pytest
from api_client import make_client, upload
from sample_images import make_image

from activelabel.labels.model import Label, load_annotations, save_annotations
from activelabel.preannotate import run as preannotate
from activelabel.training.models.store import ModelStore
from activelabel.web.api.data import labels as labels_api
from activelabel.web.core.api_common import OFFSET_MAX

BOX = [0.1, 0.1, 0.3, 0.3]


@pytest.fixture(autouse=True)
def refreshes(monkeypatch):
    """The FiftyOne refresh is never run (it must not load FiftyOne)."""
    monkeypatch.setattr(labels_api, "refresh_fiftyone", lambda *args: None)


def setup(tmp_path):
    client, state = make_client(tmp_path)
    state.store.create("P", "", "detection", ["cat", "dog"])
    paths = [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(3)]
    assert upload(client, 1, paths).json()["added"] == 3
    ids = [item["id"] for item in client.get("/api/projects/1/images").json()["items"]]
    return client, state, ids


def put(client, image_id, labels):
    """Save labels as a pre-annotation does: their models exist while saving and are gone after (#3859)."""
    store = ModelStore(client.app.state.activelabel.store.dir(1))
    numbers = {int(lb["model"][1:]) for lb in labels if lb.get("model")}
    made = [store.path(n) for n in sorted(numbers) if not store.has(n)]
    for folder in made:
        folder.mkdir(parents=True)
        (folder / "model.json").write_text("{}", encoding="utf-8")
    url = f"/api/projects/1/images/{image_id}/labels"
    revision = client.get(url).json()["revision"]
    assert client.put(url, json={"labels": labels, "revision": revision}).status_code == 200
    for folder in made:
        shutil.rmtree(folder)


def guess(name, score, model="m1"):
    return {"label": name, "bbox": BOX, "score": score, "model": model}


def test_the_queue_lists_the_images_with_predictions(tmp_path):
    client, _state, ids = setup(tmp_path)
    put(client, ids[0], [guess("cat", 0.9)])
    put(client, ids[1], [{"label": "dog", "bbox": BOX}])
    body = client.get("/api/projects/1/review").json()
    assert [i["id"] for i in body["items"]] == [ids[0]]
    assert body["items"][0]["pending"] == 1 and "predictions" not in body["items"][0]
    assert body["items"][0]["width"] > 0 and body["models"] == ["m1"] and body["task"] == "detection"
    assert (body["total"], body["offset"], body["scores"]) == (1, 0, [["m1", "cat", 90, 1]])
    assert client.get("/api/projects/1/review?task=9").status_code == 404


def test_4296_an_image_of_the_queue_that_is_a_frame_of_a_video_says_its_video_frame_and_time(tmp_path):
    client, state, ids = setup(tmp_path)
    manifest = state.manifest(1)
    records = manifest.load()
    records[ids[0]].video, records[ids[0]].frame, records[ids[0]].time = "v1", 30, 1.5
    manifest.save(records)
    put(client, ids[0], [guess("cat", 0.9)])
    put(client, ids[1], [guess("dog", 0.8)])
    items = {i["id"]: i for i in client.get("/api/projects/1/review").json()["items"]}
    assert (items[ids[0]]["video"], items[ids[0]]["frame"], items[ids[0]]["time"]) == ("v1", 30, 1.5)
    assert "video" not in items[ids[1]]  # a photo has no frame


def test_accept_above_clears_model_and_score_and_the_queue_shrinks(tmp_path):
    client, _state, ids = setup(tmp_path)
    put(client, ids[0], [guess("cat", 0.9)])
    put(client, ids[1], [guess("dog", 0.4)])
    answer = client.post("/api/projects/1/preannotations/accept", json={"min_score": 0.8})
    assert answer.status_code == 200
    body = answer.json()
    assert (body["images"], body["labels"], body["skipped"]) == (1, 1, []) and body["backup"]
    saved = client.get(f"/api/projects/1/images/{ids[0]}/labels").json()["labels"][0]
    assert "score" not in saved and "model" not in saved
    assert [i["id"] for i in client.get("/api/projects/1/review").json()["items"]] == [ids[1]]
    assert client.post("/api/projects/1/preannotations/accept", json={"min_score": 2}).status_code == 422


def test_the_queue_of_the_images_chosen_counts_and_accepts_only_them(tmp_path):
    client, _state, ids = setup(tmp_path)
    put(client, ids[0], [guess("cat", 0.9)])
    put(client, ids[1], [guess("dog", 0.9)])
    body = client.get(f"/api/projects/1/review?ids={ids[1]},{ids[2]}").json()
    assert [i["id"] for i in body["items"]] == [ids[1]] and body["total"] == 1
    answer = client.post(
        "/api/projects/1/preannotations/accept", json={"min_score": 0.5, "images": [ids[1]]}
    ).json()
    assert answer["labels"] == 1
    assert [i["id"] for i in client.get("/api/projects/1/review").json()["items"]] == [ids[0]]


def test_the_queue_of_a_round_keeps_only_its_images(tmp_path):
    client, _state, ids = setup(tmp_path)
    put(client, ids[0], [guess("cat", 0.9)])
    put(client, ids[1], [guess("dog", 0.4)])
    made = client.post("/api/projects/1/active-learning/rounds", json={"images": [ids[1]]}).json()
    number = made["round"]["number"]
    assert [i["id"] for i in client.get(f"/api/projects/1/review?round={number}").json()["items"]] == [ids[1]]
    answer = client.post("/api/projects/1/preannotations/accept", json={"min_score": 0.1, "round": number})
    assert answer.json()["images"] == 1
    assert [i["id"] for i in client.get("/api/projects/1/review").json()["items"]] == [ids[0]]


def test_the_queue_comes_in_pages_with_the_counts_of_the_whole_queue(tmp_path):
    """#1810: a page of light items, the total and the score summary of every image of the queue."""
    client, _state, ids = setup(tmp_path)
    for image_id in ids:
        put(client, image_id, [guess("cat", 0.9), guess("dog", 0.5)])
    first = client.get("/api/projects/1/review?limit=2").json()
    rest = client.get("/api/projects/1/review?limit=2&offset=2").json()
    assert [i["id"] for i in first["items"] + rest["items"]] == ids
    assert (first["total"], rest["total"], rest["offset"], rest["scores"]) == (3, 3, 2, [])
    assert first["scores"] == [["m1", "cat", 90, 3], ["m1", "dog", 50, 3]]
    assert client.get("/api/projects/1/review?limit=0").status_code == 422
    assert client.get("/api/projects/1/review?limit=5000").status_code == 422


def test_reject_below_and_the_dry_run_of_both_through_the_api(tmp_path):
    """#1807: rejecting under the threshold, and counting first the images and suggestions a batch takes."""
    client, _state, ids = setup(tmp_path)
    put(client, ids[0], [guess("cat", 0.9), guess("dog", 0.4)])
    put(client, ids[1], [guess("dog", 0.3)])
    counted = client.post(
        "/api/projects/1/preannotations/accept", json={"min_score": 0.35, "dry_run": True}
    ).json()
    assert (counted["images"], counted["labels"], counted["backup"]) == (1, 2, "")
    counted = client.post(
        "/api/projects/1/preannotations/reject", json={"max_score": 0.5, "dry_run": True}
    ).json()
    assert (counted["images"], counted["labels"]) == (2, 2)
    assert client.get("/api/projects/1/review").json()["total"] == 2  # nothing was written
    done = client.post("/api/projects/1/preannotations/reject", json={"max_score": 0.5}).json()
    assert (done["images"], done["labels"], done["skipped"]) == (2, 2, []) and done["backup"]
    assert [i["id"] for i in client.get("/api/projects/1/review").json()["items"]] == [ids[0]]
    assert client.post("/api/projects/1/preannotations/reject", json={"max_score": 2}).status_code == 422


def test_the_queue_says_the_confidence_each_model_suggested(tmp_path):
    """#1807: the threshold of the screen starts from the validation of the model, when it has one."""
    client, state, ids = setup(tmp_path)
    put(client, ids[0], [guess("cat", 0.9, "m1")])
    put(client, ids[1], [guess("dog", 0.4, "m2")])
    assert client.get("/api/projects/1/review").json()["suggested"] == {}
    store = ModelStore(state.store.dir(1))
    for number, value in ((1, 0.61), (2, None), (3, 0.9)):
        folder = store.path(number)
        folder.mkdir(parents=True)
        card = {"number": number, "model": "x", "source": "own"}
        if value is not None:
            card["suggested_threshold"] = value
        (folder / "model.json").write_text(json.dumps(card), encoding="utf-8")
    assert client.get("/api/projects/1/review").json()["suggested"] == {
        "m1": 0.61
    }  # m3 has no image in the queue


def test_the_queue_starts_from_the_confidence_of_the_newest_pre_annotation(tmp_path):
    """#3202: the run's confidence comes before the validation's, the newest run of a model wins."""
    client, state, ids = setup(tmp_path)
    put(client, ids[0], [guess("cat", 0.3, "m1")])
    put(client, ids[1], [guess("dog", 0.4, "m2")])
    store = ModelStore(state.store.dir(1))
    for number in (1, 2):
        folder = store.path(number)
        folder.mkdir(parents=True)
        card = {"number": number, "model": "x", "source": "own", "suggested_threshold": 0.6}
        (folder / "model.json").write_text(json.dumps(card), encoding="utf-8")
    runs = preannotate.PreannotationStore(state.store.dir(1))
    runs.create(model=1, threshold=0.2)
    runs.create(model=1, threshold=0.05)
    runs.create(model=2, threshold=None)  # a regression model has none: the validation's stays
    assert client.get("/api/projects/1/review").json()["suggested"] == {"m1": 0.05, "m2": 0.6}


def test_the_queue_says_where_the_suggestions_of_each_model_come_from(tmp_path):
    """#1674: each model of the queue comes with its network and the dataset version it learned from."""
    client, state, ids = setup(tmp_path)
    put(client, ids[0], [guess("cat", 0.9, "m1")])
    put(client, ids[1], [guess("dog", 0.4, "m2")])
    store = ModelStore(state.store.dir(1))
    for number, version in ((1, 3), (3, 1)):
        folder = store.path(number)
        folder.mkdir(parents=True)
        card = {"number": number, "model": "yolo26n", "source": "own", "dataset": version}
        if number == 1:
            card.update(metric="map50_95", value=0.008)
        (folder / "model.json").write_text(json.dumps(card), encoding="utf-8")
    origins = client.get("/api/projects/1/review").json()["origins"]
    # m2 was deleted, m3 has nothing in the queue
    assert origins == {
        "m1": {"number": 1, "arch": "YOLO26 n", "version": 3, "metric": "map50_95", "value": 0.008}
    }


def test_an_offset_above_the_bound_is_refused_with_422_and_the_bound_itself_is_not(tmp_path):
    client, _ = make_client(tmp_path)
    url = "/api/projects/1/review"
    assert client.get(url, params={"offset": OFFSET_MAX + 1}).status_code == 422
    assert client.get(url, params={"offset": 99999999999}).status_code == 422
    assert client.get(url, params={"offset": OFFSET_MAX}).status_code != 422


def test_4174_the_queue_of_the_labels_accepted_in_a_batch_lists_only_the_images_not_confirmed(tmp_path):
    client, state, ids = setup(tmp_path)
    put(client, ids[0], [guess("cat", 0.9)])
    folder = state.store.dir(1)
    found = load_annotations(folder)
    found.images[ids[1]] = [
        Label("dog", bbox=BOX, source="accepted_batch"),
        Label("cat", bbox=BOX, source="confirmed"),
    ]
    found.images[ids[2]] = [Label("cat", bbox=BOX, source="confirmed")]
    save_annotations(folder, found)
    usual = client.get("/api/projects/1/review").json()
    assert [i["id"] for i in usual["items"]] == [ids[0]] and usual["batch"] == 1
    body = client.get("/api/projects/1/review?batch=true").json()
    assert [(i["id"], i["pending"]) for i in body["items"]] == [(ids[1], 1)]
    assert (body["total"], body["batch"], body["models"], body["scores"]) == (1, 1, [], [])
    assert (body["suggestions"], usual["suggestions"]) == (1, 0)  # the other queue, counted in this one


def test_the_queue_in_the_order_uncertain_first_puts_the_hesitant_images_first_page_by_page(tmp_path):
    """#4075: Uncertain, Don't know, then Likely, the import order inside a level, as Continuous Learning."""
    client, _state, ids = setup(tmp_path)
    put(client, ids[0], [guess("cat", 0.9)])  # Likely
    put(client, ids[1], [guess("cat", 0.2)])  # Don't know
    put(client, ids[2], [guess("cat", 0.95), guess("dog", 0.5)])  # one Uncertain
    first = client.get("/api/projects/1/review?order=uncertain&limit=2").json()
    rest = client.get("/api/projects/1/review?order=uncertain&limit=2&offset=2").json()
    assert [i["id"] for i in first["items"] + rest["items"]] == [ids[2], ids[1], ids[0]]
    assert [i["id"] for i in client.get("/api/projects/1/review").json()["items"]] == ids
    assert client.get("/api/projects/1/review?order=useful").status_code == 422


def test_4373_accepting_or_rejecting_by_images_leaves_an_excluded_or_unknown_image_alone(tmp_path):
    client, _state, ids = setup(tmp_path)
    put(client, ids[0], [guess("cat", 0.9)])
    put(client, ids[1], [guess("dog", 0.9)])
    labels_path = client.app.state.activelabel.store.dir(1) / "annotations.json"
    assert client.post("/api/projects/1/images/exclude", json={"ids": [ids[0]]}).status_code == 200
    before = labels_path.read_text(encoding="utf-8")
    for action in ("accept", "reject"):
        answer = client.post(f"/api/projects/1/preannotations/{action}", json={"images": [ids[0], "nothing"]})
        assert answer.status_code == 200 and answer.json()["images"] == 0
    assert labels_path.read_text(encoding="utf-8") == before
    answer = client.post("/api/projects/1/preannotations/accept", json={"images": [ids[0], ids[1]]})
    assert answer.json()["images"] == 1


@pytest.mark.parametrize("order", ["default", "uncertain"])
def test_4371_the_next_page_starts_after_the_last_image_read_though_images_were_answered(tmp_path, order):
    client, _state, ids = setup(tmp_path)
    put(client, ids[0], [guess("cat", 0.9)])
    put(client, ids[1], [guess("cat", 0.2)])
    put(client, ids[2], [guess("cat", 0.95), guess("dog", 0.5)])
    url = f"/api/projects/1/review?order={order}&limit=1"
    first = client.get(url).json()
    read = first["items"][0]["id"]
    answer = client.post("/api/projects/1/preannotations/accept", json={"images": [read]})
    assert answer.json()["images"] == 1  # answered while the rest of the queue is read
    rest = client.get(f"{url.replace('limit=1', 'limit=5')}&after={first['next']}").json()
    assert sorted([read] + [i["id"] for i in rest["items"]]) == sorted(ids), "no image is skipped"
    assert rest["scores"] == [] and rest["next"].endswith(f":{rest['items'][-1]['id']}")
    assert client.get(f"{url}&after=nothing").status_code == 422
