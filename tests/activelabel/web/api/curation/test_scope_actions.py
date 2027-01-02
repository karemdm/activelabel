import json

from api_client import make_client, upload
from sample_images import make_image

from activelabel.images import similarity_index as similarity
from activelabel.images.tags import load_tags

URL = "/api/projects/1/curation/scope"
SQUARE = [[0.0, 0.0], [0.5, 0.0], [0.5, 0.5], [0.0, 0.5]]


def mapped(tmp_path):
    """A project of 4 images on a map of two clusters; the first two in the lower-left quarter."""
    test_client, state = make_client(tmp_path)
    test_client.post("/api/projects", json={"name": "P", "task": "classification", "classes": ["a"]})
    paths = [make_image(tmp_path / "src" / f"{k}.png", seed=k, fmt="PNG") for k in range(4)]
    assert upload(test_client, 1, paths).status_code == 200
    ids = [item["id"] for item in test_client.get("/api/projects/1/images").json()["items"]]
    points = {"ids": ids, "xy": [[0.1, 0.1], [0.2, 0.2], [0.9, 0.9], [0.8, 0.1]], "group": [0, 0, 1, 1]}
    saved = {"status": "done", "groups": [], "points_version": "v1", "points": points}
    similarity.SimilarityStore(state.store.dir(1)).state_path.write_text(json.dumps(saved))
    return test_client, state, ids


def test_a_cluster_is_tagged_and_excluded_whole(tmp_path):
    test_client, state, ids = mapped(tmp_path)
    tagged = test_client.post(f"{URL}/tag", json={"group": 1, "tag": "night"})
    assert tagged.json() == {"total": 2, "changed": 2}
    assert sorted(load_tags(state.store.dir(1))) == sorted(ids[2:])
    done = test_client.post(f"{URL}/exclude", json={"group": 1, "name": "Cluster 1"}).json()
    assert (done["total"], done["changed"], sorted(done["ids"])) == (2, 2, sorted(ids[2:]))
    excluded = test_client.get("/api/projects/1/images?status=excluded").json()["items"]
    assert sorted(i["id"] for i in excluded) == sorted(ids[2:])
    assert {i["excluded_reason"] for i in excluded} == {"map:Cluster 1"}  # the Excluded tab says why
    again = test_client.post(f"{URL}/exclude", json={"group": 1}).json()
    assert again == {"total": 2, "changed": 0, "ids": []}  # the undo of #1735 restores only these


def test_a_drawn_group_is_tagged_and_the_scope_is_checked(tmp_path):
    test_client, state, ids = mapped(tmp_path)
    group = test_client.post("/api/projects/1/curation/groups", json={"name": "G", "polygon": SQUARE}).json()
    assert test_client.post(f"{URL}/tag", json={"drawn": group["id"], "tag": "x"}).json()["total"] == 2
    assert sorted(load_tags(state.store.dir(1))) == sorted(ids[:2])
    codes = [
        test_client.post(f"{URL}/tag", json={"drawn": group["id"], "tag": "exclude"}),
        test_client.post(f"{URL}/exclude", json={}),
        test_client.post(f"{URL}/exclude", json={"drawn": "nope"}),
    ]
    assert [(r.status_code, r.json()["code"]) for r in codes] == [
        (400, "tag_invalid"),
        (400, "scope_missing"),
        (409, "scope_empty"),
    ]


def test_a_scope_in_a_task_counts_only_the_images_of_the_task(tmp_path):
    test_client, state, ids = mapped(tmp_path)
    more = [make_image(tmp_path / "more" / f"{k}.png", seed=k + 20, fmt="PNG") for k in range(2)]
    assert upload(test_client, 1, more).status_code == 200
    tasks = [t["id"] for t in test_client.get("/api/projects/1/tasks").json()["tasks"]]
    added = [i["id"] for i in test_client.get(f"/api/projects/1/images?task={tasks[-1]}").json()["items"]]
    points = {"ids": ids + added, "xy": [[0.1, 0.1]] * 6, "group": [0, 0, 1, 1, 1, 1]}
    saved = {"status": "done", "groups": [], "points_version": "v2", "points": points}
    similarity.SimilarityStore(state.store.dir(1)).state_path.write_text(json.dumps(saved))
    assert test_client.post(f"{URL}/tag", json={"group": 1, "tag": "x"}).json()["total"] == 4
    in_task = test_client.post(f"{URL}/tag", json={"group": 1, "task": tasks[-1], "tag": "y"})
    assert in_task.json() == {"total": 2, "changed": 2}
    empty = test_client.post(f"{URL}/exclude", json={"group": 0, "task": tasks[-1]})
    assert (empty.status_code, empty.json()["code"]) == (409, "scope_empty")
    unknown = test_client.post(f"{URL}/exclude", json={"group": 0, "task": 99})
    assert (unknown.status_code, unknown.json()["code"]) == (404, "task_not_found")


def test_a_selection_of_images_is_tagged_and_excluded(tmp_path):
    test_client, state, ids = mapped(tmp_path)
    picked = [ids[0], ids[3], "not-an-image"]
    assert test_client.post(f"{URL}/tag", json={"ids": picked, "tag": "box"}).json() == {
        "total": 2,
        "changed": 2,
    }
    assert sorted(load_tags(state.store.dir(1))) == sorted([ids[0], ids[3]])
    assert test_client.post(f"{URL}/exclude", json={"ids": [ids[3]]}).json() == {
        "total": 1,
        "changed": 1,
        "ids": [ids[3]],
    }
    empty = test_client.post(f"{URL}/exclude", json={"ids": ["nope"]})
    assert (empty.status_code, empty.json()["code"]) == (409, "scope_empty")


def test_the_atypical_scope_is_tagged_and_excluded_as_group_minus_one(tmp_path):
    test_client, state, ids = mapped(tmp_path)
    data = json.loads(similarity.SimilarityStore(state.store.dir(1)).state_path.read_text())
    data["points"]["group"] = [0, 0, 0, similarity.NOISE]
    similarity.SimilarityStore(state.store.dir(1)).state_path.write_text(json.dumps(data))
    odd = {"group": similarity.NOISE}
    assert test_client.post(f"{URL}/tag", json={**odd, "tag": "odd"}).json() == {"total": 1, "changed": 1}
    assert list(load_tags(state.store.dir(1))) == [ids[3]]
    assert test_client.post(f"{URL}/exclude", json=odd).json() == {"total": 1, "changed": 1, "ids": [ids[3]]}


def test_a_tag_is_taken_off_a_scope_and_the_image_list_shows_and_filters_the_tags(tmp_path):
    test_client, state, ids = mapped(tmp_path)
    test_client.post(f"{URL}/tag", json={"group": 1, "tag": "night"})
    test_client.post(f"{URL}/tag", json={"ids": ids[:3], "tag": "check"})
    listing = test_client.get("/api/projects/1/images", params={"facets": 1}).json()
    assert listing["facets"]["tags"] == {"check": 3, "night": 2}
    assert {i["id"]: i["tags"] for i in listing["items"] if "tags" in i} == {
        ids[0]: ["check"],
        ids[1]: ["check"],
        ids[2]: ["night", "check"],
        ids[3]: ["night"],
    }
    only = test_client.get("/api/projects/1/images", params={"tags": "night", "facets": 1}).json()
    assert {i["id"] for i in only["items"]} == set(ids[2:])
    assert only["facets"]["tags"] == {"check": 3, "night": 2}  # picking a tag does not hide the others
    either = test_client.get("/api/projects/1/images", params={"tags": "night,check", "ids_only": 1}).json()
    assert either["total"] == 4
    removed = test_client.post(f"{URL}/untag", json={"group": 1, "tag": "night"})
    assert removed.json() == {"total": 2, "changed": 2}
    assert load_tags(state.store.dir(1)) == {ids[0]: ["check"], ids[1]: ["check"], ids[2]: ["check"]}
    assert test_client.post(f"{URL}/untag", json={"group": 1, "tag": "night"}).json()["changed"] == 0
    assert test_client.get("/api/projects/1/images", params={"tags": "night"}).json()["total"] == 0
    comma = test_client.post(f"{URL}/tag", json={"group": 1, "tag": "a,b"})
    assert (comma.status_code, comma.json()["code"]) == (400, "tag_invalid")


def test_tagging_a_selection_of_a_deleted_project_is_a_404_and_does_not_make_its_folder_again(tmp_path):
    """Tag and untag check the project under the lock a delete takes (#4533)."""
    test_client, state = make_client(tmp_path)
    test_client.post("/api/projects", json={"name": "P", "task": "classification", "classes": ["a"]})
    folder = state.store.dir(1)
    assert test_client.request("DELETE", "/api/projects/1", json={"confirm_name": "P"}).status_code == 200
    for action in ("tag", "untag"):
        assert test_client.post(f"{URL}/{action}", json={"ids": ["a"], "tag": "night"}).status_code == 404
    assert not folder.exists()
