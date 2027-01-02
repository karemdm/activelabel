import json

import numpy as np
from api_client import make_client, upload
from sample_images import make_image

from activelabel.images import similarity_index as similarity

URL = "/api/projects/1/curation/groups"
SQUARE = [[0.0, 0.0], [0.5, 0.0], [0.5, 0.5], [0.0, 0.5]]


def mapped(tmp_path, version="v1"):
    """A project of 4 images with a map: two of them in the lower-left quarter."""
    test_client, state = make_client(tmp_path)
    test_client.post("/api/projects", json={"name": "P", "task": "classification", "classes": ["a"]})
    paths = [make_image(tmp_path / "src" / f"{k}.png", seed=k, fmt="PNG") for k in range(4)]
    assert upload(test_client, 1, paths).status_code == 200
    ids = [item["id"] for item in test_client.get("/api/projects/1/images").json()["items"]]
    write_map(state, ids, version)
    return test_client, state, ids


def write_map(state, ids, version):
    saved = {
        "status": "done",
        "groups": [],
        "points_version": version,
        "points": {"ids": ids, "xy": [[0.1, 0.1], [0.2, 0.2], [0.9, 0.9], [0.8, 0.1]], "group": [0, 0, 1, 1]},
    }
    similarity.SimilarityStore(state.store.dir(1)).state_path.write_text(json.dumps(saved))


def test_without_a_map_no_group_is_drawn(tmp_path):
    test_client, _ = make_client(tmp_path)
    test_client.post("/api/projects", json={"name": "P", "task": "classification", "classes": ["a"]})
    assert test_client.get(URL).json() == {"groups": [], "limit": 50}
    answer = test_client.post(URL, json={"name": "G", "polygon": SQUARE})
    assert answer.status_code == 409 and answer.json()["code"] == "group_no_map"
    assert test_client.get("/api/projects/9/curation/groups").status_code == 404


def test_a_group_is_saved_filters_the_gallery_and_stays_after_the_map_is_computed_again(tmp_path):
    test_client, state, ids = mapped(tmp_path)
    made = test_client.post(URL, json={"name": " Night ", "color_index": 2, "polygon": SQUARE}).json()
    assert (made["name"], made["size"], sorted(made["ids"])) == ("Night", 2, sorted(ids[:2]))
    taken = test_client.post(URL, json={"name": "NIGHT", "polygon": SQUARE})
    assert taken.status_code == 409 and taken.json()["code"] == "group_name_taken"
    bad = test_client.post(URL, json={"name": "x", "polygon": SQUARE[:2]})
    assert bad.status_code == 400 and bad.json()["code"] == "group_outline_small"
    listed = test_client.get(f"/api/projects/1/images?drawn={made['id']}").json()
    assert sorted(i["id"] for i in listed["items"]) == sorted(ids[:2])
    assert test_client.get("/api/projects/1/images?drawn=nope").json()["total"] == 0
    write_map(state, ids, "v2")
    again = test_client.get(URL).json()["groups"][0]
    assert (again["size"], len(again["polygon"]) >= 3) == (2, True)
    assert test_client.post(f"{URL}/keep-all").status_code in (404, 405)


def test_a_group_is_changed_and_deleted(tmp_path):
    test_client, _, ids = mapped(tmp_path)
    made = test_client.post(URL, json={"name": "Night", "polygon": SQUARE}).json()
    one = f"{URL}/{made['id']}"
    changed = test_client.patch(one, json={"name": "Rain", "color_index": 5}).json()
    assert (changed["name"], changed["color_index"], changed["size"]) == ("Rain", 5, 2)
    whole = [[0, 0], [1, 0], [1, 1], [0, 1]]
    assert test_client.patch(one, json={"polygon": whole}).json()["size"] == 4
    assert test_client.patch(f"{URL}/nope", json={"name": "x"}).status_code == 404
    assert test_client.delete(one).json() == {"deleted": True}
    gone = test_client.delete(one)
    assert gone.status_code == 404 and gone.json()["code"] == "group_not_found"


def test_a_group_is_saved_from_a_selection_by_its_ids(tmp_path):
    test_client, _, ids = mapped(tmp_path)
    made = test_client.post(URL, json={"name": "Pick", "ids": [ids[0], ids[2]]}).json()
    assert sorted(made["ids"]) == sorted([ids[0], ids[2]]) and len(made["polygon"]) >= 3
    empty = test_client.post(URL, json={"name": "Nothing", "ids": ["nope"]})
    assert empty.status_code == 400


def test_images_deleted_from_the_project_leave_their_groups(tmp_path):
    test_client, state, ids = mapped(tmp_path)
    test_client.post(URL, json={"name": "Night", "polygon": SQUARE})
    assert (
        test_client.post("/api/projects/1/images/delete", json={"ids": [ids[0]], "confirm": True}).status_code
        == 200
    )
    assert test_client.get(URL).json()["groups"][0]["ids"] == [ids[1]]
    stored = state.store.dir(1) / "map_groups.json"
    written = stored.stat().st_mtime_ns
    test_client.get(URL)  # reading writes nothing (#1743)
    assert stored.stat().st_mtime_ns == written


def test_the_summary_of_a_group_says_the_clusters_its_images_come_from(tmp_path):
    test_client, _, ids = mapped(tmp_path)
    whole = [[0, 0], [1, 0], [1, 1], [0, 1]]
    made = test_client.post(URL, json={"name": "Night", "polygon": whole}).json()
    out = test_client.get(f"{URL}/{made['id']}/summary").json()
    assert (out["id"], out["size"], out["share"]) == (made["id"], 4, 1.0)
    assert out["origin"] == [{"group": 0, "count": 2}, {"group": 1, "count": 2}]
    assert out["typical_image"]["id"] == out["typical"]
    missing = test_client.get(f"{URL}/nope/summary")
    assert missing.status_code == 404 and missing.json()["code"] == "group_not_found"


def test_the_summary_of_a_selection_on_the_map_reads_like_the_one_of_a_group(tmp_path):
    """#1739: the images picked with the Box or the Lasso are summed up before they are saved."""
    test_client, _, ids = mapped(tmp_path)
    out = test_client.post("/api/projects/1/curation/selection/summary", json={"ids": ids[1:]}).json()
    assert (out["size"], out["share"]) == (3, 0.75)
    assert out["origin"] == [{"group": 1, "count": 2}, {"group": 0, "count": 1}]
    assert out["typical_image"]["id"] == out["typical"]
    assert "id" not in out
    assert test_client.post("/api/projects/9/curation/selection/summary", json={"ids": []}).status_code == 404


def test_the_summary_of_a_selection_counts_the_images_keep_would_keep(tmp_path):
    """#4574: "Keep N" says the flagged images of the selection, not every image picked."""
    test_client, state, ids = mapped(tmp_path)
    state.manifest(1).update({ids[0]: {"issues": ["blurry"]}, ids[1]: {"issues": ["small"]}})
    summary = "/api/projects/1/curation/selection/summary"
    assert test_client.post(summary, json={"ids": ids}).json()["to_keep"] == 1  # "small" is only informative
    kept = test_client.post("/api/projects/1/curation/review", json={"ids": ids, "kept": True}).json()
    assert kept["changed"] == 1
    assert test_client.post(summary, json={"ids": ids}).json()["to_keep"] == 0


def test_the_summary_of_a_group_counts_only_the_images_of_the_task_asked_for(tmp_path):
    test_client, state = make_client(tmp_path)
    test_client.post("/api/projects", json={"name": "P", "task": "classification", "classes": ["a"]})
    for batch, first in (("a", 0), ("b", 10)):
        paths = [make_image(tmp_path / batch / f"{k}.png", seed=first + k, fmt="PNG") for k in range(2)]
        assert upload(test_client, 1, paths).status_code == 200
    tasks = [t["id"] for t in test_client.get("/api/projects/1/tasks").json()["tasks"]]
    ids = [
        i["id"] for t in tasks for i in test_client.get(f"/api/projects/1/images?task={t}").json()["items"]
    ]
    write_map(state, ids, "v1")
    made = test_client.post(URL, json={"name": "All", "polygon": [[0, 0], [1, 0], [1, 1], [0, 1]]}).json()
    assert test_client.get(f"{URL}/{made['id']}/summary").json()["size"] == 4
    in_task = test_client.get(f"{URL}/{made['id']}/summary", params={"task": tasks[0]}).json()
    assert in_task["size"] == 2 and in_task["share"] == 0.5


def test_a_map_of_another_network_stays_and_keeps_the_drawn_groups(tmp_path):
    """#3969: the finished map stays on screen, outdated, instead of a provisional layout of it."""
    test_client, state, ids = mapped(tmp_path)
    group = test_client.post(URL, json={"name": "G", "polygon": SQUARE}).json()
    similarity.SimilarityStore(state.store.dir(1)).save_vectors(ids, np.eye(4), "resnet18")
    shown = test_client.get("/api/projects/1/curation/similarity?model=dinov2").json()
    assert shown["outdated"] is True and not shown.get("provisional")
    assert shown["points_version"] == "v1" and shown["points"]["ids"] == ids
    listed = {g["id"]: g for g in test_client.get(URL).json()["groups"]}
    assert listed[group["id"]]["size"] == group["size"]  # still listed, as it was


def test_without_a_finished_map_the_kept_embeddings_give_a_provisional_one(tmp_path):
    test_client, state, ids = mapped(tmp_path)
    store = similarity.SimilarityStore(state.store.dir(1))
    store.save_vectors(ids, np.eye(4), "resnet18")
    store.state_path.write_text(json.dumps({"status": "cancelled", "backbone": "resnet18"}))
    shown = test_client.get("/api/projects/1/curation/similarity").json()
    assert shown["provisional"] is True and shown["method"] == "pca"
    assert shown["points_version"].startswith("provisional-")
    assert sorted(shown["points"]["ids"]) == sorted(ids)


def test_excluding_an_image_keeps_the_saved_map_and_its_outline(tmp_path):
    """#1535: the map is outdated, not provisional: same clusters and coordinates, without the image."""
    test_client, state, ids = mapped(tmp_path)
    made = test_client.post(URL, json={"name": "G", "polygon": SQUARE}).json()
    saved = {
        **json.loads(similarity.SimilarityStore(state.store.dir(1)).state_path.read_text()),
        "backbone": "resnet18",
    }
    saved["groups"] = [{"group": 0, "size": 2, "typical": ids[0]}, {"group": 1, "size": 2, "typical": ids[2]}]
    similarity.SimilarityStore(state.store.dir(1)).state_path.write_text(json.dumps(saved))
    assert (
        test_client.post(
            "/api/projects/1/images/exclude", json={"ids": [ids[3]], "reason": "manual"}
        ).status_code
        == 200
    )
    shown = test_client.get("/api/projects/1/curation/similarity").json()
    assert shown["outdated"] is True and not shown.get("provisional")
    assert shown["points"]["ids"] == ids[:3] and shown["points"]["group"] == [0, 0, 1]
    assert [g["size"] for g in shown["groups"]] == [2, 1] and shown["points_count"] == 3
    assert test_client.get(URL).json()["groups"][0]["id"] == made["id"]
    stats = test_client.get("/api/projects/1/curation/similarity/clusters").json()["clusters"]
    assert [c["size"] for c in stats] == [2, 1]
