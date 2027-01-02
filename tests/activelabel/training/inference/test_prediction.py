import json
import textwrap
import threading
from dataclasses import replace
from functools import partial

import numpy as np
import pytest
from api_client import make_client, upload
from sample_images import make_image
from training_fakes import FAKE_PREDICT, FakeEnv, tmp_dirs, wait_for
from worker_loader import load_worker

from activelabel.annotations import review
from activelabel.core import constants
from activelabel.datasets.options import DatasetOptions
from activelabel.datasets.splitter import plan_split
from activelabel.fiftyone_bridge.sessions import select_images
from activelabel.jobs.jobs import Job, Progress
from activelabel.labels.model import AnnotationSet, Label, load_annotations, save_annotations
from activelabel.labels.tasks import Task
from activelabel.preannotate import run as preannotate
from activelabel.preannotate import signals
from activelabel.training.catalog.public_models import get_public
from activelabel.training.environment import weights_cache
from activelabel.training.environment.processes import RunnerError
from activelabel.training.inference import prediction
from activelabel.training.inference.prediction import Predictor
from activelabel.training.models.store import ModelNotFound, ModelStore
from activelabel.training.runs import store as runs
from activelabel.training.runs.config import RunConfig
from activelabel.training.runs.runner import TrainingRunner
from activelabel.training.runs.store import RunStore
from activelabel.workspace.tasks_store import TaskStore


@pytest.fixture
def pre(setup, tmp_path):
    """Project with 20 images: 6 without labels; a finished run saved as model m1."""
    client, state, runner = setup
    (tmp_path / "predict.py").write_text(FAKE_PREDICT)
    project_dir = state.store.dir(1)
    annotations = load_annotations(project_dir)
    ids = sorted(annotations.images)
    for image_id in ids[:6]:
        del annotations.images[image_id]
    save_annotations(project_dir, annotations)
    store = RunStore(project_dir)
    n = store.create(RunConfig(dataset=1, model="resnet18", params={"epochs": 2}, metric="accuracy"))[
        "number"
    ]
    runner.enqueue(1, n)
    wait_for(lambda: store.get(n)["status"] == "done")
    assert client.post("/api/projects/1/models", json={"run": n}).status_code == 200
    return client, state, runner, ids[:6]


def worker_module():
    return load_worker("predict_labels")


def test_worker_label_conversion():
    w = worker_module()
    assert w.classification_labels([0.1, 0.7, 0.2], ["a", "b", "c"], 0.5, "m1") == [
        {"label": "b", "score": 0.7, "model": "m1"}
    ]
    assert w.classification_labels([0.4, 0.35, 0.25], ["a", "b", "c"], 0.5, "m1") == []
    out = w.detection_labels(
        [[10, 20, 60, 120], [0, 0, 5, 5], [90, 90, 300, 300]],
        [1, 2, 0],
        [0.9, 0.2, 0.99],
        200,
        100,
        ["car", "person"],
        0.5,
        "m2",
    )
    assert out == [
        {"label": "car", "bbox": [0.05, 0.2, 0.25, 0.8], "score": 0.9, "model": "m2"}
    ]  # clamped to the image
    kp = w.detection_labels(
        [[0, 0, 100, 100]], [1], [0.8], 100, 100, ["p"], 0.5, "m1", keypoints=[[[50, 50, 1], [10, 10, 0]]]
    )
    assert kp[0]["keypoints"] == [[0.5, 0.5, 2], [0, 0, 0]]  # a hidden point is [0, 0, 0], as in COCO


def test_rules_never_overwrite_people(pre):
    _, state, _, empty = pre
    project_dir, project = state.store.dir(1), state.project(1)
    task_id = TaskStore(project_dir).load()[0].id
    assert sorted(preannotate.targets(project_dir, task_id, "unlabeled")) == sorted(empty)
    assert preannotate.targets(project_dir, task_id, "unreviewed") == []
    labelled = sorted(load_annotations(project_dir).images)[0]
    predicted = {i: [Label("a", score=0.8, model="m1")] for i in empty[:4]}
    predicted[labelled] = [Label("b", score=0.99, model="m1")]  # a person's image: left alone
    predicted[empty[4]] = []  # the model found nothing
    predicted[empty[5]] = [Label("zebra", score=0.9, model="m1")]  # a class the project does not have
    counts = preannotate.apply_predictions(project_dir, project, predicted, "unlabeled")
    assert counts == {
        "images": 4,
        "objects": 4,
        "skipped": 1,
        "empty": 2,
        "dropped_class": 1,
        "dropped_unchosen": 0,
        "dropped_geometry": 0,
        "kept_reviewed": 0,
        "replaced": 0,
    }
    images = load_annotations(project_dir).images
    assert images[labelled][0].score is None and empty[4] not in images and empty[5] not in images
    assert images[empty[0]][0].as_dict() == {"label": "a", "score": 0.8, "model": "m1"}
    assert sorted(preannotate.targets(project_dir, task_id, "unreviewed")) == sorted(empty[:4])
    counts_by_task = preannotate.task_counts(project_dir)[0]
    assert (counts_by_task["unlabeled"], counts_by_task["unreviewed"], counts_by_task["models"]) == (
        2,
        4,
        ["m1"],
    )
    # a dataset version ignores pre-annotations: those images count as unlabelled
    plan = plan_split(project_dir, project, DatasetOptions())
    used = {i for part in plan.parts.values() for i in part}
    assert not used & set(empty[:4])
    # review scope for FiftyOne / CVAT, then accept
    assert sorted(select_images(state.manifest(1), "preannotated")) == sorted(empty[:4])
    assert review.accept_preannotations(state.store, 1, empty[:2]).images == 2
    accepted = load_annotations(project_dir).images[empty[0]][0].as_dict()
    assert accepted == {"label": "a", "source": "accepted_batch"}  # a batch, not checked yet (#4072)
    assert sorted(preannotate.unreviewed_images(project_dir)) == sorted(empty[2:4])
    # redoing unreviewed images replaces only pre-annotations
    redo = {empty[2]: [Label("b", score=0.7, model="m2")], empty[0]: [Label("b", score=0.7, model="m2")]}
    assert preannotate.apply_predictions(project_dir, project, redo, "unreviewed")["skipped"] == 1
    assert load_annotations(project_dir).images[empty[2]][0].model == "m2"
    with pytest.raises(ValueError, match="images must be"):
        preannotate.targets(project_dir, task_id, "everything")
    with pytest.raises(ValueError, match="task does not exist"):
        preannotate.targets(project_dir, 99, "unlabeled")


def test_preannotate_end_to_end(pre):
    client, state, runner, empty = pre
    overview = client.get("/api/projects/1/preannotations").json()
    assert overview["models"][0]["number"] == 1 and overview["models"][0]["supported"]
    assert overview["tasks"][0]["unlabeled"] == 6 and overview["runs"] == []
    task_id = overview["tasks"][0]["id"]
    resp = client.post(
        "/api/projects/1/preannotations", json={"model": 1, "task": task_id, "options": {"confidence": 0.4}}
    )
    assert resp.status_code == 200, resp.text
    n = resp.json()["number"]
    run = wait_for(
        lambda: (
            (r := client.get("/api/projects/1/preannotations").json()["runs"][0])["status"] == "done" and r
        )
    )
    assert (
        run["counts"]
        == {
            "images": 5,
            "objects": 5,
            "skipped": 0,
            "empty": 1,
            "dropped_class": 0,
            "dropped_unchosen": 0,
            "dropped_geometry": 0,
            "kept_reviewed": 0,
            "replaced": 0,
            "unreadable": 0,
            "at_limit": 0,
            "max_detections": None,
            "removed_classes": [],
        }
        and run["done"] == 6
    )
    assert run["model_label"] == "ResNet 18" and run["scope"] == "unlabeled" and run["threshold"] == 0.4
    spec = json.loads((state.store.dir(1) / "models" / "m1" / "predict_spec.json").read_text())
    assert spec["model"] == "m1" and spec["classes"] == ["a", "b"] and spec["worker"] == "fake_worker"
    assert sorted(i["id"] for i in spec["items"]) == sorted(empty) and spec["threshold"] == 0.4
    assert spec["device"] == "auto"  # the device of the pre-annotation run reaches the process
    assert "torch" in runner.environment.ensured[-1]
    assert (state.store.dir(1) / "preannotations" / f"p{n}.log").exists()
    wait_for(lambda: tmp_dirs(runner) == [])  # removed right after the status is written
    tasks = client.get("/api/projects/1/preannotations").json()["tasks"][0]
    assert (tasks["unlabeled"], tasks["unreviewed"]) == (1, 5)
    # nothing left to do for unlabeled images but one: the model found nothing there
    again = client.post(
        "/api/projects/1/preannotations",
        json={"model": 1, "task": task_id, "scope": "unreviewed", "options": {"confidence": 0.99}},
    )
    failed = wait_for(
        lambda: (
            (r := client.get("/api/projects/1/preannotations").json()["runs"][0])["number"]
            == again.json()["number"]
            and r["status"] == "failed"
            and r
        )
    )
    assert failed["error"] == "too strict"
    assert (
        client.get("/api/projects/1/preannotations").json()["tasks"][0]["unreviewed"] == 5
    )  # nothing written
    accepted = client.post("/api/projects/1/preannotations/accept", json={"task": task_id}).json()
    assert accepted["images"] == 5 and accepted["backup"].endswith(".review.bak.json")
    assert client.get("/api/projects/1/preannotations").json()["tasks"][0]["unreviewed"] == 0


def test_api_validation_and_cancel(pre):
    client, state, runner, _ = pre
    task_id = client.get("/api/projects/1/preannotations").json()["tasks"][0]["id"]
    post = lambda **b: client.post("/api/projects/1/preannotations", json={"model": 1, "task": task_id, **b})  # noqa: E731
    assert post(model=9).status_code == 404
    assert (
        post(options={"confidence": 0}).status_code == 400
        and post(options={"confidence": 1}).status_code == 400
    )
    assert post(scope="all").status_code == 400
    assert post(scope="unreviewed").json()["detail"] == "No image of this task matches this choice."
    assert client.post("/api/projects/1/preannotations", json={"model": 1, "task": 99}).status_code == 404
    assert client.post("/api/projects/1/preannotations/5/cancel").status_code == 404
    store = preannotate.PreannotationStore(state.store.dir(1))
    queued = store.create(model=1, task=task_id, scope="unlabeled", threshold=0.5)
    assert (
        client.post(f"/api/projects/1/preannotations/{queued['number']}/cancel").json()["status"]
        == "cancelled"
    )
    store.update(queued["number"], status="running")
    runner.recover()
    assert (
        store.get(queued["number"])["status"] == "failed"
        and store.get(queued["number"])["error"] == "interrupted"
    )


def _job_of(state, number):
    """The job record of a pre-annotation run."""
    jobs = [j for j in state.job_records() if j["kind"] == "preannotate"]
    return next(j for j in jobs if j["params"].get("number") == number)


def test_a_cancelled_run_keeps_the_predictions_it_made(pre):
    """#1810: the labels are written in chunks, and a cancel writes the chunk that was waiting."""
    client, state, runner, empty = pre
    task_id = client.get("/api/projects/1/preannotations").json()["tasks"][0]["id"]
    store = preannotate.PreannotationStore(state.store.dir(1))
    n = store.create(model=1, task=task_id, scope="unlabeled", threshold=0.5, device="slow")["number"]
    runner.enqueue_preannotation(1, n)
    wait_for(lambda: store.get(n).get("done") == 1)  # the fake model made one prediction, then waits
    runner.cancel_preannotation(1, n)
    run = store.get(n)
    assert run["status"] == "cancelled" and run["counts"]["empty"] == 1  # the first image: nothing found
    assert run["counts"]["images"] == 0 and run["counts"]["max_detections"] is None
    # #3098: the job ends canceled too, so Activity does not list the run as done
    assert wait_for(lambda: _job_of(state, n)["status"] == "cancelled")


def test_a_stopped_run_continues_with_the_same_number_on_the_images_left(pre):
    """#3560: Continue queues the same run; it skips the image it wrote and its counts add up."""
    client, state, runner, empty = pre
    task_id = client.get("/api/projects/1/preannotations").json()["tasks"][0]["id"]
    store = preannotate.PreannotationStore(state.store.dir(1))
    n = store.create(
        model=1, task=task_id, scope="unlabeled", threshold=0.5, device="slow", total=len(empty)
    )["number"]
    runner.enqueue_preannotation(1, n)
    wait_for(lambda: store.get(n).get("done") == 1)
    runner.cancel_preannotation(1, n)
    listed = client.get("/api/projects/1/preannotations?runs_only=true").json()["runs"][0]
    assert listed["status"] == "cancelled" and listed["left"] == len(empty) - 1
    store.update(n, device="auto")  # the fake model stops being slow
    answer = client.post(f"/api/projects/1/preannotations/{n}/resume")
    assert answer.status_code == 200 and answer.json()["status"] == "queued"
    run = wait_for(lambda: (r := store.get(n))["status"] == "done" and r)
    spec = json.loads((state.store.dir(1) / "models" / "m1" / "predict_spec.json").read_text())
    assert len(spec["items"]) == len(empty) - 1  # the image of the first attempt is not predicted again
    assert run["done"] == run["total"] == len(empty)
    assert run["counts"]["images"] + run["counts"]["empty"] == len(empty)
    assert [r["from"] for r in run["resumes"]] == [1] and "left" not in client.get(
        "/api/projects/1/preannotations?runs_only=true"
    ).json()["runs"][0]
    again = client.post(f"/api/projects/1/preannotations/{n}/resume")
    assert again.status_code == 409 and again.json()["code"] == "preannotation_not_resumable"
    # #4523: it died after its last chunk, before it said done: continued, it ends done with the same counts
    store.update(n, status="failed", error="interrupted", error_code="server_restarted")
    assert client.post(f"/api/projects/1/preannotations/{n}/resume").status_code == 200
    last = wait_for(lambda: (r := store.get(n))["status"] in ("done", "failed") and r)
    assert (last["status"], last["error_code"], last["counts"]) == ("done", "", run["counts"])


def test_a_paused_run_says_paused_and_continues_from_the_activity(pre):
    """#3435: Pause from the Activity stops the run with its predictions; Resume goes on in the same run."""
    client, state, runner, empty = pre
    task_id = client.get("/api/projects/1/preannotations").json()["tasks"][0]["id"]
    store = preannotate.PreannotationStore(state.store.dir(1))
    n = store.create(
        model=1, task=task_id, scope="unlabeled", threshold=0.5, device="slow", total=len(empty)
    )["number"]
    runner.enqueue_preannotation(1, n)
    wait_for(lambda: store.get(n).get("done") == 1)
    job_id = next(j.id for j in runner._jobs.list(1) if j.kind == "preannotate")
    assert client.post(f"/api/jobs/{job_id}/pause").status_code == 200
    run = store.get(n)
    assert run["status"] == "cancelled" and run["paused"] is True and run["counts"]["empty"] == 1
    job = wait_for(lambda: (j := _job_of(state, n))["status"] == "cancelled" and j)
    assert job["params"]["paused"] is True
    again = client.post(f"/api/projects/1/preannotations/{n}/pause")
    assert again.status_code == 409 and again.json()["code"] == "preannotation_not_pausable"
    store.update(n, device="auto")
    assert client.post(f"/api/projects/1/preannotations/{n}/resume").status_code == 200
    run = wait_for(lambda: (r := store.get(n))["status"] == "done" and r)
    assert run["paused"] is False and run["done"] == len(empty)
    assert not any(j["params"].get("paused") for j in state.job_records() if j["kind"] == "preannotate")
    assert client.post("/api/jobs/nope/pause").json()["code"] == "activity_not_found"
    other = runner._jobs.submit(1, "analyze", lambda progress: {})
    assert client.post(f"/api/jobs/{other.id}/pause").json()["code"] == "job_not_pausable"


def test_review_fixes(pre):
    """Regressions found in review: empty reviews, deleted images, project type, duplicates, counts."""
    client, state, runner, empty = pre
    project_dir, project = state.store.dir(1), state.project(1)
    task_id = TaskStore(project_dir).load()[0].id
    # an image listed with no objects was reviewed as empty: annotated on every screen (#2720), so "unlabeled"
    # neither counts nor fills it, and a suggestion never replaces that review
    annotations = load_annotations(project_dir)
    annotations.images[empty[0]] = []
    save_annotations(project_dir, annotations)
    assert empty[0] not in preannotate.targets(project_dir, task_id, "unlabeled")
    assert preannotate.task_counts(project_dir)[0]["unlabeled"] == len(empty) - 1
    counts = preannotate.apply_predictions(
        project_dir, project, {empty[0]: [Label("a", score=0.9, model="m1")]}, "unlabeled"
    )
    assert counts["skipped"] == 1 and load_annotations(project_dir).images[empty[0]] == []
    # an image deleted while the run went is skipped
    state.manifest(1).delete([empty[1]])
    counts = preannotate.apply_predictions(
        project_dir, project, {empty[1]: [Label("a", score=0.9, model="m1")]}, "unlabeled"
    )
    assert counts["skipped"] == 1 and empty[1] not in load_annotations(project_dir).images
    # counts: reviewed images apart from images waiting for review
    preannotate.apply_predictions(
        project_dir, project, {empty[2]: [Label("b", score=0.8, model="m1")]}, "unlabeled"
    )
    overview = client.get("/api/projects/1").json()["counts"]
    # annotated: a person's label or an empty review (#2720); the empty one is among the 15
    assert (overview["preannotated"], overview["annotated"], overview["empty"]) == (1, 15, 1)
    summary = client.get("/api/projects/1/annotations").json()
    assert (summary["images_preannotated"], summary["images_annotated"], summary["images_empty"]) == (
        1,
        14,  # the summary of the labels counts the images that have labels; the empty review is apart
        1,
    )
    # one active run per task and scope
    store = preannotate.PreannotationStore(project_dir)
    store.create(model=1, task=task_id, scope="unlabeled", threshold=0.5, status="running")
    again = client.post("/api/projects/1/preannotations", json={"model": 1, "task": task_id})
    assert again.status_code == 409
    # a model of another project type is not offered
    state.store.update(1, task="detection")
    model = client.get("/api/projects/1/preannotations").json()["models"][0]
    assert model["supported"] is False
    resp = client.post(
        "/api/projects/1/preannotations", json={"model": 1, "task": task_id, "scope": "unreviewed"}
    )
    assert resp.status_code == 400 and "does not use" in resp.json()["detail"]


def test_no_readable_image_fails_readably(pre):
    client, state, runner, empty = pre
    manifest = state.manifest(1)
    records = manifest.load()
    for image_id in empty:  # the files of every image waiting for pre-annotation are gone
        manifest.file_path(records[image_id]).unlink()
    task_id = client.get("/api/projects/1/preannotations").json()["tasks"][0]["id"]
    resp = client.post("/api/projects/1/preannotations", json={"model": 1, "task": task_id})
    assert resp.status_code == 200, resp.text
    failed = wait_for(
        lambda: (
            (r := client.get("/api/projects/1/preannotations").json()["runs"][0])["status"] == "failed" and r
        )
    )
    assert failed["error"] == "None of the images of this task could be read."
    assert (
        failed["error_code"] == "preannotation_images_unreadable"
    )  # the history says it in the page's language
    wait_for(lambda: not runner.has_active(1))
    assert runner._pre_jobs == {} and tmp_dirs(runner) == []


def test_masks_become_polygon_labels():
    w = worker_module()
    mask = np.zeros((40, 80), dtype=bool)
    mask[10:30, 10:30] = True  # region 1
    mask[5:35, 50:75] = True  # region 2
    mask[0, 79] = True  # a speck: noise
    encoded = w.encode_mask(mask)
    assert (preannotate.decode_mask(encoded) == mask).all()
    assert (preannotate.decode_mask(w.encode_mask(~mask)) == ~mask).all()
    rings = preannotate.mask_polygons(mask)
    assert len(rings) == 2 and all(len(r) >= 4 for r in rings)
    xs = sorted(p[0] for p in rings[0] + rings[1])
    assert xs[0] == pytest.approx(10 / 80) and xs[-1] == pytest.approx(75 / 80)  # pixel edges (#879)

    instance = w.detection_labels([[10, 5, 75, 35]], [1], [0.9], 80, 40, ["a"], 0.5, "m1", None, [mask])
    (one,) = preannotate.mask_labels(instance)
    assert one.label == "a" and one.score == 0.9 and len(one.polygons) == 2 and len(one.bbox) == 4
    assert one.bbox[0] == pytest.approx(10 / 80) and one.bbox[2] == pytest.approx(65 / 80)

    classes_map = np.where(mask, 1, 0)
    semantic = w.semantic_labels(classes_map, np.full(mask.shape, 0.8), ["a", "b"], 0.5, "m2")
    assert [x["label"] for x in semantic] == ["a"] and semantic[0]["score"] == 0.8
    assert w.semantic_labels(classes_map, np.full(mask.shape, 0.3), ["a"], 0.5, "m2") == []
    objects = preannotate.mask_labels(semantic)
    assert len(objects) == 2 and all(len(o.polygons) == 1 and o.bbox for o in objects)  # one per region
    assert preannotate.mask_labels([{"label": "a", "mask": w.encode_mask(np.zeros((9, 9), bool))}]) == []
    with pytest.raises(ValueError):
        preannotate.decode_mask({"size": [3, 3], "counts": [0, 4]})
    assert set(preannotate.KINDS) >= {"instance", "semantic"}
    assert preannotate.fits("semantic", Task.SEGMENTATION) and preannotate.fits("instance", Task.SEGMENTATION)


def test_only_current_classes_and_the_task_shape_are_written(pre):
    client, state, runner, empty = pre
    project_dir, project = state.store.dir(1), state.project(1)
    annotations = load_annotations(project_dir)
    annotations.classes = [*annotations.classes, "old"]  # a class the project no longer has
    save_annotations(project_dir, annotations)
    box = Label("a", bbox=[0.1, 0.1, 0.2, 0.2], score=0.9, model="m1")  # a box is not a classification
    counts = preannotate.apply_predictions(
        project_dir,
        project,
        {empty[0]: [Label("old", score=0.9, model="m1"), Label("a", score=0.9, model="m1")], empty[1]: [box]},
        "unlabeled",
    )
    assert counts["objects"] == 2 and counts["dropped_class"] == 1 and counts["dropped_geometry"] == 0
    detection = replace(project, task=Task.DETECTION)
    bare = Label("a", score=0.9, model="m1")  # no box
    counts = preannotate.apply_predictions(project_dir, detection, {empty[2]: [bare, box]}, "unlabeled")
    assert counts["objects"] == 1 and counts["dropped_geometry"] == 1
    assert [lb.label for lb in load_annotations(project_dir).images[empty[0]]] == ["a"]


def _export_then_remove_a_class(state, original, *args, **kwargs):
    """``_run_export`` after which a class of the project is removed, while the model ran."""
    original(*args, **kwargs)
    state.store.update(1, classes=["a"])


def test_nothing_is_written_when_the_project_changed_during_the_run(pre, monkeypatch):
    client, state, runner, empty = pre
    task_id = TaskStore(state.store.dir(1)).load()[0].id
    monkeypatch.setattr(
        runner, "_run_export", partial(_export_then_remove_a_class, state, runner._run_export)
    )
    resp = client.post(
        "/api/projects/1/preannotations", json={"model": 1, "task": task_id, "options": {"confidence": 0.4}}
    )
    run = wait_for(
        lambda: (
            (r := client.get("/api/projects/1/preannotations").json()["runs"][0])["number"]
            == resp.json()["number"]
            and r["status"] in ("done", "failed")
            and r
        )
    )
    assert run["status"] == "failed" and "nothing was written" in run["error"]
    assert run["error_code"] == "preannotation_project_changed"
    assert not [i for i in load_annotations(state.store.dir(1)).images if i in empty]
    # #3098: the job fails too, with the text of the run
    job = wait_for(lambda: (j := _job_of(state, run["number"]))["status"] == "failed" and j)
    assert "nothing was written" in job["error"]


def _finished(client, number):
    return wait_for(
        lambda: (
            (r := client.get("/api/projects/1/preannotations").json()["runs"][0])["number"] == number
            and r["status"] in ("done", "failed")
            and r
        )
    )


def test_classes_the_project_lost_are_reported_or_refuse_the_run(pre):
    client, state, runner, empty = pre
    task_id = TaskStore(state.store.dir(1)).load()[0].id
    body = {"model": 1, "task": task_id, "options": {"confidence": 0.4}}
    state.store.update(1, classes=["a"])  # the model also knows "b"
    run = _finished(client, client.post("/api/projects/1/preannotations", json=body).json()["number"])
    assert run["status"] == "done" and run["counts"]["removed_classes"] == ["b"]
    state.store.update(1, classes=["c"])  # nothing of the model is left
    body["scope"] = "unreviewed"
    run = _finished(client, client.post("/api/projects/1/preannotations", json=body).json()["number"])
    assert run["status"] == "failed" and "None of the classes of this model" in run["error"]
    assert (run["error_code"], run["error_params"]) == (
        "preannotation_no_shared_classes",
        {"classes": "a, b"},
    )


def test_preannotation_errors_have_codes_and_accept_of_an_unknown_task_is_404(pre):
    client, state, runner, empty = pre
    unknown = client.post("/api/projects/1/preannotations/accept", json={"task": 99})
    assert unknown.status_code == 404 and unknown.json()["code"] == "task_not_found"
    task_id = TaskStore(state.store.dir(1)).load()[0].id
    base = {"model": 1, "task": task_id}
    assert (
        client.post("/api/projects/1/preannotations", json={**base, "options": {"confidence": 2}}).json()[
            "code"
        ]
        == "option_range"
    )
    assert (
        client.post("/api/projects/1/preannotations", json={**base, "model": 9}).json()["code"]
        == "model_not_found"
    )
    wrong = client.post("/api/projects/1/preannotations", json={**base, "scope": "everything"})
    assert wrong.status_code == 400 and wrong.json()["code"] == "scope_invalid"
    assert client.post("/api/projects/1/preannotations/9/cancel").json()["code"] == "preannotation_not_found"


def test_status_constants_are_shared():
    assert preannotate.QUEUED is constants.QUEUED
    assert runs.RUNNING is constants.RUNNING and runs.STATUSES == (
        constants.QUEUED,
        constants.RUNNING,
        constants.DONE,
        constants.FAILED,
        constants.CANCELLED,
    )


def test_the_settings_of_a_run_are_stored_sent_and_only_the_chosen_classes_written(pre):
    client, state, runner, empty = pre
    model = client.get("/api/projects/1/preannotations").json()["models"][0]
    assert model["classes"] == [{"name": "a", "in_project": True}, {"name": "b", "in_project": True}]
    assert [o["name"] for o in model["options"]] == ["confidence", "tta", "margin"]
    task_id = client.get("/api/projects/1/preannotations").json()["tasks"][0]["id"]
    body = {"model": 1, "task": task_id, "classes": ["b"], "options": {"confidence": 0.3, "margin": 0.1}}
    resp = client.post("/api/projects/1/preannotations", json=body)
    assert resp.status_code == 200, resp.text
    assert resp.json()["options"] == {"confidence": 0.3, "tta": False, "margin": 0.1}
    assert resp.json()["classes"] == ["b"]
    assert resp.json()["threshold"] == 0.3
    run = wait_for(
        lambda: (
            (r := client.get("/api/projects/1/preannotations").json()["runs"][0])["status"] == "done" and r
        )
    )
    spec = json.loads((state.store.dir(1) / "models" / "m1" / "predict_spec.json").read_text())
    assert spec["keep"] == ["b"] and spec["options"] == {"confidence": 0.3, "tta": False, "margin": 0.1}
    assert "flip_pairs" not in spec  # only a keypoint model needs them
    # the fake model answers "a" anyway: ActiveLabel drops it too, nothing is written
    assert run["counts"]["dropped_unchosen"] == 5 and run["counts"]["images"] == 0
    assert client.get("/api/projects/1/preannotations").json()["tasks"][0]["unreviewed"] == 0


@pytest.mark.parametrize(
    ("extra", "code"),
    [
        ({"classes": []}, "no_class_selected"),
        ({"classes": ["zzz"]}, "class_not_in_model"),
        ({"options": {"nms_iou": 0.5}}, "option_unknown"),
        ({"options": {"confidence": 1.5}}, "option_range"),
    ],
)
def test_wrong_settings_are_refused_with_a_code(pre, extra, code):
    client, state, runner, empty = pre
    task_id = client.get("/api/projects/1/preannotations").json()["tasks"][0]["id"]
    resp = client.post("/api/projects/1/preannotations", json={"model": 1, "task": task_id, **extra})
    assert (resp.status_code, resp.json()["code"]) == (400, code)


def test_without_settings_the_defaults_of_the_kind_are_used(pre):
    client, state, runner, empty = pre
    task_id = client.get("/api/projects/1/preannotations").json()["tasks"][0]["id"]
    resp = client.post("/api/projects/1/preannotations", json={"model": 1, "task": task_id})
    assert resp.json()["options"] == {"confidence": 0.25, "tta": False, "margin": 0.0}
    assert resp.json()["classes"] == [
        "a",
        "b",
    ]
    wait_for(lambda: client.get("/api/projects/1/preannotations").json()["runs"][0]["status"] == "done")


def test_a_keypoint_tta_needs_the_left_right_pairs_of_the_project(pre):
    """#325: a flipped left point is a right one; without the pairs the run is refused before it starts."""
    client, state, runner, empty = pre
    card_file = ModelStore(state.store.dir(1)).path(1) / "model.json"
    card = json.loads(card_file.read_text(encoding="utf-8"))
    card_file.write_text(json.dumps({**card, "task_kind": "keypoints", "num_keypoints": 2}), encoding="utf-8")
    state.store.update(1, task="keypoints", keypoint_names=["left", "right"])
    task_id = client.get("/api/projects/1/preannotations").json()["tasks"][0]["id"]
    body = {"model": 1, "task": task_id, "options": {"tta": True}}
    resp = client.post("/api/projects/1/preannotations", json=body)
    assert (resp.status_code, resp.json()["code"]) == (400, "tta_needs_flip_pairs")
    assert client.get("/api/projects/1/preannotations").json()["runs"] == []
    plain = client.post("/api/projects/1/preannotations", json={**body, "options": {"tta": False}})
    assert plain.status_code == 200, plain.text


def test_tiles_are_refused_for_a_classifier(pre):
    """#331: tiles cut a photo for a detector; a classification model asking for them is refused cleanly."""
    client, state, runner, empty = pre
    task_id = client.get("/api/projects/1/preannotations").json()["tasks"][0]["id"]
    body = {"model": 1, "task": task_id, "options": {"tile_size": 640}}
    resp = client.post("/api/projects/1/preannotations", json=body)
    assert (resp.status_code, resp.json()["code"]) == (400, "tiles_kind_unsupported")
    assert client.get("/api/projects/1/preannotations").json()["runs"] == []


def test_a_detector_trained_on_tiles_pre_annotates_on_them_by_default(pre):
    """#331: the tiles of the training are the default of a pre-annotation with the model."""
    client, state, runner, empty = pre
    ModelStore(state.store.dir(1)).update(1, task_kind="detection", tiling={"size": 512, "overlap": 0.1})
    state.store.update(1, task="detection")
    model = client.get("/api/projects/1/preannotations").json()["models"][0]
    options = {o["name"]: o for o in model["options"]}
    assert options["tile_size"]["default"] == 512 and options["tile_size"]["trained"] is True
    assert options["tile_overlap"]["default"] == 0.1 and options["tile_full_image"]["default"] is True
    task_id = client.get("/api/projects/1/preannotations").json()["tasks"][0]["id"]
    resp = client.post("/api/projects/1/preannotations", json={"model": 1, "task": task_id})
    assert resp.status_code == 200, resp.text
    got = resp.json()["options"]
    assert (got["tile_size"], got["tile_overlap"], got["tile_full_image"]) == (512, 0.1, True)
    stored = client.get("/api/projects/1/preannotations").json()["runs"][0]["options"]
    assert stored["tile_size"] == 512  # what the run sends to the worker
    wait_for(
        lambda: client.get("/api/projects/1/preannotations").json()["runs"][0]["status"] in ("done", "failed")
    )


def test_a_keypoint_prediction_spec_carries_the_pairs_of_the_project(pre):
    client, state, runner, _ = pre
    state.store.update(1, keypoint_names=["left", "right", "nose"], keypoint_flip_pairs=[[0, 1]])
    predictor = runner.predictor(1, 1)
    keypoints = replace(predictor, kind="keypoints", project=state.project(1))
    spec = runner.prediction_spec(
        keypoints, predict_items(state), {"confidence": 0.3, "tta": True}, None, "cpu"
    )
    assert spec["flip_pairs"] == [[0, 1]] and spec["options"]["tta"] is True
    state.store.update(1, keypoint_flip_pairs=None)
    keypoints = replace(keypoints, project=state.project(1))
    assert runner.prediction_spec(keypoints, [], {"confidence": 0.3}, None, "cpu")["flip_pairs"] is None


def predict_items(state, count=3):
    manifest = state.manifest(1)
    return [{"id": r.id, "path": str(manifest.file_path(r))} for r in manifest.active()][:count]


def test_predictor_checks_a_saved_model_for_the_project(pre):
    client, state, runner, _ = pre
    predictor = runner.predictor(1, 1)
    assert isinstance(predictor, Predictor) and predictor.kind == "classification"
    assert predictor.card["number"] == 1 and predictor.removed == [] and predictor.public is None
    assert predictor.model.task_kind == "classification" and "torch" in predictor.packages
    assert predictor.folder == ModelStore(state.store.dir(1)).path(1)
    assert predictor.project.id == 1
    with pytest.raises(ModelNotFound):
        runner.predictor(1, 9)


def test_predictor_refuses_a_model_that_does_not_fit_the_project(pre):
    client, state, runner, _ = pre
    project_dir = state.store.dir(1)
    card_file = ModelStore(project_dir).path(1) / "model.json"
    card = json.loads(card_file.read_text(encoding="utf-8"))
    card_file.write_text(json.dumps({**card, "classes": ["x", "y"]}), encoding="utf-8")
    with pytest.raises(RunnerError, match="None of the classes"):
        runner.predictor(1, 1)
    card_file.write_text(json.dumps({**card, "classes": ["a", "y"]}), encoding="utf-8")
    assert runner.predictor(1, 1).removed == ["y"]
    state.store.update(1, task="detection")
    with pytest.raises(RunnerError, match="the project is now"):
        runner.predictor(1, 1)


def test_a_yolo_model_trained_here_predicts_with_the_engine_of_a_yolo_file(pre):
    """A YOLO model trained here pre-annotates and is evaluated: its best.pt runs as an uploaded YOLO file."""
    client, state, runner, _ = pre
    card_file = ModelStore(state.store.dir(1)).path(1) / "model.json"
    card = json.loads(card_file.read_text(encoding="utf-8"))
    card_file.write_text(
        json.dumps({**card, "model": "yolo26n-cls", "classes": ["a", "y"], "resize": "stretch"}),
        encoding="utf-8",
    )
    predictor = runner.predictor(1, 1)
    spec = runner.prediction_spec(predictor, predict_items(state), {"confidence": 0.3}, None, "cpu")
    own = spec["own"]
    assert (
        own["format"] == "ultralytics" and own["path"].endswith("best.pt") and own["task"] == "classification"
    )
    # the photos are fitted as in its training: a stretched model read letterboxed loses objects
    assert own["mapping"] == {"a": "a"} and own["categories"] == [] and own["input"]["resize"] == "stretch"
    assert "checkpoint" not in spec and "public" not in spec
    predictor.card.pop("resize")
    spec = runner.prediction_spec(predictor, predict_items(state), {"confidence": 0.3}, None, "cpu")
    assert spec["own"]["input"]["resize"] == "letterbox"  # a model saved before the policy: Ultralytics' own


def test_the_prediction_spec_is_what_the_worker_reads(pre):
    client, state, runner, _ = pre
    predictor = runner.predictor(1, 1)
    items = predict_items(state)
    spec = runner.prediction_spec(predictor, items, {"confidence": 0.3}, ["a"], "cpu")
    assert spec["task"] == "classification" and spec["classes"] == ["a", "b"] and spec["threshold"] == 0.3
    assert spec["keep"] == ["a"] and spec["items"] == items and spec["device"] == "cpu"
    assert spec["model"] == "m1" and spec["worker"] == "fake_worker" and "logits" not in spec
    assert spec["checkpoint"].endswith("best.pt") and spec["build"]["classes"] == ["a", "b"]
    assert "public" not in spec


def _predict_with_logits(runner, predictor, items, seen, told, log, progress):
    """The job of a check that asks the worker for the logits."""
    runner.predict(
        1, predictor, items, {"confidence": 0.2}, "auto", progress, seen.append, log, told.append, True
    )


def _predict_then_too_strict(runner, predictor, items, seen, log, progress):
    """The job of a check that predicts, then asks for a confidence so high that nothing is left."""
    runner.predict(1, predictor, items, {"confidence": 0.2}, "auto", progress, seen.append, log, print)
    with pytest.raises(RunnerError, match="too strict"):
        runner.predict(1, predictor, items, {"confidence": 0.99}, "auto", progress, seen.append, log, print)


def test_predict_runs_the_worker_and_cleans_its_folder(pre):
    client, state, runner, _ = pre
    predictor = runner.predictor(1, 1)
    items = predict_items(state)
    seen, told = [], []
    log = state.store.dir(1) / "logs" / "predict.log"

    body = partial(_predict_with_logits, runner, predictor, items, seen, told, log)
    job = runner.enqueue_tool(1, "check", body)
    wait_for(lambda: runner.tool_job(job).status == "done")
    predictions = [e for e in seen if e["event"] == "prediction"]
    assert [p["id"] for p in predictions] == [i["id"] for i in items]
    assert all(p["logits"] == [2.0, 0.0] for p in predictions)  # asked for the logits
    assert told == ["train_env_install:torch"] and log.exists()
    spec = json.loads((state.store.dir(1) / "models" / "m1" / "predict_spec.json").read_text())
    assert spec["logits"] is True and spec["threshold"] == 0.2
    assert tmp_dirs(runner) == []


def test_predict_without_logits_and_a_failing_worker_still_clean_up(pre):
    client, state, runner, _ = pre
    predictor = runner.predictor(1, 1)
    items = predict_items(state)
    seen = []
    log = state.store.dir(1) / "logs" / "predict.log"

    body = partial(_predict_then_too_strict, runner, predictor, items, seen, log)
    job = runner.enqueue_tool(1, "check", body)
    wait_for(lambda: runner.tool_job(job).status == "done")
    assert [e for e in seen if e["event"] == "prediction"] and all("logits" not in e for e in seen)
    assert tmp_dirs(runner) == []


# a saved regression model (#712) predicts, per image, the value of each target it is asked for
FAKE_VALUES = textwrap.dedent(
    """
    import json, sys
    from pathlib import Path

    spec = json.loads(Path(sys.argv[1]).read_text())
    Path(spec["checkpoint"]).with_name("values_spec.json").write_text(json.dumps(spec))
    for step, item in enumerate(spec["items"], start=1):
        keep = spec["keep"]
        labels = [
            {"label": c, "value": 10.0 * step + k, "model": spec["model"]}
            for k, c in enumerate(spec["classes"])
            if keep is None or c in keep
        ]
        print(json.dumps({"event": "prediction", "id": item["id"], "labels": labels}), flush=True)
        print(json.dumps({"event": "progress", "step": step, "steps": len(spec["items"])}), flush=True)
    print(json.dumps({"event": "done", "results": {"images": len(spec["items"])}}), flush=True)
    """
)


@pytest.fixture
def values(tmp_path):
    """A regression project (age, h) of 3 images: the first has both values, the second age, the third none.

    Its saved model m1 is a regression model (its files are fakes, the fake predict script reads none).
    """
    client, state = make_client(tmp_path)
    body = {"name": "R", "task": "regression", "classes": ["age", "h"]}
    assert client.post("/api/projects", json=body).status_code == 200
    paths = [make_image(tmp_path / "src" / f"{k}.png", seed=k, fmt="PNG") for k in range(3)]
    assert upload(client, 1, paths).status_code == 200
    ids = [r.id for r in state.manifest(1).all()]
    project_dir = state.store.dir(1)
    images = {ids[0]: [Label("age", value=30.0), Label("h", value=1.7)], ids[1]: [Label("age", value=20.0)]}
    save_annotations(project_dir, AnnotationSet(Task.REGRESSION, ["age", "h"], images, {}))
    folder = ModelStore(project_dir).path(1)
    folder.mkdir(parents=True)
    card = {"number": 1, "model": "reg_resnet18", "task_kind": "regression", "classes": ["age", "h"]}
    (folder / "model.json").write_text(json.dumps({**card, "metric": "rmse", "value": 2.5}))
    config = RunConfig(dataset=1, model="reg_resnet18", metric="rmse")
    (folder / "config.yaml").write_text(config.to_yaml())
    (folder / "best.pt").write_bytes(b"weights")
    (tmp_path / "predict.py").write_text(FAKE_VALUES)
    runner = TrainingRunner(
        tmp_path / "ws",
        state.store.dir,
        lambda: [1],
        environment=FakeEnv(tmp_path / "ws"),
        scripts=lambda kind: tmp_path / "worker.py",
        poll=0.05,
    )
    state.runner = runner
    yield client, state, ids
    runner.shutdown()


def finished(client):
    return wait_for(
        lambda: (
            (r := client.get("/api/projects/1/preannotations").json()["runs"][0])["status"]
            in ("done", "failed")
            and r
        )
    )


def test_a_regression_model_pre_annotates_the_images_without_values(values):
    client, state, ids = values
    overview = client.get("/api/projects/1/preannotations").json()
    (model,) = overview["models"]
    assert model["supported"] and model["options"] == [] and model["suggested_threshold"] is None
    assert [c["name"] for c in model["classes"]] == ["age", "h"]
    started = client.post("/api/projects/1/preannotations", json={"task": 1, "model": 1})
    assert started.status_code == 200, started.text
    assert (started.json()["threshold"], started.json()["options"]) == (None, {})
    run = finished(client)
    assert run["status"] == "done", run
    assert (run["counts"]["images"], run["counts"]["objects"]) == (1, 2)
    spec = json.loads((state.store.dir(1) / "models" / "m1" / "values_spec.json").read_text())
    assert (spec["task"], spec["worker"], spec["threshold"], spec["options"]) == (
        "regression",
        "worker",
        0.0,
        {},
    )
    saved = load_annotations(state.store.dir(1)).images
    assert [lb.as_dict() for lb in saved[ids[2]]] == [
        {"label": "age", "model": "m1", "value": 10.0},
        {"label": "h", "model": "m1", "value": 11.0},
    ]
    assert [lb.as_dict() for lb in saved[ids[1]]] == [{"label": "age", "value": 20.0}]  # a person's image


def test_redoing_values_keeps_what_people_gave(values):
    client, state, ids = values
    project_dir = state.store.dir(1)
    annotations = load_annotations(project_dir)
    annotations.images[ids[1]].append(Label("h", value=1.5, model="m1"))  # waiting: its h is predicted
    save_annotations(project_dir, annotations)
    body = {"task": 1, "model": 1, "scope": "unreviewed", "classes": ["age", "h"]}
    assert client.post("/api/projects/1/preannotations", json=body).status_code == 200
    run = finished(client)
    assert run["status"] == "done" and run["counts"]["kept_reviewed"] == 1, run
    saved = load_annotations(project_dir).images
    assert [lb.as_dict() for lb in saved[ids[1]]] == [
        {"label": "age", "value": 20.0},
        {"label": "h", "model": "m1", "value": 11.0},
    ]


# the fake prediction worker, made to send the summary of its confidence with each image (active learning)
SIGNALS = {"p1": 0.9, "p2": 0.1, "entropy": 0.3}
FAKE_PREDICT_WITH_SIGNALS = FAKE_PREDICT.replace(
    'extra = {"logits": [2.0, 0.0]} if spec.get("logits") else {}', f"extra = {{'signals': {SIGNALS!r}}}"
)


def test_a_finished_run_keeps_the_confidence_of_each_image(pre, tmp_path):
    client, state, runner, empty = pre
    assert FAKE_PREDICT_WITH_SIGNALS != FAKE_PREDICT
    (tmp_path / "predict.py").write_text(FAKE_PREDICT_WITH_SIGNALS)
    task_id = client.get("/api/projects/1/preannotations").json()["tasks"][0]["id"]
    resp = client.post(
        "/api/projects/1/preannotations", json={"model": 1, "task": task_id, "options": {"confidence": 0.4}}
    )
    assert resp.status_code == 200, resp.text
    number = resp.json()["number"]
    run = wait_for(
        lambda: (
            (r := client.get("/api/projects/1/preannotations").json()["runs"][0])["status"] == "done" and r
        )
    )
    kept = signals.load(state.store.dir(1), number)
    assert run["number"] == number and kept is not None
    assert kept["kind"] == "classification" and kept["threshold"] == 0.4
    assert kept["images"] == dict.fromkeys(empty, SIGNALS)  # also the image where the model found nothing


def test_a_run_whose_worker_sends_no_confidence_keeps_no_file(pre):
    client, state, runner, empty = pre
    task_id = client.get("/api/projects/1/preannotations").json()["tasks"][0]["id"]
    resp = client.post(
        "/api/projects/1/preannotations", json={"model": 1, "task": task_id, "options": {"confidence": 0.4}}
    )
    number = resp.json()["number"]
    wait_for(lambda: client.get("/api/projects/1/preannotations").json()["runs"][0]["status"] == "done")
    assert signals.load(state.store.dir(1), number) is None
    assert not signals.path(state.store.dir(1), number).exists()


class _FailingWriter:
    """An event writer whose flush fails."""

    def flush(self):
        raise OSError("disk full")

    def totals(self):
        return {"a": 1}


class _Runs:
    """A run store that notes the last update in ``ended``."""

    def __init__(self, ended):
        self.ended = ended

    def update(self, number, **fields):
        self.ended.update(number=number, **fields)


def test_keep_written_logs_a_flush_that_fails_and_still_ends_the_run(caplog):
    ended = {}

    events = type("Events", (), {"writer": _FailingWriter()})()
    with caplog.at_level("WARNING", logger=prediction.LOG.name):
        prediction._keep_written(_Runs(ended), 3, events, "failed", "boom")
    assert ended["status"] == "failed" and ended["counts"] == {"a": 1} and ended["number"] == 3
    assert any(r.exc_info and "could not be written" in r.getMessage() for r in caplog.records)


def test_a_public_model_says_it_downloads_its_weights_until_the_first_image(tmp_path):
    """The first run of a public model downloads its weights: the run says so until its first image."""
    public = get_public("owlvit_base_patch32")
    assert prediction.weights_pending(None, tmp_path) is False  # a model trained here has its weights
    assert prediction.weights_pending(public, tmp_path) is True
    kept = weights_cache.cache_dir(tmp_path) / "h" / "owl.safetensors"
    kept.parent.mkdir(parents=True)
    kept.write_bytes(b"w")
    weights_cache.remember_model(tmp_path, weights_cache.public_key(public.id))
    assert prediction.weights_pending(public, tmp_path) is False
    store = preannotate.PreannotationStore(tmp_path)
    number = store.create(model=1, task=1, scope="unlabeled", threshold=0.5)["number"]
    store.update(number, message=prediction.WEIGHTS_MESSAGE)
    progress = Progress(Job("j", 1, "preannotate"), threading.Event())
    events = prediction._PredictionEvents(store, number, progress, 3)
    events({"event": "progress", "step": 1, "steps": 3})
    assert store.get(number)["message"] == "" and store.get(number)["done"] == 1


def test_a_canceled_run_that_predicted_an_image_keeps_the_weights_as_downloaded(tmp_path):
    """#3184: the weights are in the cache once the first image is done, also when the run is canceled."""
    public = get_public("owlvit_base_patch32")
    kept = weights_cache.cache_dir(tmp_path) / "h" / "owl.safetensors"
    kept.parent.mkdir(parents=True)
    kept.write_bytes(b"w")
    tmp = tmp_path / "training" / "tmp" / "job"
    tmp.mkdir(parents=True)
    nothing = type("Events", (), {"writer": type("Writer", (), {"totals": lambda self: {}})()})()
    prediction._keep_weights_after_cancel(public, nothing, tmp)
    prediction._keep_weights_after_cancel(None, None, tmp)
    assert prediction.weights_pending(public, tmp_path) is True  # no image done: the download may be partial
    one = type("Events", (), {"writer": type("Writer", (), {"totals": lambda self: {"images": 1}})()})()
    prediction._keep_weights_after_cancel(public, one, tmp)
    assert prediction.weights_pending(public, tmp_path) is False


class _FieldStore:
    """Run store that keeps the fields it is told to update."""

    def __init__(self):
        """Start with no fields."""
        self.fields = {}

    def update(self, number, **fields):
        """Record the updated fields.

        Args:
            number: Run number (unused).
            **fields: Fields to record.
        """
        self.fields.update(fields)


def test_a_run_records_the_device_the_model_really_ran_on():
    store = _FieldStore()
    events = prediction._PredictionEvents(store, 3, None, 2)
    events({"event": "device", "used": "cpu"})
    assert store.fields == {"device_used": "cpu"}
