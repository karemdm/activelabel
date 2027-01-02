import pytest
from api_client import make_client, upload
from sample_images import make_image

from activelabel.annotations.tracks import CVAT_ID_MAX
from activelabel.web.api.data import labels as labels_api

A = [0.0, 0.0, 0.2, 0.2]
B = [0.4, 0.2, 0.2, 0.4]
TRACKS = "/api/projects/1/videos/v1/tracks"


@pytest.fixture(autouse=True)
def refreshes(monkeypatch):
    """The FiftyOne refresh is never run (it must not load FiftyOne)."""
    monkeypatch.setattr(labels_api, "refresh_fiftyone", lambda *args: None)


def setup(tmp_path, task="detection", count=5):
    """A project whose images are the frames 0, 10, 20... of the video ``v1``, given in frame order."""
    client, state = make_client(tmp_path)
    state.store.create("P", "", task, ["cat", "dog"])
    paths = [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(count)]
    assert upload(client, 1, paths).json()["added"] == count
    frames = sorted(item["id"] for item in client.get("/api/projects/1/images").json()["items"])[::-1]
    state.manifest(1).update(
        {image_id: {"video": "v1", "frame": 10 * n} for n, image_id in enumerate(frames)}
    )
    return client, frames


def url(image_id):
    return f"/api/projects/1/images/{image_id}/labels"


def save(client, image_id, labels):
    revision = client.get(url(image_id)).json()["revision"]
    return client.put(url(image_id), json={"labels": labels, "revision": revision})


def boxes(client, image_id):
    return client.get(url(image_id)).json()["labels"]


def test_a_track_is_filled_between_its_keyframes_and_filled_again_without_doubles(tmp_path):
    client, frames = setup(tmp_path)
    assert save(client, frames[0], [{"label": "cat", "bbox": A, "track": 1}]).status_code == 200
    assert save(client, frames[4], [{"label": "cat", "bbox": B, "track": 1}]).status_code == 200
    done = client.post(f"{TRACKS}/1/interpolate", json={}).json()
    assert {k: done[k] for k in ("filled", "frames", "skipped")} == {"filled": 3, "frames": 3, "skipped": 0}
    assert done["ids"] == frames[1:4] and done["undo"]
    middle = boxes(client, frames[2])
    assert middle == [{"label": "cat", "bbox": [0.2, 0.1, 0.2, 0.3], "track": 1, "interpolated": True}]
    again = client.post(f"{TRACKS}/1/interpolate", json={}).json()
    assert (again["frames"], again["ids"], again["undo"]) == (0, [], ""), (
        "the same boxes again: nothing to undo"
    )
    assert len(boxes(client, frames[2])) == 1
    summary = client.get(TRACKS).json()
    assert summary == {
        "tracks": [{"track": 1, "label": "cat", "keyframes": [0, 40], "filled": 3}],
        "next_track": CVAT_ID_MAX + 1,
    }


def test_4424_a_track_numbered_here_is_above_every_cvat_id_and_can_be_filled(tmp_path):
    client, frames = setup(tmp_path)
    number = client.get(TRACKS).json()["next_track"]
    assert number > CVAT_ID_MAX
    save(client, frames[0], [{"label": "cat", "bbox": A, "track": number}])
    save(client, frames[2], [{"label": "cat", "bbox": B, "track": number}])
    assert client.post(f"{TRACKS}/{number}/interpolate", json={}).json()["filled"] == 1
    assert client.get(TRACKS).json()["next_track"] == number + 1


def test_a_moved_or_confirmed_box_loses_its_mark_and_becomes_a_keyframe(tmp_path):
    client, frames = setup(tmp_path)
    save(client, frames[0], [{"label": "cat", "bbox": A, "track": 1}])
    save(client, frames[4], [{"label": "cat", "bbox": B, "track": 1}])
    client.post(f"{TRACKS}/1/interpolate", json={})
    kept = boxes(client, frames[1])
    assert save(client, frames[1], kept).status_code == 200
    assert boxes(client, frames[1])[0]["interpolated"] is True, "sent back as it is: still interpolated"
    assert save(client, frames[1], [{**kept[0], "interpolated": False}]).status_code == 200
    assert "interpolated" not in boxes(client, frames[1])[0], "confirmed"
    assert save(client, frames[1], kept).status_code == 200
    assert boxes(client, frames[1])[0]["interpolated"] is True, "the Undo of the confirmation (#4496)"
    save(client, frames[1], [{**kept[0], "interpolated": False}])
    save(client, frames[3], [{**boxes(client, frames[3])[0], "bbox": A}])
    assert "interpolated" not in boxes(client, frames[3])[0], "moved"
    assert client.get(TRACKS).json()["tracks"][0]["keyframes"] == [0, 10, 30, 40]
    assert client.post(f"{TRACKS}/1/interpolate", json={}).json()["filled"] == 1


def test_a_new_box_is_never_interpolated_and_tracks_need_a_detection(tmp_path):
    client, frames = setup(tmp_path, count=2)
    save(client, frames[0], [{"label": "cat", "bbox": A, "track": 5, "interpolated": True}])
    assert "interpolated" not in boxes(client, frames[0])[0]
    other, _frames = setup(tmp_path / "cls", task="classification", count=1)
    refused = other.post(f"{TRACKS}/1/interpolate", json={})
    assert (refused.status_code, refused.json()["code"]) == (400, "tracks_need_boxes")
    assert client.post(f"{TRACKS}/0/interpolate", json={}).status_code == 422


def test_a_fill_is_undone_in_one_step_unless_a_frame_was_edited_since(tmp_path):
    client, frames = setup(tmp_path)
    save(client, frames[0], [{"label": "cat", "bbox": A, "track": 1}])
    save(client, frames[4], [{"label": "cat", "bbox": B, "track": 1}])
    token = client.post(f"{TRACKS}/1/interpolate", json={}).json()["undo"]
    undone = client.post("/api/projects/1/labels/bulk/undo", json={"token": token})
    assert (undone.status_code, undone.json()["restored"]) == (200, 3)
    assert [boxes(client, image_id) for image_id in frames[1:4]] == [[], [], []]
    assert boxes(client, frames[0])[0]["track"] == 1, "the keyframes stay"
    token = client.post(f"{TRACKS}/1/interpolate", json={}).json()["undo"]
    save(client, frames[2], [{**boxes(client, frames[2])[0], "bbox": A}])
    refused = client.post("/api/projects/1/labels/bulk/undo", json={"token": token})
    assert refused.status_code == 409, "a frame moved since is never overwritten"
    assert boxes(client, frames[2])[0]["bbox"] == A
