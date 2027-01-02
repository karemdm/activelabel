"""Tests of the curation endpoints (``activelabel.web.api.curation.curation``)."""

import json
import os
import threading
import time

import pytest
from api_client import create_project, make_client, upload, wait_job
from sample_images import make_image

from activelabel.core import storage
from activelabel.core.storage import FORMAT_VERSION, read_json, write_json
from activelabel.curation.checks import quality
from activelabel.curation.checks.issues import KEEP_REASON_LABELS, flag_issues
from activelabel.curation.label_check import job as label_job
from activelabel.curation.uniqueness import scores as uniqueness
from activelabel.datasets.store import DatasetStore
from activelabel.images import curation_record, list_index
from activelabel.images.curation_record import Thresholds, curation_path, load_thresholds, save_thresholds
from activelabel.images.similarity_index import SimilarityStore
from activelabel.labels.model import AnnotationSet, Label, save_annotations
from activelabel.labels.tasks import Task
from activelabel.web.api.curation import curation as curation_api
from activelabel.web.core import facet_cache


def setup_project(tmp_path, task="detection"):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": task})
    paths = [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(2)]
    assert upload(client, 1, paths).json()["added"] == 2
    return client, state


def setup(tmp_path, task="segmentation", with_labels=True):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": task})
    paths = [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(3)]
    upload(client, 1, paths)
    ids = [r.id for r in state.manifest(1).all()]
    if with_labels:
        images = {
            ids[0]: [Label("cat", bbox=[0.1, 0.1, 0.4, 0.3], polygons=[POLY]), Label("dog", polygons=[POLY])],
            ids[1]: [Label("cat", polygons=[POLY])],
            ids[2]: [],
        }
        gt = AnnotationSet(Task(task), ["cat", "dog"], images, {"format": "coco"})
        save_annotations(state.store.dir(1), gt)
    return client, state, ids


POLY = [[0.1, 0.1], [0.5, 0.1], [0.5, 0.4]]


def test_analysis_of_a_project_with_every_image_excluded_says_they_are_excluded(tmp_path):
    client, state = setup_project(tmp_path)
    ids = [r.id for r in state.manifest(1).all()]
    assert client.post("/api/projects/1/images/exclude", json={"ids": ids}).status_code == 200
    answer = client.post("/api/projects/1/curation/analyze", json={})
    assert answer.status_code == 400
    assert (answer.json()["code"], answer.json()["params"]) == ("all_images_excluded", {"count": 2})


def test_steps_need_images(tmp_path):
    client, _ = make_client(tmp_path)
    client.post("/api/projects", json={"name": "Empty", "task": "detection"})
    analyze = client.post("/api/projects/1/curation/analyze", json={})
    assert analyze.status_code == 400 and "images" in analyze.json()["detail"]
    files = [("files", ("a.json", b"{}"))]
    assert client.post("/api/projects/1/annotations", files=files).status_code == 400


def test_curation_analyze_thresholds_and_suggestions(tmp_path):
    client, _ = setup_project(tmp_path)
    job = client.post("/api/projects/1/curation/analyze", json={}).json()
    done = wait_job(client, 1, job["id"])
    assert done["status"] == "done", done["error"]
    assert done["result"]["measured"] == 2
    overview = client.get("/api/projects/1/curation").json()
    assert overview["totals"]["measured"] == 2 and "blur_relative" in overview["thresholds"]
    assert client.get("/api/projects/1").json()["steps"]["curation"] == "analyzed"
    changed = client.put("/api/projects/1/curation/thresholds", json={"min_side": 1000}).json()
    assert changed["issues"]["small"] == 2 and changed["thresholds"]["min_side"] == 1000
    assert client.put("/api/projects/1/curation/thresholds", json={"nope": 1}).status_code == 400
    out_of_range = client.put("/api/projects/1/curation/thresholds", json={"dark": -5})
    assert out_of_range.status_code == 400 and out_of_range.json()["code"] == "curation_threshold_range"
    pair = {"blur_floor": 500, "blur_ceiling": 5}
    contradiction = client.put("/api/projects/1/curation/thresholds", json=pair)
    assert contradiction.status_code == 400 and contradiction.json()["code"] == "curation_threshold_order"
    assert client.get("/api/projects/1/curation").json()["thresholds"]["blur_floor"] != 500  # nothing saved
    suggested = client.get("/api/projects/1/curation/suggested").json()
    assert set(suggested["kinds"]) == {"exact_duplicate", "near_duplicate", "blurry"}
    counted = client.get("/api/projects/1/curation/suggested", params={"count": 1}).json()
    assert counted["kinds"] == {kind: len(ids) for kind, ids in suggested["kinds"].items()}
    assert counted["total"] == len({i for ids in suggested["kinds"].values() for i in ids})
    assert "duplicate_of" not in client.get("/api/projects/1/curation").json()
    small = client.get("/api/projects/1/images", params={"issue": "small"}).json()
    assert small["total"] == 2


def test_limit_counts_try_a_limit_without_saving_it(tmp_path):
    client, _ = setup_project(tmp_path)
    job = client.post("/api/projects/1/curation/analyze", json={}).json()
    assert wait_job(client, 1, job["id"])["status"] == "done"
    base = client.get("/api/projects/1/curation/limit-counts").json()
    assert set(base) == {
        "dark",
        "bright",
        "low_contrast",
        "blur_floor",
        "blur_relative",
        "blur_ceiling",
        "min_side",
        "max_aspect",
    }  # no similarity map: the map limit has nothing to count (#3980); the hash distance only when asked
    # each check asks for its own limits (#4124)
    assert set(client.get("/api/projects/1/curation/limit-counts", params={"phash_distance": 6}).json()) == {
        "phash_distance"
    }
    assert (
        client.get("/api/projects/1/curation/limit-counts", params={"dark": 255, "bright": 255}).json()[
            "dark"
        ]
        == 2
    )
    saved = client.get("/api/projects/1/curation").json()["thresholds"]["dark"]
    assert saved != 255  # trying a value saves nothing
    bad = client.get("/api/projects/1/curation/limit-counts", params={"dark": -5})
    assert bad.status_code == 400 and bad.json()["code"] == "curation_threshold_range"


def test_asking_for_the_analysis_again_while_it_waits_gives_the_same_job(tmp_path, monkeypatch):
    """#603: the API queued the same analysis again (41 jobs for 6 projects); now it gives the waiting one."""
    client, _ = setup_project(tmp_path)
    gate = threading.Event()
    real = quality.measure_images
    monkeypatch.setattr(quality, "measure_images", lambda *a, **k: gate.wait(10) and real(*a, **k))
    first = client.post("/api/projects/1/curation/analyze", json={}).json()
    second = client.post("/api/projects/1/curation/analyze", json={}).json()
    assert second["id"] == first["id"]
    gate.set()
    assert wait_job(client, 1, first["id"])["status"] == "done"
    third = client.post("/api/projects/1/curation/analyze", json={}).json()
    assert third["id"] != first["id"]  # once finished, a new analysis can be asked
    wait_job(client, 1, third["id"])


def test_curation_distributions_of_the_project_and_of_a_part(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection", "classes": ["a", "b"]})
    paths = [make_image(tmp_path / "src" / f"{k}.png", seed=k, fmt="PNG") for k in range(10)]
    assert upload(client, 1, paths).status_code == 200
    ids = [r.id for r in state.manifest(1).all()]
    labels = {i: [Label("a" if k % 2 else "b", bbox=[0, 0, 0.5, 0.5])] for k, i in enumerate(ids[:6])}
    save_annotations(state.store.dir(1), AnnotationSet(Task.DETECTION, ["a", "b"], labels, {}))
    whole = client.get("/api/projects/1/curation/distributions")
    assert whole.status_code == 200
    body = whole.json()
    assert body["images"] == 10 and body["without_annotations"] == 4
    assert {c["name"]: c["objects"] for c in body["classes"]} == {"a": 3, "b": 3}
    assert {b["key"]: b["objects"] for b in body["box_area"]}["large"] == 6
    assert client.post("/api/projects/1/datasets", json={}).status_code == 200
    parts = [
        client.get("/api/projects/1/curation/distributions", params={"dataset": 1, "part": p}).json()
        for p in ("train", "val", "test")
    ]
    assert sum(p["images"] for p in parts) == 6 and sum(p["boxes"] for p in parts) == 6
    errors = {
        "dataset_required": {"part": "train"},
        "dataset_not_found": {"dataset": 9},
        "part_unknown": {"dataset": 1, "part": "x"},
    }
    for code, params in errors.items():
        response = client.get("/api/projects/1/curation/distributions", params=params)
        assert response.json()["code"] == code, response.text
    assert client.get("/api/projects/9/curation/distributions").status_code == 404


def test_the_part_filter_of_a_deleted_version_still_works_from_its_kept_parts(tmp_path):
    client, state, ids = setup(tmp_path)
    assert client.post("/api/projects/1/datasets", json={}).status_code == 200
    url = "/api/projects/1/curation/distributions"
    before = client.get(url, params={"dataset": 1, "part": "train"}).json()
    DatasetStore(state.store.dir(1)).delete(1)
    after = client.get(url, params={"dataset": 1, "part": "train"})
    assert after.status_code == 200 and after.json() == before
    assert client.get(url, params={"dataset": 9}).json()["code"] == "dataset_not_found"


def test_reset_curation(tmp_path):
    client, state, ids = setup(tmp_path, with_labels=False)
    folder = state.store.dir(1)
    manifest = state.manifest(1)
    manifest.update({i: {"metrics": {"brightness": 100.0}, "issues": ["dark"], "phash": "ff"} for i in ids})
    save_thresholds(folder, Thresholds(dark=50.0))
    write_json(curation_path(folder), {**read_json(curation_path(folder)), "duplicate_of": {"a": "b"}})
    assert client.get("/api/projects/1").json()["steps"]["curation"] == "analyzed"
    manifest.update({ids[0]: {"issues": ["grayscale"]}})  # informative: not a problem (#1735)
    assert client.get("/api/projects/1").json()["counts"]["with_issues"] == 2
    assert client.delete("/api/projects/1/curation").json() == {"reset": 3}
    overview = client.get("/api/projects/1").json()
    assert overview["steps"]["curation"] == "not_analyzed" and overview["counts"]["with_issues"] == 0
    assert all(not r.phash and not r.metrics and not r.issues for r in manifest.all())
    assert load_thresholds(folder).dark == 50.0
    assert "duplicate_of" not in read_json(curation_path(folder))  # "not analyzed" again
    assert client.delete("/api/projects/9/curation").status_code == 404


def test_reset_curation_is_refused_while_a_job_runs(tmp_path):
    client, state, _ = setup(tmp_path, with_labels=False)
    release = threading.Event()
    state.jobs.submit(1, "slow", lambda progress: release.wait(5) and {})
    try:
        assert client.delete("/api/projects/1/curation").status_code == 409
    finally:
        release.set()


def test_the_project_summary_answers_the_totals_of_the_health_cards(tmp_path):
    client, state = setup_project(tmp_path)
    first = state.manifest(1).all()[0].id
    labels = {first: [Label("cat", bbox=[0, 0, 0.1, 0.1])]}
    save_annotations(state.store.dir(1), AnnotationSet(Task.DETECTION, ["cat"], labels, {}))
    found = client.get("/api/projects/1/summary").json()
    assert found["totals"]["active"] == 2 and found["annotated"] == 1 and found["coverage"] == 0.5
    assert [c["name"] for c in found["classes"]] == ["cat"] and "issue_ids" not in found
    assert client.get("/api/projects/9/summary").status_code == 404


def test_the_summary_and_the_distributions_are_kept_until_the_labels_change(tmp_path):
    """#1959: read again only when ``project.json``, ``images.json`` or the annotations change."""
    client, state = setup_project(tmp_path)
    first = state.manifest(1).all()[0].id
    project_dir = state.store.dir(1)
    save_annotations(project_dir, AnnotationSet(Task.DETECTION, ["cat"], {}, {}))
    _settle(project_dir)
    for url in ("/api/projects/1/summary", "/api/projects/1/curation/distributions"):
        assert client.get(url).json() == client.get(url).json()
    assert curation_api.project_summary(1, state=state) is curation_api.project_summary(1, state=state)
    labels = {first: [Label("cat", bbox=[0, 0, 0.1, 0.1])]}
    save_annotations(project_dir, AnnotationSet(Task.DETECTION, ["cat"], labels, {}))
    assert client.get("/api/projects/1/summary").json()["annotated"] == 1
    _settle(project_dir)
    assert client.get("/api/projects/1/summary").json()["annotated"] == 1


def test_the_summary_and_the_distributions_outlive_a_start_of_the_server_in_the_index(tmp_path, monkeypatch):
    """#3940: after a start the summary is read from the index of the list, not made from the JSON files."""
    client, state = setup_project(tmp_path)
    project_dir = state.store.dir(1)
    first = state.manifest(1).all()[0].id
    labels = {first: [Label("cat", bbox=[0, 0, 0.1, 0.1])]}
    save_annotations(project_dir, AnnotationSet(Task.DETECTION, ["cat"], labels, {}))
    _settle(project_dir)
    monkeypatch.setattr(list_index, "DELAY_SECONDS", 0.0)
    list_index.install()
    try:
        assert list_index.rebuild(project_dir)
        urls = ("/api/projects/1/summary", "/api/projects/1/curation/distributions")
        before = [client.get(url).json() for url in urls]
        monkeypatch.setattr(storage, "_READS", {})  # as after a start of the server
        facet_cache._KEPT.clear()
        made = []
        monkeypatch.setattr(curation_api, "_summary", lambda *args: made.append(args) or {})
        monkeypatch.setattr(curation_api, "_distributions", lambda *args: made.append(args) or {})
        assert [client.get(url).json() for url in urls] == before and not made
        save_annotations(project_dir, AnnotationSet(Task.DETECTION, ["cat"], {}, {}))
        assert client.get(urls[0]).json() == {} and len(made) == 1  # other files: made again
    finally:
        list_index.uninstall()
        list_index.wait_idle(30)


def _settle(project_dir):
    """Date the files of a project a minute back (the cache keeps only files that settled)."""
    then = time.time() - 60
    for path in project_dir.glob("*.json"):
        os.utime(path, (then, then))


def duplicate_project(tmp_path):
    """Two images with the same hash (one group) and a third on its own, flagged without measuring."""
    client, state = setup_project(tmp_path)
    upload(client, 1, [make_image(tmp_path / "in/9.png", seed=9)])
    manifest = state.manifest(1)
    first, second, alone = [r.id for r in manifest.all()]
    metrics = {"brightness": 128.0, "contrast": 50.0, "sharpness": 100.0}
    manifest.update(
        {
            i: {"metrics": metrics, "phash": h}
            for i, h in ((first, "0" * 16), (second, "0" * 16), (alone, "f" * 16))
        }
    )
    flag_issues(manifest)
    return client, state, (first, second, alone)


def test_the_overview_shows_each_duplicate_group_with_the_image_kept_and_why(tmp_path):
    client, _, (first, second, alone) = duplicate_project(tmp_path)
    overview = client.get("/api/projects/1/curation").json()
    (group,) = overview["duplicate_groups"]
    assert sorted(group["images"]) == sorted([first, second]) and group["images"][0] == group["kept"]
    assert group["reason"] in KEEP_REASON_LABELS and group["reason"] != "manual"
    assert set(overview["keep_reasons"]["area"]) == {"pt", "en"}
    assert overview["counts"]["exact_duplicates"] == 1


def test_keeping_another_image_swaps_the_group_and_stays_after_a_new_analysis(tmp_path):
    client, state, (first, second, alone) = duplicate_project(tmp_path)
    kept = client.get("/api/projects/1/curation").json()["duplicate_groups"][0]["kept"]
    other = second if kept == first else first
    swapped = client.post("/api/projects/1/curation/keep", json={"image": other})
    assert swapped.status_code == 200
    (group,) = swapped.json()["duplicate_groups"]
    assert (group["kept"], group["reason"]) == (other, "manual")
    assert "near_duplicate" in state.manifest(1).get(kept).issues
    assert "near_duplicate" not in state.manifest(1).get(other).issues
    flag_issues(state.manifest(1))  # the next analysis
    assert client.get("/api/projects/1/curation").json()["duplicate_groups"][0]["kept"] == other


def test_a_flagged_image_kept_by_a_person_stops_counting_as_a_problem_until_undone(tmp_path):
    """Kept images are reviewed: every count, filter and step of the project agrees (#2939)."""
    client, state, (first, second, alone) = duplicate_project(tmp_path)
    flagged = [r.id for r in state.manifest(1).all() if "near_duplicate" in r.issues]
    assert len(flagged) == 1
    before = client.get("/api/projects/1/curation").json()
    assert (before["flagged"], before["kept"], before["issues"]["near_duplicate"]) == (1, 0, 1)
    assert client.get("/api/projects/1").json()["counts"]["with_issues"] == 1
    review = "/api/projects/1/curation/review"
    kept = client.post(review, json={"ids": [*flagged, alone]}).json()
    assert (kept["changed"], kept["flagged"], kept["kept"], kept["issues"]["near_duplicate"]) == (1, 0, 1, 0)
    assert client.get("/api/projects/1").json()["counts"]["with_issues"] == 0
    listed = client.get("/api/projects/1/images", params={"issue": "any", "limit": 10}).json()
    assert listed["total"] == 0
    assert client.get("/api/projects/1/images", params={"issue": "near_duplicate"}).json()["total"] == 0
    assert client.post(review, json={"ids": flagged}).json()["changed"] == 0
    assert client.get("/api/projects/1/curation/suggested").json()["kinds"]["near_duplicate"] == []
    assert "near_duplicate" in state.manifest(1).get(flagged[0]).issues  # the analysis is not changed
    undone = client.post(review, json={"ids": flagged, "kept": False}).json()
    assert (undone["changed"], undone["flagged"], undone["kept"]) == (1, 1, 0)
    assert client.get("/api/projects/1/images", params={"issue": "any"}).json()["total"] == 1


def test_the_suggestions_stay_inside_the_check_the_grid_shows(tmp_path):
    client, _, (first, second, alone) = duplicate_project(tmp_path)
    url = "/api/projects/1/curation/suggested"
    every = {i for ids in client.get(url).json()["kinds"].values() for i in ids}
    assert every and every <= {first, second}
    inside = client.get(url, params={"issue": "near_duplicate"}).json()["kinds"]
    # the copy is in the tile of the near duplicates
    assert {i for ids in inside.values() for i in ids} == every
    elsewhere = client.get(url, params={"issue": "blurry", "count": True}).json()
    # a tile without suggestions (#4115)
    assert elsewhere["total"] == 0 and set(elsewhere["kinds"].values()) == {0}
    assert client.get(url, params={"issue": "any", "count": True}).json()["total"] == len(every)


def test_keeping_images_of_an_unknown_project_is_a_404(tmp_path):
    client, _ = setup_project(tmp_path)
    assert client.post("/api/projects/9/curation/review", json={"ids": []}).status_code == 404


def test_keeping_an_image_that_cannot_be_kept_says_why(tmp_path):
    client, state, (first, second, alone) = duplicate_project(tmp_path)
    keep = "/api/projects/1/curation/keep"
    assert client.post(keep, json={"image": "nope"}).status_code == 404
    refused = client.post(keep, json={"image": alone})
    assert (refused.status_code, refused.json()["code"]) == (400, "not_in_duplicate_group")
    state.manifest(1).set_status([first], "excluded")
    excluded = client.post(keep, json={"image": first})
    assert (excluded.status_code, excluded.json()["code"]) == (400, "image_excluded")
    assert client.post("/api/projects/9/curation/keep", json={"image": first}).status_code == 404


def test_the_counts_of_the_tiles_come_from_the_saved_analyses_without_their_scores(tmp_path):
    client, state, (first, second, alone) = duplicate_project(tmp_path)
    answer = client.get("/api/projects/1/curation").json()
    counts = answer["counts"]
    assert counts["suspicious_annotations"] is None and counts["low_uniqueness"] is None  # never computed
    assert answer["low_uniqueness_below"] == curation_api.LOW_UNIQUENESS  # the filter of the tile
    folder = state.store.dir(1)
    write_json(
        uniqueness.UniquenessStore(folder).path,
        {"status": "done", "scores": {first: 0.1, second: 0.29, alone: 0.9}},
    )
    write_json(
        label_job.store(folder).path,
        {
            "status": "done",
            "scores": {
                first: {"mistakenness": 0.7},
                second: {"mistakenness": 0.2},
                alone: {"mistakenness": 0.5},
            },
        },
    )
    counts = client.get("/api/projects/1/curation").json()["counts"]
    assert (counts["low_uniqueness"], counts["suspicious_annotations"]) == (2, 2)
    state.manifest(1).set_status([first], "excluded")  # excluded images are not counted
    counts = client.get("/api/projects/1/curation").json()["counts"]
    assert (counts["low_uniqueness"], counts["suspicious_annotations"]) == (1, 1)
    uniqueness.UniquenessStore(folder).update(backbone="mobilenet_v3_small")
    SimilarityStore(folder).update(backbone="dinov2_small")  # a new map of another model (#1737)
    assert client.get("/api/projects/1/curation").json()["counts"]["low_uniqueness"] is None


def test_suspicious_annotations_count_issues_and_missing_objects_like_the_label_check(tmp_path):
    client, state, (first, second, alone) = duplicate_project(tmp_path)
    write_json(
        label_job.store(state.store.dir(1)).path,
        {
            "status": "done",
            "scores": {
                first: {"mistakenness": 0.1, "missing": 1},
                second: {"mistakenness": 0.1, "issue": "wrong_class"},
                alone: {"mistakenness": 0.1, "missing": 0, "spurious": 0},
            },
        },
    )
    assert client.get("/api/projects/1/curation").json()["counts"]["suspicious_annotations"] == 2


def test_the_overview_no_longer_carries_the_similar_images(tmp_path):
    client, _, _ = duplicate_project(tmp_path)
    assert "similar" not in client.get("/api/projects/1/curation").json()


def test_the_curation_numbers_follow_the_task_chosen(tmp_path):
    client, _ = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    assert (
        upload(client, 1, [make_image(tmp_path / f"a/{i}.png", seed=i) for i in range(3)]).json()["added"]
        == 3
    )
    assert (
        upload(client, 1, [make_image(tmp_path / f"b/{i}.png", seed=10 + i) for i in range(2)]).json()[
            "added"
        ]
        == 2
    )
    job = client.post("/api/projects/1/curation/analyze", json={}).json()
    assert wait_job(client, 1, job["id"])["status"] == "done"
    tasks = client.get("/api/projects/1/tasks").json()["tasks"]
    first, second = tasks[0]["id"], tasks[1]["id"]
    sizes = {t["id"]: t["images"] for t in tasks}
    whole = client.get("/api/projects/1/curation").json()
    assert whole["totals"]["active"] == 5
    for task in (first, second):
        scoped = client.get("/api/projects/1/curation", params={"task": task}).json()
        assert scoped["totals"]["active"] == sizes[task]
        assert sum(scoped["histograms"]["brightness"]["counts"]) == sizes[task]
        dists = client.get("/api/projects/1/curation/distributions", params={"task": task}).json()
        assert dists["without_annotations"] == sizes[task]
        assert (
            client.get("/api/projects/1/curation/suggested", params={"task": task, "count": True}).status_code
            == 200
        )
        tried = {"task": task, "dark": 255, "bright": 255}
        assert client.get("/api/projects/1/curation/limit-counts", params=tried).json()["dark"] == sizes[task]
    missing = client.get("/api/projects/1/curation", params={"task": 99})
    assert missing.status_code == 404 and missing.json()["code"] == "task_not_found"


@pytest.mark.parametrize(
    "body",
    ['{"min_side": NaN}', '{"min_side": -5}', '{"phash_distance": 99.5}', '{"blur_relative": Infinity}'],
)
def test_bad_thresholds_are_refused(tmp_path, body):
    client, _ = make_client(tmp_path)
    pid = create_project(client, "A")
    url = f"/api/projects/{pid}/curation/thresholds"
    response = client.put(url, content=body, headers={"content-type": "application/json"})
    assert response.status_code == 400, response.text
    assert client.get(f"/api/projects/{pid}/curation").status_code == 200
    assert client.put(url, json={"min_side": 100}).json()["thresholds"]["min_side"] == 100


def test_saved_bad_thresholds_fall_back_to_defaults(tmp_path):
    (tmp_path / "curation.json").write_text('{"thresholds": {"min_side": NaN, "dark": 50, "x": 1}}')
    loaded = curation_record.load_thresholds(tmp_path)
    assert loaded.min_side == curation_record.Thresholds().min_side and loaded.dark == 50.0


def test_reset_makes_duplicates_not_analysed(tmp_path):
    client, state = make_client(tmp_path)
    pid = create_project(client, "A")
    upload(client, pid, [make_image(tmp_path / f"{k}.png", seed=k, fmt="PNG") for k in range(2)])
    path = curation_record.curation_path(state.store.dir(pid))
    path.write_text(json.dumps({"duplicate_of": {}, "thresholds": {"dark": 50}}))
    assert client.delete(f"/api/projects/{pid}/curation").status_code == 200
    assert json.loads(path.read_text()) == {"format_version": FORMAT_VERSION, "thresholds": {"dark": 50}}


def test_reanalysing_queued_again_by_a_restart_skips_the_images_measured_since_it_was_asked(tmp_path):
    """#3437: the time Reanalisar was asked is kept in the job, so a restart that queues it again goes on."""
    client, state = setup_project(tmp_path)
    first = client.post("/api/projects/1/curation/analyze", json={"recompute": True}).json()
    assert first["params"]["recompute"] is True and first["params"]["since"]
    assert wait_job(client, 1, first["id"])["result"]["measured"] == 2
    curation_api.restore_analyze(
        state, {"project_id": 1, "params": {"recompute": True, "since": "2000-01-01"}}
    )
    (cut,) = [j for j in state.jobs.list(1) if j.kind == "analyze" and j.id != first["id"]]
    assert wait_job(client, 1, cut.id)["result"]["measured"] == 0  # both were measured after it was asked
    again = client.post("/api/projects/1/curation/analyze", json={"recompute": True}).json()
    assert wait_job(client, 1, again["id"])["result"]["measured"] == 2  # asked anew: every image


def test_summary_sends_the_range_of_every_limit_with_the_thresholds(tmp_path):
    client, _ = setup_project(tmp_path)
    summary = client.get("/api/projects/1/curation").json()
    assert summary["limit_ranges"]["blur_relative"] == {"min": 0, "max": 1, "step": 0.05, "whole": False}
    assert set(summary["limit_ranges"]) >= set(summary["thresholds"])
    over = client.get("/api/projects/1/curation/limit-counts", params={"blur_relative": 1.3})
    assert over.status_code == 400  # the form no longer sends it: it marks the field instead


def test_the_charts_of_the_pairs_of_near_duplicates_come_apart(tmp_path):
    """#4124: the panel of the near duplicates reads the distances of its pairs, not in the summary."""
    client, _ = setup_project(tmp_path)
    job = client.post("/api/projects/1/curation/analyze", json={}).json()
    assert wait_job(client, 1, job["id"])["status"] == "done"
    charts = client.get("/api/projects/1/curation/pair-histograms").json()
    assert len(charts["phash"]["counts"]) == len(charts["phash"]["edges"]) - 1 == 11
    assert charts["embedding"] == {"edges": [], "counts": []}  # no similarity map
    summary = client.get("/api/projects/1/curation").json()
    assert {"short_side", "aspect"} <= set(
        summary["histograms"]
    )  # the small and odd-shaped checks have charts


def test_the_leaks_tile_reads_the_groups_of_near_copies_of_the_latest_version(tmp_path):
    client, state, ids = setup(tmp_path, task="classification", with_labels=False)
    assert client.get("/api/projects/1/curation/leaks").json()["version"] is None
    save_annotations(
        state.store.dir(1),
        AnnotationSet(Task("classification"), ["cat"], {i: [Label("cat")] for i in ids}, {}),
    )
    state.manifest(1).update({i: {"phash": "0" * 16} for i in ids})
    assert (
        client.post(
            "/api/projects/1/datasets", json={"split": {"train": 34, "val": 33, "test": 33}}
        ).status_code
        == 200
    )
    shown = client.get("/api/projects/1/curation/leaks").json()
    assert shown["version"] == 1 and shown["checked"] is True
    assert shown["groups_total"] == 1 and shown["images_total"] == 3


def test_the_groups_of_near_duplicates_come_a_page_at_a_time_with_the_role_of_each_image(tmp_path):
    """#3982: each image of a group says its part in the latest split version, else its annotation state."""
    client, state, (first, second, alone) = duplicate_project(tmp_path)
    page = client.get("/api/projects/1/curation/duplicates").json()
    assert (page["groups_total"], page["images_total"], page["copies_total"]) == (1, 2, 1)
    (group,) = page["groups"]
    assert group["images"][0]["id"] == group["kept"]
    assert {x["id"]: x["role"] for x in group["images"]} == {first: "unlabeled", second: "unlabeled"}
    assert client.get("/api/projects/1/curation/duplicates?offset=1").json()["groups"] == []
    save_annotations(
        state.store.dir(1),
        AnnotationSet(
            Task("detection"),
            ["cat"],
            {i: [Label("cat", bbox=[0, 0, 0.5, 0.5])] for i in (first, second, alone)},
            {},
        ),
    )
    split = {"train": 50, "val": 0, "test": 50}
    made = client.post("/api/projects/1/datasets", json={"split": split})
    assert made.status_code == 200, made.text
    roles = {
        x["role"] for x in client.get("/api/projects/1/curation/duplicates").json()["groups"][0]["images"]
    }
    assert roles <= {"train", "val", "test"}


def test_the_copies_of_every_group_of_near_duplicates_leave_out_the_image_each_keeps(tmp_path):
    """#3982: Select the copies of every group."""
    client, _, (first, second, _alone) = duplicate_project(tmp_path)
    kept = client.get("/api/projects/1/curation/duplicates").json()["groups"][0]["kept"]
    assert client.get("/api/projects/1/curation/duplicates/copies").json() == {
        "ids": [second if kept == first else first]
    }
