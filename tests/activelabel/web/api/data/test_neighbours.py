import numpy as np
import pytest
from api_client import make_client, upload
from sample_images import make_image

from activelabel.curation.similarity.index import SimilarityStore
from activelabel.web.api.data import labels as labels_api

COUNT = 16  # 6 cat, 6 dog, 4 without a label


@pytest.fixture(autouse=True)
def refreshes(monkeypatch):
    """The FiftyOne refresh is never run (it must not load FiftyOne)."""
    monkeypatch.setattr(labels_api, "refresh_fiftyone", lambda *args: None)


def setup(tmp_path, task="classification", cats=6, dogs=6, embed=True):
    client, state = make_client(tmp_path)
    state.store.create("P", "", task, ["cat", "dog"])
    paths = [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(COUNT)]
    assert upload(client, 1, paths).json()["added"] == COUNT
    ids = [item["id"] for item in client.get("/api/projects/1/images?limit=100").json()["items"]]
    for i, name in enumerate(["cat"] * cats + ["dog"] * dogs):
        url = f"/api/projects/1/images/{ids[i]}/labels"
        revision = client.get(url).json()["revision"]
        assert client.put(url, json={"labels": [{"label": name}], "revision": revision}).status_code == 200
    if embed:
        # cats point to x, dogs to y; of the 4 free images two are near the cats and two near the dogs
        rng = np.random.default_rng(0)
        direction = [0] * 6 + [1] * 6 + [0, 0, 1, 1]
        vectors = np.array([np.eye(2)[d] + rng.normal(0, 0.05, 2) for d in direction])
        SimilarityStore(state.store.dir(1)).save_vectors(ids, vectors, "fake")
    return client, state, ids


def labels_of(client, image_id):
    return client.get(f"/api/projects/1/images/{image_id}/labels").json()["labels"]


def test_the_free_images_get_the_class_of_their_neighbours_as_a_pre_annotation(tmp_path):
    client, _state, ids = setup(tmp_path)
    answer = client.post("/api/projects/1/suggest/neighbours", json={})
    assert answer.status_code == 200
    body = answer.json()
    assert (body["images"], body["considered"], body["no_embedding"], body["skipped"]) == (4, 4, 0, [])
    assert body["classes"] == ["cat", "dog"] and body["short"] == {} and body["backup"]
    names = [labels_of(client, i)[0] for i in ids[12:]]
    assert [n["label"] for n in names] == ["cat", "cat", "dog", "dog"]
    assert all(n["model"] == "neighbours" and 0.9 <= n["score"] <= 1 for n in names)
    assert labels_of(client, ids[0]) == [{"label": "cat"}]  # a labelled image is not touched
    queue = client.get("/api/projects/1/review").json()["items"]
    assert [i["id"] for i in queue] == ids[12:]  # they wait in the review, nothing is accepted
    assert (
        client.post("/api/projects/1/suggest/neighbours", json={}).json()["images"] == 0
    )  # a second run finds none free


def test_a_class_with_fewer_than_five_examples_blocks_it_and_nothing_is_written(tmp_path):
    client, _state, ids = setup(tmp_path, dogs=4)
    answer = client.post("/api/projects/1/suggest/neighbours", json={})
    assert answer.status_code == 400
    assert answer.json()["code"] == "neighbours_few_examples"
    assert answer.json()["params"]["counts"] == "dog 4"
    assert all("model" not in lb for i in ids[10:] for lb in labels_of(client, i))


def test_without_a_similarity_map_it_says_to_compute_it(tmp_path):
    client, _state, _ids = setup(tmp_path, embed=False)
    answer = client.post("/api/projects/1/suggest/neighbours", json={})
    assert (answer.status_code, answer.json()["code"]) == (400, "neighbours_no_embeddings")


def test_other_project_types_are_refused(tmp_path):
    client, state = make_client(tmp_path)
    state.store.create("P", "", "detection", ["cat", "dog"])
    assert (
        client.post("/api/projects/1/suggest/neighbours", json={}).json()["code"]
        == "neighbours_not_classification"
    )


def test_images_that_are_not_on_the_map_are_counted_and_left_alone(tmp_path):
    client, state, ids = setup(tmp_path)
    SimilarityStore(state.store.dir(1)).save_vectors(
        ids[:14], np.vstack([np.eye(2)[[0] * 6 + [1] * 6 + [0, 0]]]) + 0.01, "fake"
    )
    body = client.post("/api/projects/1/suggest/neighbours", json={}).json()
    assert (body["images"], body["considered"], body["no_embedding"]) == (2, 4, 2)
    assert labels_of(client, ids[15]) == []
