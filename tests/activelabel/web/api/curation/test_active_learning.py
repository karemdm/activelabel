import json

import numpy as np
import pytest
from api_client import make_client, upload
from sample_images import make_image

from activelabel.core.constants import EXCLUDED
from activelabel.images.manifest import Manifest
from activelabel.images.similarity_index import SimilarityStore
from activelabel.labels.model import AnnotationSet, Label, save_annotations
from activelabel.labels.tasks import Task
from activelabel.preannotate import signals
from activelabel.preannotate.run import PreannotationStore
from activelabel.web.core.api_common import OFFSET_MAX

URL = "/api/projects/1/active-learning"
# image 0 and 2 annotated by a person (2 without objects), image 1 only pre-annotated, the others nothing
CLUSTER = [0, 0, 0, 1, 1, 1, 2, 2]
ENTROPY = [0.4, 0.9, 0.5, 0.3, 0.8, 0.2, 0.7, 0.6]
BEFORE = "2000-01-01T00:00:00+00:00"
AFTER = "2999-01-01T00:00:00+00:00"


@pytest.fixture
def setup(tmp_path):
    """A classification project with 8 images: (client, project folder, image ids in the project's order)."""
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "classification", "classes": ["a", "b"]})
    paths = [make_image(tmp_path / "src" / f"{k}.png", seed=k, fmt="PNG") for k in range(8)]
    assert upload(client, 1, paths).status_code == 200
    ids = [r.id for r in state.manifest(1).active()]
    images = {ids[0]: [Label("a")], ids[1]: [Label("a", score=0.5, model="m1")], ids[2]: []}
    project_dir = state.store.dir(1)
    save_annotations(project_dir, AnnotationSet(Task.CLASSIFICATION, ["a", "b"], images, {}))
    return client, project_dir, ids


def add_run(project_dir, ids, model=1):
    """A finished pre-annotation run with the entropy summaries of ``ENTROPY`` (its model exists)."""
    (project_dir / "models" / f"m{model}").mkdir(parents=True, exist_ok=True)
    store = PreannotationStore(project_dir)
    run = store.create(model=model, model_label="ResNet-18", task_name="Task")
    store.update(run["number"], status="done", finished="2026-01-01T00:00:00+00:00")
    summaries = {i: {"p1": 0.5, "p2": 0.3, "entropy": e} for i, e in zip(ids, ENTROPY, strict=True)}
    signals.save(project_dir, run["number"], "classification", 0.5, summaries)
    return run["number"]


def add_embeddings(project_dir, ids):
    rng = np.random.default_rng(0)
    vectors = np.array([np.eye(4)[g] + rng.normal(0, 0.03, 4) for g in CLUSTER])
    vectors /= np.linalg.norm(vectors, axis=1, keepdims=True)
    SimilarityStore(project_dir).save_vectors(ids, vectors, "fake")


def add_model(project_dir, number, created, metric="accuracy", value=0.8):
    """A minimal saved model: only its card."""
    folder = project_dir / "models" / f"m{number}"
    folder.mkdir(parents=True, exist_ok=True)
    card = {"number": number, "created": created, "model": "resnet18", "metric": metric, "value": value}
    (folder / "model.json").write_text(json.dumps(card), encoding="utf-8")


def test_overview_of_a_project_without_runs(setup):
    client, _, _ = setup
    body = client.get(URL).json()
    assert body["pool"] == 6 and body["annotated"] == 2 and body["review"] == 1
    assert body["runs"] == [] and body["rounds"] == [] and body["embeddings"] is False
    assert body["methods"] == ["typical", "kcenter", "clusters", "none"]
    assert body["default_count"] == 20 and body["max_count"] == 500


def test_overview_lists_the_runs_and_the_embeddings(setup):
    client, project_dir, ids = setup
    run = add_run(project_dir, ids)
    add_embeddings(project_dir, ids)
    body = client.get(URL).json()
    assert body["embeddings"] is True
    assert [r["number"] for r in body["runs"]] == [run]
    assert body["runs"][0]["strategies"] == ["entropy", "margin", "least_confidence"]
    assert body["runs"][0]["scored"] == 6


def test_overview_of_an_unknown_project_is_not_found(setup):
    client, _, _ = setup
    assert client.get("/api/projects/9/active-learning").status_code == 404


def test_suggest_uses_the_default_strategy_of_the_kind_when_none_is_given(setup):
    client, project_dir, ids = setup
    run = add_run(project_dir, ids)
    response = client.post(f"{URL}/suggest", json={"run": run, "diversity": "none", "count": 3})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["strategy"] == "entropy" and body["kind"] == "classification"
    assert [i["id"] for i in body["items"]] == [ids[1], ids[4], ids[6]]
    assert [i["uncertainty"] for i in body["items"]] == [0.9, 0.8, 0.7]
    assert (body["pool"], body["candidates"]) == (6, 6)


def test_suggest_items_have_the_name_of_the_image(setup):
    client, project_dir, ids = setup
    run = add_run(project_dir, ids)
    names = {r.id: r.name for r in Manifest(project_dir).all()}
    items = client.post(f"{URL}/suggest", json={"run": run, "diversity": "none", "count": 2}).json()["items"]
    assert [i["name"] for i in items] == [names[ids[1]], names[ids[4]]]


def test_suggest_with_a_given_strategy(setup):
    client, project_dir, ids = setup
    run = add_run(project_dir, ids)
    body = client.post(
        f"{URL}/suggest", json={"run": run, "strategy": "least_confidence", "diversity": "none", "count": 1}
    ).json()
    assert body["strategy"] == "least_confidence" and body["items"][0]["uncertainty"] == 0.5


def test_suggest_with_diversity_spreads_the_batch_over_the_map(setup):
    client, project_dir, ids = setup
    run = add_run(project_dir, ids)
    add_embeddings(project_dir, ids)
    body = client.post(f"{URL}/suggest", json={"run": run, "diversity": "kcenter", "count": 2}).json()
    picked = [i["id"] for i in body["items"]]
    assert sorted(CLUSTER[ids.index(i)] for i in picked) == [1, 2]  # the annotated images are in group 0


def test_suggest_with_diversity_only_has_no_run_nor_strategy(setup):
    client, project_dir, ids = setup
    add_embeddings(project_dir, ids)
    body = client.post(f"{URL}/suggest", json={"diversity": "clusters", "count": 3}).json()
    assert body["kind"] is None and body["strategy"] == ""
    assert len(body["items"]) == 3 and all(i["uncertainty"] is None for i in body["items"])


def test_suggest_with_an_unknown_run_is_not_found(setup):
    client, _, _ = setup
    response = client.post(f"{URL}/suggest", json={"run": 5, "diversity": "none"})
    assert response.status_code == 404 and response.json()["code"] == "al_run_not_found"


def test_suggest_with_diversity_but_without_the_map_is_a_conflict(setup):
    client, project_dir, ids = setup
    run = add_run(project_dir, ids)
    response = client.post(f"{URL}/suggest", json={"run": run, "diversity": "kcenter"})
    assert response.status_code == 409 and response.json()["code"] == "similarity_map_needed"


def test_suggest_without_diversity_and_without_the_map_falls_back(setup):
    client, project_dir, ids = setup
    run = add_run(project_dir, ids)
    body = client.post(f"{URL}/suggest", json={"run": run, "count": 2}).json()
    assert len(body["items"]) == 2
    explicit = client.post(f"{URL}/suggest", json={"run": run, "diversity": "typical"})
    assert explicit.status_code == 409 and explicit.json()["code"] == "similarity_map_needed"


def test_suggest_without_diversity_and_with_embeddings_only_uses_kcenter(setup):
    client, project_dir, ids = setup
    run = add_run(project_dir, ids)
    add_embeddings(project_dir, ids)
    assert client.get(URL).json()["clusters"] is False
    response = client.post(f"{URL}/suggest", json={"run": run, "count": 2})
    assert response.status_code == 200 and len(response.json()["items"]) == 2


@pytest.mark.parametrize("count", [0, 501])
def test_suggest_with_a_count_out_of_range_is_a_bad_request(setup, count):
    client, project_dir, ids = setup
    run = add_run(project_dir, ids)
    response = client.post(f"{URL}/suggest", json={"run": run, "diversity": "none", "count": count})
    assert response.status_code == 400 and response.json()["code"] == "al_count_invalid"


def test_suggest_with_a_strategy_of_another_kind_is_a_bad_request(setup):
    client, project_dir, ids = setup
    run = add_run(project_dir, ids)
    response = client.post(
        f"{URL}/suggest", json={"run": run, "strategy": "mean_confidence", "diversity": "none"}
    )
    assert response.status_code == 400 and response.json()["code"] == "al_strategy_invalid"


def test_suggest_without_run_and_diversity_needs_scores(setup):
    client, _, _ = setup
    response = client.post(f"{URL}/suggest", json={"diversity": "none"})
    assert response.status_code == 400 and response.json()["code"] == "al_needs_scores"


def test_suggest_of_an_unknown_project_is_not_found(setup):
    client, _, _ = setup
    assert client.post("/api/projects/9/active-learning/suggest", json={}).status_code == 404


def test_a_round_is_created_with_how_its_images_were_chosen(setup):
    client, project_dir, ids = setup
    run = add_run(project_dir, ids)
    body = {"images": [ids[1], ids[4]], "run": run, "strategy": "entropy", "diversity": "kcenter"}
    response = client.post(f"{URL}/rounds", json=body)
    assert response.status_code == 200, response.text
    made = response.json()
    assert made["new"] is True
    entry = made["round"]
    assert entry["number"] == 1 and entry["images"] == [ids[1], ids[4]]
    assert (entry["run"], entry["strategy"], entry["diversity"]) == (run, "entropy", "kcenter")
    assert entry["model"] == 1 and entry["model_label"] == "ResNet-18"
    assert entry["metric"] == "" and entry["value"] is None  # the model of the run was deleted since


def test_the_round_keeps_the_metric_of_the_model_now(setup):
    client, project_dir, ids = setup
    run = add_run(project_dir, ids)
    add_model(project_dir, 1, BEFORE, metric="accuracy", value=0.83)
    entry = client.post(f"{URL}/rounds", json={"images": [ids[1]], "run": run}).json()["round"]
    assert (entry["metric"], entry["value"]) == ("accuracy", 0.83)


def test_a_round_without_run_is_made_of_diversity_alone(setup):
    client, _, ids = setup
    entry = client.post(f"{URL}/rounds", json={"images": [ids[3]], "diversity": "kcenter"}).json()["round"]
    assert entry["run"] is None and entry["diversity"] == "kcenter" and "model" not in entry


def test_the_same_images_again_give_the_same_round(setup):
    client, _, ids = setup
    first = client.post(f"{URL}/rounds", json={"images": [ids[3], ids[4]]}).json()
    again = client.post(f"{URL}/rounds", json={"images": [ids[3], ids[4]]}).json()
    assert first["new"] is True and again["new"] is False
    assert again["round"] == first["round"]
    assert len(client.get(URL).json()["rounds"]) == 1


def test_the_rounds_come_a_page_at_a_time(setup):
    """#3688: ``limit`` and ``offset`` page the rounds, ``rounds_total`` counts every one."""
    client, _, ids = setup
    for image in ids[3:6]:
        assert client.post(f"{URL}/rounds", json={"images": [image]}).status_code == 200
    page = client.get(f"{URL}?limit=2&offset=1").json()
    assert [r["number"] for r in page["rounds"]] == [2, 1] and page["rounds_total"] == 3
    assert len(client.get(URL).json()["rounds"]) == 3


def test_repeated_ids_of_a_round_count_once(setup):
    client, _, ids = setup
    entry = client.post(f"{URL}/rounds", json={"images": [ids[3], ids[3], ids[4]]}).json()["round"]
    assert entry["images"] == [ids[3], ids[4]]


def test_a_round_needs_active_images_of_the_project(setup):
    client, project_dir, ids = setup
    Manifest(project_dir).set_status([ids[3]], EXCLUDED)
    for images in ([], ["nope"], [ids[4], "nope"], [ids[3]]):
        response = client.post(f"{URL}/rounds", json={"images": images})
        assert response.status_code == 400 and response.json()["code"] == "al_images_invalid"
    assert client.get(URL).json()["rounds"] == []


def test_a_round_with_too_many_images_is_a_bad_request(setup):
    client, _, ids = setup
    response = client.post(f"{URL}/rounds", json={"images": [f"x{k}" for k in range(501)]})
    assert response.status_code == 400 and response.json()["code"] == "al_images_invalid"


def test_a_round_of_an_unknown_run_is_not_found(setup):
    client, _, ids = setup
    response = client.post(f"{URL}/rounds", json={"images": [ids[3]], "run": 7})
    assert response.status_code == 404 and response.json()["code"] == "al_run_not_found"


def test_a_round_of_an_unknown_project_is_not_found(setup):
    client, _, _ = setup
    assert client.post("/api/projects/9/active-learning/rounds", json={"images": ["a"]}).status_code == 404


def test_one_round_is_given_back_with_its_images(setup):
    client, _, ids = setup
    client.post(f"{URL}/rounds", json={"images": [ids[3]]})
    client.post(f"{URL}/rounds", json={"images": [ids[4], ids[5]]})
    found = client.get(f"{URL}/rounds/2").json()
    assert found["number"] == 2 and found["images"] == [ids[4], ids[5]]
    assert client.get(f"{URL}/rounds/1").json()["images"] == [ids[3]]


def test_an_unknown_round_is_not_found(setup):
    client, _, _ = setup
    response = client.get(f"{URL}/rounds/4")
    assert response.status_code == 404 and response.json()["code"] == "al_round_not_found"
    assert client.get("/api/projects/9/active-learning/rounds/1").status_code == 404


def test_the_overview_shows_the_progress_of_each_round(setup):
    client, project_dir, ids = setup
    run = add_run(project_dir, ids)
    client.post(f"{URL}/rounds", json={"images": [ids[0], ids[3], ids[4]], "run": run})
    add_model(project_dir, 2, AFTER, metric="rmse", value=1.5)  # saved after the round: the retraining
    first = client.get(URL).json()["rounds"][0]
    assert first["number"] == 1 and first["size"] == 3 and first["annotated"] == 1  # only ids[0] is annotated
    assert "images" not in first
    assert first["after"] == {"number": 2, "metric": "rmse", "value": 1.5}
    assert first["lower_is_better"] is False  # the metric of the round is the one of the model of the run
    assert first["metric"] == ""


def test_the_overview_says_whether_lower_is_better_for_the_metric_of_the_round(setup):
    client, project_dir, ids = setup
    run = add_run(project_dir, ids)
    add_model(project_dir, 1, BEFORE, metric="rmse", value=2.0)
    client.post(f"{URL}/rounds", json={"images": [ids[3]], "run": run})
    assert client.get(URL).json()["rounds"][0]["lower_is_better"] is True


def test_the_overview_lists_the_rounds_newest_first(setup):
    client, _, ids = setup
    client.post(f"{URL}/rounds", json={"images": [ids[3]]})
    client.post(f"{URL}/rounds", json={"images": [ids[4]]})
    assert [r["number"] for r in client.get(URL).json()["rounds"]] == [2, 1]


def test_review_puts_the_least_confident_first(setup):
    client, project_dir, ids = setup
    images = {
        ids[0]: [Label("a")],
        ids[1]: [Label("a", score=0.9, model="m1")],
        ids[3]: [Label("b", score=0.3, model="m1")],
        ids[4]: [Label("a", model="m1")],
        ids[5]: [Label("a", score=0.6, model="m1")],
    }
    save_annotations(project_dir, AnnotationSet(Task.CLASSIFICATION, ["a", "b"], images, {}))
    items = client.get(f"{URL}/review").json()["items"]
    assert items == [
        {"id": ids[3], "confidence": 0.3},
        {"id": ids[5], "confidence": 0.6},
        {"id": ids[1], "confidence": 0.9},
        {"id": ids[4], "confidence": None},
    ]
    assert client.get("/api/projects/9/active-learning/review").status_code == 404


def test_images_by_ids_come_in_the_order_given(setup):
    client, _, ids = setup
    wanted = [ids[5], ids[1], ids[3]]
    body = client.get("/api/projects/1/images", params={"ids": ",".join(wanted)}).json()
    assert body["total"] == 3 and [i["id"] for i in body["items"]] == wanted
    body = client.get("/api/projects/1/images", params={"ids": ",".join(reversed(wanted))}).json()
    assert [i["id"] for i in body["items"]] == list(reversed(wanted))


def test_images_by_ids_ignore_unknown_ids(setup):
    client, _, ids = setup
    body = client.get("/api/projects/1/images", params={"ids": f"nope,{ids[2]},{ids[0]}"}).json()
    assert [i["id"] for i in body["items"]] == [ids[2], ids[0]]


def test_suggest_with_an_empty_share_reserves_images_without_detections_and_the_round_keeps_it(setup):
    client, project_dir, ids = setup
    (project_dir / "models" / "m1").mkdir(parents=True, exist_ok=True)
    store = PreannotationStore(project_dir)
    run = store.create(model=1, model_label="Faster R-CNN", task_name="Task")["number"]
    store.update(run, status="done", finished="2026-01-01T00:00:00+00:00")
    scores = [[0.9], [0.6], [0.9], [], [0.55], [0.7], [], [0.8]]
    signals.save(
        project_dir, run, "detection", 0.5, {i: {"scores": s} for i, s in zip(ids, scores, strict=True)}
    )
    body = {"run": run, "diversity": "none", "count": 4, "empty_share": 0.25}
    out = client.post(f"{URL}/suggest", json=body).json()
    assert out["strategy"] == "object_entropy" and out["empty_share"] == 0.25 and out["empty"] == 1
    assert out["items"][-1]["id"] == ids[3]
    images = [x["id"] for x in out["items"]]
    entry = client.post(f"{URL}/rounds", json={"images": images, "run": run, "empty_share": 0.25}).json()[
        "round"
    ]
    assert entry["empty_share"] == 0.25 and entry["strategy"] == ""
    bad = client.post(f"{URL}/suggest", json={**body, "empty_share": 2})
    assert bad.status_code == 400 and bad.json()["code"] == "al_empty_share_invalid"


def test_the_image_list_keeps_only_the_images_of_a_round_in_their_order(setup):
    client, _, ids = setup
    number = client.post(f"{URL}/rounds", json={"images": [ids[4], ids[1]]}).json()["round"]["number"]
    body = client.get(f"/api/projects/1/images?round={number}").json()
    assert body["total"] == 2 and [i["id"] for i in body["items"]] == [ids[4], ids[1]]
    assert client.get("/api/projects/1/images?round=99").status_code == 404


@pytest.mark.parametrize(
    ("extra", "code"),
    [
        ({"diversity": "zzz"}, "al_diversity_invalid"),
        ({"run": 1, "strategy": "zzz"}, "al_strategy_invalid"),
    ],
)
def test_a_round_refuses_a_choice_the_suggestion_would_refuse(setup, extra, code):
    client, project_dir, ids = setup
    add_run(project_dir, ids)
    response = client.post(f"{URL}/rounds", json={"images": [ids[3]], **extra})
    assert response.status_code == 400 and response.json()["code"] == code
    assert client.get(URL).json()["rounds"] == []


def test_a_round_refuses_an_empty_share_outside_zero_to_one(setup):
    client, _, ids = setup
    for share in (5, -0.5):
        assert (
            client.post(f"{URL}/rounds", json={"images": [ids[3]], "empty_share": share}).status_code == 422
        )
    assert client.get(URL).json()["rounds"] == []


def test_a_round_without_run_keeps_no_strategy(setup):
    client, _, ids = setup
    entry = client.post(f"{URL}/rounds", json={"images": [ids[3]], "strategy": "entropy"}).json()["round"]
    assert entry["strategy"] == ""


def test_an_offset_above_the_bound_is_refused_with_422_and_the_bound_itself_is_not(tmp_path):
    client, _ = make_client(tmp_path)
    url = "/api/projects/1/active-learning"
    assert client.get(url, params={"offset": OFFSET_MAX + 1}).status_code == 422
    assert client.get(url, params={"offset": 99999999999}).status_code == 422
    assert client.get(url, params={"offset": OFFSET_MAX}).status_code != 422


def test_suggest_items_say_why_each_image_is_useful(setup):
    """#4075: ranked by a run, every image of the batch is unsure (the run saw something on each)."""
    client, project_dir, ids = setup
    run = add_run(project_dir, ids)
    items = client.post(f"{URL}/suggest", json={"run": run, "diversity": "none", "count": 2}).json()["items"]
    assert [i["reason"] for i in items] == ["unsure", "unsure"]


def test_useful_order_without_rounds_is_empty(setup):
    client, _, _ = setup
    assert client.get(f"{URL}/useful").json() == {"round": None, "items": []}


def test_useful_order_is_the_newest_round_with_its_reasons(setup):
    """#4075: the reasons sent with the round come back; an annotated image leaves the order."""
    client, _, ids = setup
    body = {
        "images": [ids[3], ids[0], ids[4]],
        "reasons": ["looks_new", "unsure", None],
        "diversity": "kcenter",
    }
    entry = client.post(f"{URL}/rounds", json=body).json()["round"]
    assert entry["reasons"] == ["looks_new", "unsure", None]
    assert client.get(f"{URL}/useful").json() == {
        "round": 1,
        "items": [{"id": ids[3], "reason": "looks_new"}, {"id": ids[4], "reason": "variety"}],
    }


def test_a_round_with_an_unknown_reason_is_a_bad_request(setup):
    client, _, ids = setup
    response = client.post(f"{URL}/rounds", json={"images": [ids[3]], "reasons": ["because"]})
    assert response.status_code in (400, 422)


def test_useful_order_of_an_unknown_project_is_not_found(setup):
    client, _, _ = setup
    assert client.get("/api/projects/9/active-learning/useful").status_code == 404
