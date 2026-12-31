import os

import numpy as np
import pytest
from api_client import make_client, upload
from sample_images import make_image

from activelabel.active_learning import suggest
from activelabel.core.constants import EXCLUDED
from activelabel.core.errors import CodedError
from activelabel.core.storage import write_json
from activelabel.images.curation_record import curation_path
from activelabel.images.manifest import Manifest
from activelabel.images.similarity_index import SimilarityStore
from activelabel.labels.model import AnnotationSet, Label, load_annotations, save_annotations
from activelabel.labels.tasks import Task
from activelabel.preannotate import signals
from activelabel.preannotate.run import PreannotationStore

# eight images, in the order of the project:
#   0 and 2: annotated by a person (2 has no objects); 1: only a pre-annotation; 3..7: nothing
# embedding cluster of each image (0, 1, 2 are the three well separated groups)
CLUSTER = [0, 0, 0, 1, 1, 1, 2, 2]
# entropy of each image (the run's summary): the ranking of the pool is 1, 4, 6, 7, 3, 5
ENTROPY = [0.4, 0.9, 0.5, 0.3, 0.8, 0.2, 0.7, 0.6]


@pytest.fixture
def project(tmp_path):
    """A classification project with 8 images: (project folder, image ids in the project's order)."""
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "classification", "classes": ["a", "b"]})
    paths = [make_image(tmp_path / "src" / f"{k}.png", seed=k, fmt="PNG") for k in range(8)]
    assert upload(client, 1, paths).status_code == 200
    ids = [r.id for r in state.manifest(1).active()]
    assert len(ids) == 8
    images = {ids[0]: [Label("a")], ids[1]: [Label("a", score=0.5, model="m1")], ids[2]: []}
    save_annotations(state.store.dir(1), AnnotationSet(Task.CLASSIFICATION, ["a", "b"], images, {}))
    (state.store.dir(1) / "models" / "m1").mkdir(parents=True)  # the model of the runs (:func:`add_run`)
    return state.store.dir(1), ids


def add_run(project_dir, ids, entropy=ENTROPY, kind="classification", status="done"):
    """A pre-annotation run (number 1 on a fresh project) with the summaries of ``entropy`` per image."""
    store = PreannotationStore(project_dir)
    run = store.create(model=1, model_label="ResNet-18", task_name="Task")
    if status == "done":
        store.update(run["number"], status="done", finished="2026-01-01T00:00:00+00:00")
    summaries = {i: {"p1": 0.5, "p2": 0.3, "entropy": e} for i, e in zip(ids, entropy, strict=True)}
    signals.save(project_dir, run["number"], kind, 0.5, summaries)
    return run["number"]


def add_embeddings(project_dir, ids, groups=CLUSTER, seed=0):
    """Unit-length embeddings: one far-apart direction per group, a little noise around it."""
    rng = np.random.default_rng(seed)
    vectors = np.array([np.eye(4)[g] + rng.normal(0, 0.03, 4) for g in groups])
    vectors /= np.linalg.norm(vectors, axis=1, keepdims=True)
    SimilarityStore(project_dir).save_vectors(ids, vectors, "fake")


# five candidates on a line: "e" is by far the farthest from "a"
LINE = {
    i: np.array(v)
    for i, v in zip("abcde", [[0.0, 0.0], [0.1, 0.0], [0.2, 0.0], [0.3, 0.0], [50.0, 0.0]], strict=True)
}


def group_of(ids, image_id):
    return CLUSTER[ids.index(image_id)]


def test_pool_leaves_out_the_images_a_person_annotated(project):
    project_dir, ids = project
    todo, done = suggest.pool(project_dir)
    assert done == {ids[0], ids[2]}  # an image reviewed with no objects counts as annotated
    assert todo == [ids[1], *ids[3:]]  # a pre-annotation still waits for review: it stays in the pool


def test_pool_leaves_out_excluded_images(project):
    project_dir, ids = project
    Manifest(project_dir).set_status([ids[3]], EXCLUDED)
    todo, done = suggest.pool(project_dir)
    assert ids[3] not in todo and ids[3] not in done


def test_pool_of_a_project_without_annotations_is_every_image(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "classification", "classes": ["a"]})
    paths = [make_image(tmp_path / "src" / f"{k}.png", seed=k, fmt="PNG") for k in range(3)]
    upload(client, 1, paths)
    todo, done = suggest.pool(state.store.dir(1))
    assert len(todo) == 3 and done == set()


def test_runs_lists_only_finished_runs_with_summaries(project):
    project_dir, ids = project
    todo, _ = suggest.pool(project_dir)
    assert suggest.runs(project_dir, todo) == []
    queued = add_run(project_dir, ids, status="queued")  # not finished
    finished = add_run(project_dir, ids)
    no_file = PreannotationStore(project_dir).create()  # finished, but kept no summaries
    PreannotationStore(project_dir).update(no_file["number"], status="done")
    found = suggest.runs(project_dir, todo)
    assert [r["number"] for r in found] == [finished]
    assert queued not in [r["number"] for r in found]
    only = found[0]
    assert (only["model"], only["model_label"], only["task_name"]) == (1, "ResNet-18", "Task")
    assert only["kind"] == "classification" and only["finished"] == "2026-01-01T00:00:00+00:00"
    assert only["strategies"] == ["entropy", "margin", "least_confidence"]
    assert only["scored"] == 6  # the six images still to annotate; the annotated ones do not count


def test_runs_of_a_deleted_model_are_not_offered(project):
    """#1828: a run left by a model deleted before its runs were removed offers no confidence."""
    project_dir, ids = project
    kept = add_run(project_dir, ids)
    gone = PreannotationStore(project_dir).create(model=3, status="done")
    signals.save(project_dir, gone["number"], "classification", 0.5, {ids[3]: {"p1": 0.5, "p2": 0.3}})
    assert [r["number"] for r in suggest.runs(project_dir, ids)] == [kept]


def test_runs_newest_first(project):
    project_dir, ids = project
    first = add_run(project_dir, ids)
    second = add_run(project_dir, ids)
    assert [r["number"] for r in suggest.runs(project_dir, ids)] == [second, first]


def test_embeddings_are_none_without_the_map_and_loaded_with_it(project):
    project_dir, ids = project
    assert suggest.embeddings(project_dir) is None
    add_embeddings(project_dir, ids)
    loaded_ids, vectors = suggest.embeddings(project_dir)
    assert loaded_ids == ids and vectors.shape == (8, 4)


def test_suggest_without_diversity_ranks_by_uncertainty(project):
    project_dir, ids = project
    run = add_run(project_dir, ids)
    result = suggest.suggest(project_dir, run, "entropy", "none", 3)
    assert [(x["id"], x["uncertainty"]) for x in result["items"]] == [
        (ids[1], 0.9),
        (ids[4], 0.8),
        (ids[6], 0.7),
    ]
    assert (result["pool"], result["candidates"], result["kind"]) == (6, 6, "classification")


def test_suggest_with_another_strategy(project):
    project_dir, ids = project
    run = add_run(project_dir, ids)
    # p1 = 0.5 and p2 = 0.3 for every image: least confidence 0.5 and margin 0.8 for all, ties keep the order
    result = suggest.suggest(project_dir, run, "margin", "none", 2)
    assert [x["uncertainty"] for x in result["items"]] == [0.8, 0.8]
    assert [x["id"] for x in result["items"]] == [ids[1], ids[3]]


def test_suggest_never_proposes_an_annotated_image(project):
    project_dir, ids = project
    run = add_run(project_dir, ids, entropy=[1.0, 0.1, 1.0, 0.2, 0.3, 0.4, 0.5, 0.6])
    picked = [x["id"] for x in suggest.suggest(project_dir, run, "entropy", "none", 100)["items"]]
    assert picked == [ids[7], ids[6], ids[5], ids[4], ids[3], ids[1]]


def test_suggest_kcenter_gives_distinct_images_of_the_pool(project):
    project_dir, ids = project
    run = add_run(project_dir, ids)
    add_embeddings(project_dir, ids)
    picked = [x["id"] for x in suggest.suggest(project_dir, run, "entropy", "kcenter", 2)["items"]]
    assert len(set(picked)) == 2 and set(picked) <= {ids[1], *ids[3:]}
    # the annotated images are in group 0: the batch goes to the groups the annotations do not cover
    assert sorted(group_of(ids, i) for i in picked) == [1, 2]


def test_suggest_kcenter_shows_the_batch_from_the_most_uncertain_image(project):
    project_dir, ids = project
    run = add_run(project_dir, ids)
    add_embeddings(project_dir, ids)
    items = suggest.suggest(project_dir, run, "entropy", "kcenter", 2)["items"]
    assert items[0]["uncertainty"] >= items[1]["uncertainty"]


def test_suggest_clusters_gives_one_image_per_group(project):
    project_dir, ids = project
    run = add_run(project_dir, ids)
    add_embeddings(project_dir, ids)
    result = suggest.suggest(project_dir, run, "entropy", "clusters", 3)
    picked = [x["id"] for x in result["items"]]
    assert len(set(picked)) == 3 and set(picked) <= {ids[1], *ids[3:]}
    assert sorted(group_of(ids, i) for i in picked) == [0, 1, 2]
    by_group = {group_of(ids, i): x["uncertainty"] for i, x in zip(picked, result["items"], strict=True)}
    assert by_group == {0: 0.9, 1: 0.8, 2: 0.7}  # the most uncertain image of each group


def test_suggest_is_the_same_twice_with_the_same_seed(project):
    project_dir, ids = project
    run = add_run(project_dir, ids)
    add_embeddings(project_dir, ids)
    assert suggest.suggest(project_dir, run, "entropy", "clusters", 3, seed=2) == suggest.suggest(
        project_dir, run, "entropy", "clusters", 3, seed=2
    )


def test_suggest_with_diversity_only_needs_no_run(project):
    project_dir, ids = project
    add_embeddings(project_dir, ids)
    result = suggest.suggest(project_dir, None, "", "kcenter", 3)
    picked = [x["id"] for x in result["items"]]
    assert result["kind"] is None and all(x["uncertainty"] is None for x in result["items"])
    assert len(set(picked)) == 3 and set(picked) <= {ids[1], *ids[3:]}
    assert (result["pool"], result["candidates"]) == (6, 6)
    assert {1, 2} <= {group_of(ids, i) for i in picked}  # the groups the annotated images do not cover


def test_suggest_with_diversity_only_clusters(project):
    project_dir, ids = project
    add_embeddings(project_dir, ids)
    picked = [x["id"] for x in suggest.suggest(project_dir, None, "", "clusters", 3)["items"]]
    assert sorted(group_of(ids, i) for i in picked) == [0, 1, 2]


def test_suggest_with_a_count_above_the_pool_gives_the_whole_pool(project):
    project_dir, ids = project
    run = add_run(project_dir, ids)
    add_embeddings(project_dir, ids)
    for method in ("none", "kcenter", "clusters"):
        picked = [x["id"] for x in suggest.suggest(project_dir, run, "entropy", method, 50)["items"]]
        assert sorted(picked) == sorted([ids[1], *ids[3:]])


def test_the_shortlist_limits_diversity_to_the_most_uncertain(project):
    project_dir, ids = project
    run = add_run(project_dir, ids)
    add_embeddings(project_dir, ids)
    # count 1 -> the shortlist is the 3 most uncertain images of the pool: ids 1, 4 and 6
    for seed in range(3):
        picked = suggest.suggest(project_dir, run, "entropy", "kcenter", 1, seed=seed)["items"]
        assert picked[0]["id"] in {
            ids[4],
            ids[6],
        }  # image 1 is in the covered group, the rest are not shortlisted


def test_choose_only_picks_from_the_shortlist():
    order = ["a", "b", "c", "d", "e"]
    scores = {"a": 0.9, "b": 0.8, "c": 0.7, "d": 0.6, "e": 0.5}
    assert suggest.SHORTLIST == 3
    # "e" is the farthest from the annotated "a" but one pick only looks at the 3 most uncertain images
    assert suggest.choose(order, scores, 1, "kcenter", LINE, ["a"]) == ["c"]
    # two picks look at six images: "e" is in
    assert suggest.choose(order, scores, 2, "kcenter", LINE, ["a"]) == ["d", "e"]


def test_choose_without_scores_considers_every_candidate():
    assert suggest.choose(["a", "b", "c", "d", "e"], None, 1, "kcenter", LINE, ["a"]) == ["e"]


def test_choose_with_method_none_keeps_the_ranking():
    order = ["a", "b", "c", "d", "e"]
    assert suggest.choose(order, {i: 0.5 for i in order}, 2, "none", LINE, ["a"]) == ["a", "b"]


def test_choose_without_embeddings_keeps_the_ranking():
    order = ["a", "b", "c"]
    scores = {"a": 0.9, "b": 0.8, "c": 0.7}
    assert suggest.choose(order, scores, 2, "kcenter", None, []) == ["a", "b"]
    assert suggest.choose(order, scores, 2, "clusters", {}, []) == ["a", "b"]


def test_choose_fills_up_from_the_ranking_when_few_candidates_have_embeddings():
    order = ["a", "b", "c", "d"]
    scores = {"a": 0.9, "b": 0.8, "c": 0.7, "d": 0.6}
    vectors = {"b": np.array([1.0, 0.0]), "d": np.array([0.0, 1.0])}
    # "a" and "c" have no embedding: they keep the seats the ranking gives them and diversity picks the third
    assert suggest.choose(order, scores, 3, "kcenter", vectors, []) == ["a", "b", "c"]
    assert suggest.choose(order, scores, 3, "clusters", vectors, []) == ["a", "b", "c"]
    # with more seats than the ranking gives them, diversity fills the rest among the images on the map
    assert suggest.choose(order, scores, 4, "kcenter", vectors, []) == ["a", "b", "c", "d"]


def test_choose_keeps_the_most_uncertain_images_off_the_map_in_typical_and_kcenter():
    """#3840: images imported after the map, or in its noise, keep the seats their uncertainty gives them."""
    mapped = [f"m{k}" for k in range(6)]
    order = ["new1", "new2", *mapped]
    scores = {"new1": 0.99, "new2": 0.95, **dict.fromkeys(mapped, 0.1)}
    vectors = {m: np.array([np.cos(k), np.sin(k)]) for k, m in enumerate(mapped)}
    groups = {m: k % 2 for k, m in enumerate(mapped)}
    typical = suggest.choose(order, scores, 3, "typical", vectors, [], groups=groups)
    assert typical[:2] == ["new1", "new2"] and typical[2] in mapped
    kcenter = suggest.choose(order, scores, 3, "kcenter", vectors, [])
    assert kcenter[:2] == ["new1", "new2"] and kcenter[2] in mapped
    # the noise of HDBSCAN is on the map but in no cluster: typical gives it its seat by uncertainty too
    noisy = {**groups, "new1": suggest.NOISE, "new2": suggest.NOISE}
    vectors_all = {**vectors, "new1": np.array([1.0, 1.0]), "new2": np.array([-1.0, 1.0])}
    assert suggest.choose(order, scores, 3, "typical", vectors_all, [], groups=noisy)[:2] == ["new1", "new2"]
    # an image off the map below the seats of the ranking waits: diversity picks among the images on the map
    low = {**scores, "new1": 0.01, "new2": 0.01}
    picked = suggest.choose(suggest.ranked(order, low), low, 2, "typical", vectors, [], groups=groups)
    assert set(picked) <= set(mapped)


def test_suggest_tells_how_many_images_are_not_on_the_map(project):
    project_dir, ids = project
    add_embeddings(project_dir, ids[:6], CLUSTER[:6])  # the last two were imported after the map
    add_map_groups(project_dir, ids[:6], CLUSTER[:6])
    assert suggest.suggest(project_dir, None, "", "typical", 3)["off_map"] == 2
    assert suggest.suggest(project_dir, None, "", "kcenter", 3)["off_map"] == 2
    run = add_run(project_dir, ids)
    assert suggest.suggest(project_dir, run, "entropy", "none", 3)["off_map"] == 0  # no map used


def test_ranked_sorts_by_uncertainty_and_keeps_the_order_of_ties():
    assert suggest.ranked(["a", "b", "c", "d"], {"a": 0.5, "b": 0.9, "c": 0.5, "d": 0.1}) == [
        "b",
        "a",
        "c",
        "d",
    ]
    assert suggest.ranked(["c", "a"], None) == ["c", "a"]


def test_run_scores_leaves_out_images_without_what_the_strategy_needs():
    kept = {"threshold": 0.5, "images": {"a": {"entropy": 0.2}, "b": {"p1": 0.5}, "x": {"entropy": 0.9}}}
    assert suggest.run_scores(kept, "classification", "entropy", ["a", "b", "c"]) == {"a": 0.2}


def test_run_scores_uses_the_threshold_of_the_run():
    kept = {"threshold": 0.8, "images": {"a": {"scores": [0.9, 0.7]}}}
    assert suggest.run_scores(kept, "detection", "mean_confidence", ["a"]) == {"a": 0.1}
    kept["threshold"] = None  # a run without threshold: 0.5
    assert suggest.run_scores(kept, "detection", "mean_confidence", ["a"]) == {"a": 0.2}


def test_suggest_unknown_run_is_not_found(project):
    project_dir, ids = project
    add_run(project_dir, ids)
    with pytest.raises(CodedError) as caught:
        suggest.suggest(project_dir, 99, "entropy", "none", 3)
    assert caught.value.code == "al_run_not_found"


def test_suggest_a_run_that_is_not_finished_or_kept_no_summaries_is_not_found(project):
    project_dir, ids = project
    queued = add_run(project_dir, ids, status="queued")
    bare = PreannotationStore(project_dir).create()["number"]
    PreannotationStore(project_dir).update(bare, status="done")
    for number in (queued, bare):
        with pytest.raises(CodedError) as caught:
            suggest.suggest(project_dir, number, "entropy", "none", 3)
        assert caught.value.code == "al_run_not_found"


def test_suggest_a_strategy_of_another_kind_is_invalid(project):
    project_dir, ids = project
    run = add_run(project_dir, ids)
    with pytest.raises(CodedError) as caught:
        suggest.suggest(project_dir, run, "mean_confidence", "none", 3)
    assert caught.value.code == "al_strategy_invalid"
    assert caught.value.params["strategies"] == ["entropy", "margin", "least_confidence"]


def test_suggest_an_unknown_diversity_is_invalid(project):
    project_dir, ids = project
    run = add_run(project_dir, ids)
    with pytest.raises(CodedError) as caught:
        suggest.suggest(project_dir, run, "entropy", "random", 3)
    assert caught.value.code == "al_diversity_invalid"


@pytest.mark.parametrize("count", [0, -1, suggest.MAX_COUNT + 1])
def test_suggest_a_count_out_of_range_is_invalid(project, count):
    project_dir, ids = project
    run = add_run(project_dir, ids)
    with pytest.raises(CodedError) as caught:
        suggest.suggest(project_dir, run, "entropy", "none", count)
    assert caught.value.code == "al_count_invalid" and caught.value.params["most"] == suggest.MAX_COUNT


def test_suggest_without_run_and_without_diversity_has_nothing_to_rank_with(project):
    project_dir, _ = project
    with pytest.raises(CodedError) as caught:
        suggest.suggest(project_dir, None, "", "none", 3)
    assert caught.value.code == "al_needs_scores"


def test_suggest_with_diversity_needs_the_similarity_map(project):
    project_dir, ids = project
    run = add_run(project_dir, ids)
    for method in ("kcenter", "clusters"):
        with pytest.raises(CodedError) as caught:
            suggest.suggest(project_dir, run, "entropy", method, 3)
        assert caught.value.code == "similarity_map_needed"
    suggest.suggest(project_dir, run, "entropy", "none", 3)  # the ranking alone needs no map


def test_suggest_with_nothing_ranked_has_nothing_to_suggest(project):
    project_dir, ids = project
    summary = {"p1": 0.5, "p2": 0.3, "entropy": 0.5}
    run = PreannotationStore(project_dir).create(status="done")["number"]
    signals.save(
        project_dir, run, "classification", 0.5, {ids[0]: summary, ids[2]: summary}
    )  # annotated only
    with pytest.raises(CodedError) as caught:
        suggest.suggest(project_dir, run, "entropy", "none", 3)
    assert caught.value.code == "al_nothing_to_suggest"


def test_suggest_diversity_only_without_embeddings_of_the_pool_has_nothing_to_suggest(project):
    project_dir, ids = project
    SimilarityStore(project_dir).save_vectors(ids[:1], np.array([[1.0, 0.0]]), "fake")  # an annotated image
    with pytest.raises(CodedError) as caught:
        suggest.suggest(project_dir, None, "", "kcenter", 3)
    assert caught.value.code == "al_nothing_to_suggest"


def test_review_order_puts_the_least_confident_first_and_the_unscored_last(project):
    project_dir, ids = project
    images = {
        ids[0]: [Label("a")],  # annotated: not waiting for review
        ids[1]: [Label("a", score=0.9, model="m1")],
        ids[3]: [Label("a", score=0.8, model="m1"), Label("b", score=0.4, model="m1")],  # its lowest counts
        ids[4]: [Label("a", model="m1")],  # no confidence
        ids[5]: [Label("b", score=0.2, model="m1")],
    }
    save_annotations(project_dir, AnnotationSet(Task.CLASSIFICATION, ["a", "b"], images, {}))
    assert suggest.review_order(project_dir) == [
        {"id": ids[5], "confidence": 0.2},
        {"id": ids[3], "confidence": 0.4},
        {"id": ids[1], "confidence": 0.9},
        {"id": ids[4], "confidence": None},
    ]


def test_review_order_is_empty_without_pre_annotations(project):
    project_dir, _ = project
    save_annotations(project_dir, AnnotationSet(Task.CLASSIFICATION, ["a", "b"], {}, {}))
    assert suggest.review_order(project_dir) == []


def add_object_run(project_dir, ids, scores):
    """A detection run (number 1) whose summary lists ``scores[k]`` as the candidates of image ``ids[k]``."""
    store = PreannotationStore(project_dir)
    run = store.create(model=1, model_label="Faster R-CNN", task_name="Task")
    store.update(run["number"], status="done", finished="2026-01-01T00:00:00+00:00")
    summaries = {i: {"scores": s} for i, s in zip(ids, scores, strict=True)}
    signals.save(project_dir, run["number"], "detection", 0.5, summaries)
    return run["number"]


# pool: 1, 3..7; images 3 and 6 have no candidate at all
OBJECTS = [[0.9], [0.6], [0.9], [], [0.55], [0.7], [], [0.8]]


def test_images_without_detections_are_never_suggested_without_a_share(project):
    project_dir, ids = project
    run = add_object_run(project_dir, ids, OBJECTS)
    out = suggest.suggest(project_dir, run, "object_entropy", "none", 4)
    assert ids[3] not in [x["id"] for x in out["items"]] and ids[6] not in [x["id"] for x in out["items"]]
    assert out["empty_share"] == 0.0 and out["empty"] == 0


def test_a_share_reserves_part_of_the_batch_for_images_without_detections(project):
    project_dir, ids = project
    run = add_object_run(project_dir, ids, OBJECTS)
    out = suggest.suggest(project_dir, run, "object_entropy", "none", 4, empty_share=0.25)
    picked = [x["id"] for x in out["items"]]
    assert len(picked) == 4 and out["empty"] == 1 and out["empty_share"] == 0.25
    assert picked[-1] == ids[3]  # in the order of the project with diversity "none", after the ranked ones
    assert picked[:3] == [ids[4], ids[1], ids[5]]  # the most uncertain of the others


def test_images_without_detections_are_spread_by_kcenter(project):
    project_dir, ids = project
    groups = [0, 0, 0, 1, 1, 1, 1, 2]  # 3 and 6 both empty: 3 in the group of 4 and 5
    add_embeddings(project_dir, ids, groups)
    run = add_object_run(project_dir, ids, [[0.9], [0.6], [0.9], [], [0.55], [0.7], [], [0.8]])
    out = suggest.suggest(project_dir, run, "object_entropy", "kcenter", 4, empty_share=0.5)
    assert out["empty"] == 2 and {x["id"] for x in out["items"][-2:]} == {ids[3], ids[6]}


def test_images_without_detections_fill_the_batch_when_the_others_are_too_few(project):
    project_dir, ids = project
    run = add_object_run(project_dir, ids, [[0.9], [0.6], [0.9], [], [], [], [], [0.8]])
    out = suggest.suggest(project_dir, run, "object_entropy", "none", 6, empty_share=0.1)
    assert len(out["items"]) == 6 and out["empty"] == 4


def test_the_share_does_not_apply_to_classification(project):
    project_dir, ids = project
    run = add_run(project_dir, ids)
    out = suggest.suggest(project_dir, run, "entropy", "none", 3, empty_share=0.3)
    assert out["empty_share"] == 0.0 and out["empty"] == 0
    assert [x["id"] for x in out["items"]] == [ids[1], ids[4], ids[6]]


@pytest.mark.parametrize("share", [-0.1, 1.5])
def test_a_share_out_of_range_is_invalid(project, share):
    project_dir, ids = project
    run = add_object_run(project_dir, ids, OBJECTS)
    with pytest.raises(CodedError) as caught:
        suggest.suggest(project_dir, run, "object_entropy", "none", 3, empty_share=share)
    assert caught.value.code == "al_empty_share_invalid"


def test_empty_slots_rounds_keeps_at_least_one_and_at_most_those_found():
    assert suggest.empty_slots(20, 0.0, 9) == 0
    assert suggest.empty_slots(20, 0.1, 9) == 2
    assert suggest.empty_slots(5, 0.1, 9) == 1
    assert suggest.empty_slots(20, 0.3, 4) == 4


def test_first_round_picks_at_most_one_image_per_near_duplicate_group(project):
    project_dir, ids = project
    add_embeddings(project_dir, ids)
    duplicate_of = {ids[4]: ids[3], ids[5]: ids[3]}  # 3, 4 and 5 are copies of one image
    write_json(curation_path(project_dir), {"duplicate_of": duplicate_of})
    result = suggest.suggest(project_dir, None, "", "kcenter", 6)
    picked = [x["id"] for x in result["items"]]
    assert len({ids[3], ids[4], ids[5]} & set(picked)) == 1
    assert result["candidates"] == 4 and result["pool"] == 6


def test_a_run_also_picks_at_most_one_image_per_near_duplicate_group(project):
    """#3841: with a run, copies of one image rank side by side; only the most uncertain one is kept."""
    project_dir, ids = project
    run = add_run(project_dir, ids)
    duplicate_of = {ids[4]: ids[1], ids[6]: ids[1]}  # 1, 4 and 6 are the three most uncertain: one image
    write_json(curation_path(project_dir), {"duplicate_of": duplicate_of})
    result = suggest.suggest(project_dir, run, "entropy", "none", 3)
    assert [x["id"] for x in result["items"]] == [ids[1], ids[7], ids[3]]
    assert result["candidates"] == 4  # the pool of 6 without the two copies


def add_map_groups(project_dir, ids, groups=CLUSTER):
    """The clusters of the similarity map: the group of each image."""
    SimilarityStore(project_dir).update(points={"ids": ids, "xy": [[0, 0]] * len(ids), "group": list(groups)})


def test_suggest_typical_takes_one_image_of_each_map_cluster(project):
    project_dir, ids = project
    add_embeddings(project_dir, ids)
    add_map_groups(project_dir, ids)
    result = suggest.suggest(project_dir, None, "", "typical", 3)
    assert sorted(group_of(ids, x["id"]) for x in result["items"]) == [0, 1, 2]
    assert all(x["uncertainty"] is None for x in result["items"])


def test_suggest_typical_never_picks_the_noise_of_the_map(project):
    project_dir, ids = project
    add_embeddings(project_dir, ids)
    add_map_groups(project_dir, ids, [0, 0, 0, 1, 1, 1, -1, -1])
    result = suggest.suggest(project_dir, None, "", "typical", 5)
    picked = {x["id"] for x in result["items"]}
    assert picked and not picked & {ids[6], ids[7]}
    assert result["candidates"] == 4  # the pool without the two noise images


def test_suggest_typical_with_a_run_ranks_inside_the_shortlist(project):
    project_dir, ids = project
    run = add_run(project_dir, ids)
    add_embeddings(project_dir, ids)
    add_map_groups(project_dir, ids)
    result = suggest.suggest(project_dir, run, "entropy", "typical", 2)
    assert len(result["items"]) == 2
    assert [x["uncertainty"] for x in result["items"]] == sorted(
        (x["uncertainty"] for x in result["items"]), reverse=True
    )


def test_suggest_typical_needs_the_clusters_of_the_map(project):
    project_dir, ids = project
    add_embeddings(project_dir, ids)  # embeddings, but no clustered map
    with pytest.raises(CodedError) as error:
        suggest.suggest(project_dir, None, "", "typical", 3)
    assert error.value.code == "similarity_map_needed"


def test_pool_and_review_order_are_the_callers_own_and_follow_a_change(project):
    """#2142: both are kept while the files do not change; a caller changing its copy changes nothing else."""
    project_dir, ids = project
    old = 1_600_000_000
    for name in ("images.json", "annotations.json"):  # old files: the answers are kept
        os.utime(project_dir / name, (old, old))
    todo, done = suggest.pool(project_dir)
    todo.clear()
    done.add("x")
    order = suggest.review_order(project_dir)
    order.append({"id": "x"})
    assert suggest.pool(project_dir) == ([ids[1], *ids[3:]], {ids[0], ids[2]})
    assert {"id": "x"} not in suggest.review_order(project_dir)
    annotations = load_annotations(project_dir)
    annotations.images[ids[3]] = [Label("a")]
    save_annotations(project_dir, annotations)
    assert ids[3] in suggest.pool(project_dir)[1]


@pytest.mark.parametrize(
    ("image_id", "scored", "reason"),
    [("a", True, suggest.UNSURE), ("a", False, suggest.VARIETY), ("e", True, suggest.LOOKS_NEW)],
)
def test_reason_of_says_why_an_image_is_useful(image_id, scored, reason):
    """#4075: an image where the run saw nothing looks new; the others are unsure (run) or variety."""
    assert suggest.reason_of(image_id, scored, {"e"}) == reason
