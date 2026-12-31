import time

import numpy as np
import pytest
from api_client import cancel_by_job, make_client, upload
from sample_images import make_image
from training_fakes import FAKE_EMBED_TEXT, FakeEnv, wait_for

from activelabel.curation.text_search import job as text_search_job
from activelabel.curation.text_search import search as text_search
from activelabel.curation.text_search import warm
from activelabel.images import similarity_index as similarity
from activelabel.training.inference.sam_helper import HELPERS
from activelabel.training.runs.runner import TrainingRunner

URL = "/api/projects/1/curation/text-search"
ZS = "/api/projects/1/curation/zero-shot"
IMAGES = "/api/projects/1/images"
FINISHED = ("done", "failed", "cancelled")


class ReadyEnv(FakeEnv):
    """A training environment that has every package."""

    def missing(self, packages):
        return []


class EmptyEnv(FakeEnv):
    """A training environment that was removed."""

    def missing(self, packages):
        return list(packages)


@pytest.fixture
def client(tmp_path, monkeypatch):
    """A project of 6 images and 3 classes, with a runner whose text worker is the fake one (no torch)."""
    test_client, state = make_client(tmp_path)
    test_client.post(
        "/api/projects", json={"name": "P", "task": "classification", "classes": ["c0", "c1", "c2"]}
    )
    paths = [make_image(tmp_path / "src" / f"{k}.png", seed=k, fmt="PNG") for k in range(6)]
    assert upload(test_client, 1, paths).status_code == 200
    (tmp_path / "embed_text.py").write_text(FAKE_EMBED_TEXT)
    state.runner = TrainingRunner(
        tmp_path / "ws",
        state.store.dir,
        lambda: [1],
        environment=ReadyEnv(tmp_path / "ws"),
        scripts=lambda kind: tmp_path / "train.py",
        poll=0.05,
    )
    monkeypatch.setattr(text_search_job, "_publish", lambda *args: "")
    yield test_client, state
    warm.TEXT_HELPERS.close()  # make_client has no lifespan: nothing else stops the warm workers
    HELPERS.close()
    state.runner.shutdown()


def save_map(state, backbone="clip_vit_b32"):
    """A map whose image k points along axis k % 4 (the fake worker makes one-hot texts on a digit)."""
    ids = [r.id for r in state.manifest(1).active()]
    vectors = np.zeros((len(ids), 4), dtype=np.float32)
    for k in range(len(ids)):
        vectors[k, k % 4] = 1.0
    store = similarity.SimilarityStore(state.store.dir(1))
    store.save_vectors(ids, vectors, backbone)
    store.update(status="done", backbone=backbone)
    return ids


def finished(test_client, part):
    return lambda: (s := test_client.get(URL).json()[part]).get("status") in FINISHED and s


def test_opening_the_tab_warms_the_text_worker_once_and_it_stops_when_idle(client, tmp_path):
    """#3642: the GET with a ready map starts one worker; the next GETs reuse it; idle, it stops."""
    test_client, state = client
    save_map(state)
    served = tmp_path / "served.txt"
    assert test_client.get(URL).json()["available"]["ready"] is True
    assert wait_for(served.exists)
    assert test_client.get(URL).status_code == 200
    assert served.read_text().split() == ["clip_vit_b32"]
    assert len(warm.TEXT_HELPERS.helpers) == 1
    assert warm.TEXT_HELPERS.stop_idle(now=time.monotonic() + 100000) == 1
    assert warm.TEXT_HELPERS.helpers == {}


def test_before_a_map_nothing_can_be_searched(client):
    test_client, _ = client
    shown = test_client.get(URL).json()
    assert shown["search"] == {} and shown["zero_shot"] == {}
    assert shown["available"]["ready"] is False and shown["available"]["reason"] == "similarity_map_needed"
    assert shown["available"]["classes"] == ["c0", "c1", "c2"] and "{}" in shown["available"]["template"]
    response = test_client.post(URL, json={"query": "a dog"})
    assert response.status_code == 409 and response.json()["code"] == "similarity_map_needed"
    assert test_client.get("/api/projects/9/curation/text-search").status_code == 404


def test_a_map_of_an_image_only_model_says_which_model_is_needed(client):
    test_client, state = client
    save_map(state, backbone="mobilenet_v3_small")
    available = test_client.get(URL).json()["available"]
    assert available["reason"] == "text_model_needed" and available["label"] == "MobileNetV3 small"
    response = test_client.post(ZS, json={})
    assert response.status_code == 409 and response.json()["code"] == "text_model_needed"


def test_without_the_training_environment_the_conflict_names_the_packages(client, tmp_path):
    test_client, state = client
    save_map(state)
    state.runner.environment = EmptyEnv(tmp_path / "ws")
    response = test_client.post(URL, json={"query": "a dog"})
    assert response.status_code == 409 and response.json()["code"] == "text_environment_needed"
    assert "transformers" in response.json()["params"]["missing"]


def test_a_search_filters_the_gallery_best_first(client):
    test_client, state = client
    ids = save_map(state)
    assert test_client.get(URL).json()["available"]["ready"] is True
    queued = test_client.post(URL, json={"query": " photo  of 1 "})
    assert queued.status_code == 200 and queued.json()["asked"] == "photo of 1"
    done = wait_for(finished(test_client, "search"))
    assert done["status"] == "done" and done["images"] == 6 and "scores" not in done
    page = test_client.get(IMAGES, params={"text_query": "photo of 1", "text_count": 2}).json()
    assert page["total"] == 2 and [i["id"] for i in page["items"]][0] in (ids[1], ids[5])
    assert {i["id"] for i in page["items"]} == {ids[1], ids[5]}
    assert page["items"][0]["text_score"] == pytest.approx(1.0)
    stale = test_client.get(IMAGES, params={"text_query": "another"})
    assert stale.status_code == 409 and stale.json()["code"] == "text_search_needed"
    test_client.post(URL, json={"query": "slow"})  # a newer search runs: the finished one is still shown
    wait_for(lambda: test_client.get(URL).json()["search"].get("status") == "running")
    assert test_client.get(IMAGES, params={"text_query": "photo of 1"}).json()["total"] == 6
    cancel_by_job(test_client, URL, "search")
    wait_for(finished(test_client, "search"))


def test_an_empty_description_is_refused(client):
    test_client, state = client
    save_map(state)
    response = test_client.post(URL, json={"query": "   "})
    assert response.status_code == 400 and response.json()["code"] == "text_query_empty"


def test_zero_shot_suggestions_filter_the_gallery_and_show_on_the_cards(client):
    test_client, state = client
    ids = save_map(state)
    queued = test_client.post(ZS, json={"template": "class {}"})
    assert queued.status_code == 200 and queued.json()["asked"] == "class {}"
    done = wait_for(finished(test_client, "zero_shot"))
    assert done["classes"] == ["c0", "c1", "c2"]
    assert done["status"] == "done" and "predictions" not in done
    assert [row["images"] for row in done["summary"]] == [3, 2, 1]
    page = test_client.get(IMAGES, params={"zero_shot": "c1"}).json()
    assert {i["id"] for i in page["items"]} == {ids[1], ids[5]}
    card = page["items"][0]["zero_shot"]
    assert card["label"] == "c1" and card["confidence"] > 0.99
    everyone = test_client.get(IMAGES).json()["items"]
    assert all("zero_shot" in item for item in everyone)
    assert not any(item.get("labels") for item in everyone)  # the suggestions are not labels


def test_a_bad_template_or_too_few_classes_is_refused(client):
    test_client, state = client
    save_map(state)
    response = test_client.post(ZS, json={"template": "no place"})
    assert response.status_code == 400 and response.json()["code"] == "zero_shot_template"
    test_client.post("/api/projects", json={"name": "Q", "task": "classification", "classes": ["only"]})
    response = test_client.post("/api/projects/2/curation/zero-shot", json={})
    assert response.status_code == 400 and response.json()["code"] == "zero_shot_needs_classes"


def test_one_at_a_time_and_cancel(client):
    test_client, state = client
    save_map(state)
    test_client.post(URL, json={"query": "slow"})
    wait_for(lambda: test_client.get(URL).json()["search"].get("status") == "running")
    again = test_client.post(URL, json={"query": "x"})
    assert again.status_code == 409 and again.json()["code"] == "text_search_running"
    cancelled = cancel_by_job(test_client, URL, "search")
    assert "scores" not in cancelled
    assert wait_for(finished(test_client, "search"))["status"] == "cancelled"
    assert cancel_by_job(test_client, URL, "zero_shot") == {}


def test_while_the_map_is_computed_nothing_starts(client):
    test_client, state = client
    save_map(state)
    similarity.SimilarityStore(state.store.dir(1)).update(status="queued", job="j")
    state.runner.tool_job = lambda job_id: object()  # the map's job is known: it is still queued
    response = test_client.post(ZS, json={})
    assert response.status_code == 409 and response.json()["code"] == "similarity_running"


def test_the_state_tells_that_the_map_is_being_computed(client):
    test_client, state = client
    assert test_client.get(URL).json()["available"]["map_job"] == {}
    similarity.SimilarityStore(state.store.dir(1)).update(status="queued", job="j", phase="embedding")
    state.runner.tool_job = lambda job_id: object()
    assert test_client.get(URL).json()["available"]["map_job"] == {"status": "queued", "phase": "embedding"}


def test_the_default_template_is_used_without_a_body(client):
    test_client, state = client
    save_map(state)
    assert test_client.post(ZS).json()["asked"] == text_search.DEFAULT_TEMPLATE
    wait_for(finished(test_client, "zero_shot"))


def label(test_client, image_id, name):
    """Gives one image a class, as the annotator saves it."""
    url = f"/api/projects/1/images/{image_id}/labels"
    revision = test_client.get(url).json()["revision"]
    saved = test_client.put(url, json={"labels": [{"label": name}], "revision": revision})
    assert saved.status_code == 200


def test_the_suggestions_that_differ_from_the_labels_are_counted_and_filtered(client):
    test_client, state = client
    ids = save_map(state)
    label(test_client, ids[1], "c0")  # suggested c1: differs
    label(test_client, ids[2], "c2")  # suggested c2: agrees
    test_client.post(ZS, json={"template": "class {}"})
    done = wait_for(finished(test_client, "zero_shot"))
    assert done["diverging"] == 1 and done["unlabeled"] == 4
    page = test_client.get(IMAGES, params={"zero_shot_diverges": "true"}).json()
    assert [i["id"] for i in page["items"]] == [ids[1]]
    both = test_client.get(IMAGES, params={"zero_shot_diverges": "true", "zero_shot": "c0"}).json()
    assert both["items"] == []


def test_the_suggestions_become_pre_annotations_of_the_unlabelled_images_only(client):
    test_client, state = client
    ids = save_map(state)
    assert test_client.post(f"{ZS}/preannotate").json()["code"] == "zero_shot_needed"
    label(test_client, ids[1], "c0")
    test_client.post(ZS, json={"template": "class {}"})
    wait_for(finished(test_client, "zero_shot"))
    written = test_client.post(f"{ZS}/preannotate")
    assert written.status_code == 200 and written.json()["images"] == 5
    kept = test_client.get(f"/api/projects/1/images/{ids[1]}/labels").json()["labels"]
    assert [lb["label"] for lb in kept] == ["c0"] and kept[0].get("score") is None
    pre = test_client.get(f"/api/projects/1/images/{ids[5]}/labels").json()["labels"]
    assert [lb["label"] for lb in pre] == ["c1"] and pre[0]["score"] > 0.99
    assert test_client.get(URL).json()["zero_shot"]["unlabeled"] == 0


def test_the_models_of_a_search_start_with_the_one_that_read_the_most_images(client):
    """#3984: the select before the box lists the image-text models; the map's read every image."""
    test_client, state = client
    assert test_client.get(URL).json()["available"]["search_ready"] is True
    save_map(state)
    shown = test_client.get(f"{URL}/backbones").json()
    assert shown["default"] == "clip_vit_b32" and shown["map"] == "clip_vit_b32"
    by_model = {o["model"]: o for o in shown["options"]}
    assert set(by_model) == {"clip_vit_b32", "siglip_base"}
    assert by_model["clip_vit_b32"]["embedded"] == 6 and by_model["siglip_base"]["embedded"] == 0
    assert by_model["siglip_base"]["download_mb"] > 0 and by_model["siglip_base"]["licence"] == "Apache-2.0"
    assert test_client.get("/api/projects/9/curation/text-search/backbones").status_code == 404


def test_a_search_with_another_model_starts_while_the_map_is_computed(client):
    """#3984: it makes its own embeddings, so the map being computed does not hold it; the choice is kept."""
    test_client, state = client
    save_map(state, backbone="mobilenet_v3_small")
    similarity.SimilarityStore(state.store.dir(1)).update(status="queued", job="j")
    state.runner.tool_job = lambda job_id: object()
    response = test_client.post(URL, json={"query": "a dog", "backbone": "mobilenet_v3_small"})
    assert response.status_code == 409 and response.json()["code"] == "text_model_needed"
    state.runner.enqueue_tool = lambda *args, **kwargs: {"id": "queued-search"}
    response = test_client.post(URL, json={"query": "a dog", "backbone": "siglip_base"})
    assert response.status_code == 200 and response.json()["asked_backbone"] == "siglip_base"
    assert test_client.get(f"{URL}/backbones").json()["default"] == "siglip_base"
