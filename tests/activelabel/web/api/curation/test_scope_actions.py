import json

from api_client import make_client, upload
from sample_images import make_image

from activelabel.curation.similarity import index as similarity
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
    assert test_client.post(f"{URL}/exclude", json={"group": 1}).json() == {"total": 2, "changed": 2}
    excluded = test_client.get("/api/projects/1/images?status=excluded").json()["items"]
    assert sorted(i["id"] for i in excluded) == sorted(ids[2:])
    assert test_client.post(f"{URL}/exclude", json={"group": 1}).json() == {"total": 2, "changed": 0}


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
