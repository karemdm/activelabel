import pytest
from api_client import make_client, upload
from sample_images import make_image

from activelabel.web.api.data import labels as labels_api
from activelabel.web.api.data.labels_frame_range import frames_between
from activelabel.web.core.errors import ApiError

URL = "/api/projects/1/labels/frame-range"


@pytest.fixture(autouse=True)
def refreshes(monkeypatch):
    """The FiftyOne refresh is never run (it must not load FiftyOne)."""
    monkeypatch.setattr(labels_api, "refresh_fiftyone", lambda *args: None)


def setup(tmp_path, task="classification", count=6):
    """A project whose images are the frames 0, 10, 20... of the video ``v1``, given in frame order."""
    client, state = make_client(tmp_path)
    state.store.create("P", "", task, ["cat", "dog"])
    paths = [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(count)]
    assert upload(client, 1, paths).json()["added"] == count
    ids = sorted(item["id"] for item in client.get("/api/projects/1/images").json()["items"])
    frames = ids[::-1]  # the order of the frames is not the order of the ids
    state.manifest(1).update(
        {image_id: {"video": "v1", "frame": 10 * n} for n, image_id in enumerate(frames)}
    )
    return client, frames


def labels_of(client, image_id):
    return client.get(f"/api/projects/1/images/{image_id}/labels").json()


def save(client, image_id, name):
    revision = labels_of(client, image_id)["revision"]
    return client.put(
        f"/api/projects/1/images/{image_id}/labels", json={"labels": [{"label": name}], "revision": revision}
    )


def test_the_frames_between_two_ends_come_in_order_whatever_end_is_first():
    frames = ["a", "b", "c", "d"]
    assert frames_between(frames, "c", "b") == ["b", "c"]
    assert frames_between(frames, "a", "a") == ["a"]
    with pytest.raises(ApiError) as err:
        frames_between(frames, "a", "z")
    assert err.value.code == "frame_range_end"


def test_a_range_labels_its_free_frames_and_keeps_the_labelled_ones(tmp_path):
    client, frames = setup(tmp_path)
    assert save(client, frames[3], "dog").status_code == 200
    body = {"video": "v1", "first": frames[4], "last": frames[1], "label": "cat"}
    done = client.post(URL, json=body).json()
    assert (done["changed"], done["labelled"], done["ids"]) == (
        3,
        1,
        sorted([frames[1], frames[2], frames[4]]),
    )
    assert [lb["label"] for lb in labels_of(client, frames[2])["labels"]] == ["cat"]
    assert [lb["label"] for lb in labels_of(client, frames[3])["labels"]] == ["dog"]
    assert labels_of(client, frames[5])["labels"] == []
    undone = client.post("/api/projects/1/labels/bulk/undo", json={"token": done["undo"]})
    assert undone.json()["restored"] == 3
    assert labels_of(client, frames[2])["labels"] == []


def test_a_range_is_refused_outside_the_video_or_a_classification(tmp_path):
    client, frames = setup(tmp_path)
    wrong = client.post(URL, json={"video": "v2", "first": frames[0], "last": frames[1], "label": "cat"})
    assert (wrong.status_code, wrong.json()["code"]) == (400, "frame_range_end")
    unknown = client.post(URL, json={"video": "v1", "first": frames[0], "last": frames[1], "label": "bird"})
    assert (unknown.status_code, unknown.json()["code"]) == (409, "classes_new")
    boxes, frames = setup(tmp_path / "boxes", task="detection", count=2)
    refused = boxes.post(URL, json={"video": "v1", "first": frames[0], "last": frames[1], "label": "cat"})
    assert (refused.status_code, refused.json()["code"]) == (400, "frame_range_classification")


def test_a_range_of_labelled_frames_changes_nothing(tmp_path):
    client, frames = setup(tmp_path, count=2)
    save(client, frames[0], "dog")
    save(client, frames[1], "dog")
    done = client.post(
        URL, json={"video": "v1", "first": frames[0], "last": frames[1], "label": "cat"}
    ).json()
    assert (done["changed"], done["labelled"], done["undo"]) == (0, 2, "")
