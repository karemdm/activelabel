import dataclasses
import json
import uuid
from types import SimpleNamespace

import fiftyone as fo
import pytest
from training_fakes import saved_model_project, tmp_dirs, wait_for

from activelabel.core.errors import CodedError
from activelabel.curation.evaluation import job as evaluation_job
from activelabel.curation.runs import fiftyone_runs
from activelabel.datasets.store import DatasetNotFound, DatasetStore
from activelabel.fiftyone_bridge import datasets as bridge_datasets
from activelabel.fiftyone_bridge import push
from activelabel.images.manifest import Manifest
from activelabel.labels.model import Label, load_annotations, save_annotations
from activelabel.labels.tasks import Task
from activelabel.training.models.store import ModelNotFound, ModelStore
from activelabel.training.workers.scores import EVAL_SCORE_THRESH
from activelabel.workspace.tasks_store import TaskNotFound, TaskStore

FINISHED = ("done", "failed", "cancelled")


class FakeEvaluate:
    """Replaces ``evaluation_fiftyone.evaluate``: remembers its arguments and answers a small result."""

    def __init__(self):
        self.calls = []
        self.recorded = []
        self.truth = []
        self.thresholds = []
        self.sizes = []

    def __call__(
        self,
        dataset,
        task,
        model,
        predictions,
        truth=None,
        threshold=None,
        pixels=None,
        spreads=None,
        sizes=None,
    ):
        self.calls.append((dataset, task, model, predictions))
        self.sizes.append(sizes)
        self.truth.append(truth)
        self.thresholds.append(threshold)
        return {
            "kind": "classification",
            "images": len(predictions),
            "metrics": {"accuracy": 0.5, "macro_f1": 0.4},
            "classes": [],
            "confusion": {"classes": [], "other": False, "missing": False, "matrix": []},
            "worst": [],
            "fields": ["eval_m1_pred", "eval_m1"],
        }


@pytest.fixture
def project(tmp_path):
    """A project with 8 labeled images, a version 1 (test and val: 2 images each) and a saved model m1."""
    client, state, runner = saved_model_project(tmp_path)
    yield client, state, runner
    runner.shutdown()


@pytest.fixture
def setup(project, monkeypatch):
    """The same project with FiftyOne replaced: the dataset is a string and the evaluation a recorder."""
    client, state, runner = project
    evaluate = FakeEvaluate()
    monkeypatch.setattr(evaluation_job.evaluation_fiftyone, "evaluate", evaluate)
    monkeypatch.setattr(evaluation_job.push, "sync_dataset", lambda *args: "dataset")
    monkeypatch.setattr(
        evaluation_job.fiftyone_runs,
        "record",
        lambda *args, **kwargs: evaluate.recorded.append((args, kwargs)),
    )
    return client, state, runner, evaluate


def entry(state, model=1):
    return evaluation_job.entry_of(state.store.dir(1), model)


def finished(state, model=1):
    return lambda: (e := entry(state, model)).get("status") in FINISHED and e


def start(state, runner, device="auto", model=1, **where):
    return evaluation_job.start(runner, state.project(1), state.store.dir(1), model, device, **where)


def block(runner):
    """Occupy the lane until the returned gate gets an item."""
    gate: list[bool] = []
    blocker = runner.enqueue_tool(1, "block", lambda progress: wait_for(lambda: progress.check() or gate, 30))
    return gate, blocker


def test_the_default_target_is_the_test_part_of_the_version_of_the_model(setup):
    client, state, runner, _ = setup
    project_dir = state.store.dir(1)
    test = DatasetStore(project_dir).image_ids(1, "test")
    assert evaluation_job.target(project_dir, {"dataset": 1}, None, None, None) == (1, "test", None, test, 0)


def test_without_a_test_part_it_is_the_validation_part(setup):
    client, state, runner, _ = setup
    project_dir = state.store.dir(1)
    split = {"train": 80, "val": 20, "test": 0}
    assert client.post("/api/projects/1/datasets", json={"split": split}).status_code == 200
    val = DatasetStore(project_dir).image_ids(2, "val")
    assert evaluation_job.target(project_dir, {"dataset": 2}, None, None, None) == (2, "val", None, val, 0)


def test_a_deleted_version_of_the_model_is_still_its_target(setup):
    client, state, runner, _ = setup
    project_dir = state.store.dir(1)
    datasets = DatasetStore(project_dir)
    test = datasets.image_ids(1, "test")
    assert client.post("/api/projects/1/datasets", json={}).status_code == 200
    datasets.delete(1)
    assert evaluation_job.target(project_dir, {"dataset": 1}, None, None, None) == (1, "test", None, test, 0)
    assert evaluation_job.target(project_dir, {}, None, "val", None)[:2] == (
        2,
        "val",
    )  # a model of no version


def test_a_model_whose_version_was_deleted_before_its_parts_were_kept_is_refused(setup):
    client, state, runner, _ = setup
    project_dir = state.store.dir(1)
    assert client.post("/api/projects/1/datasets", json={}).status_code == 200
    for version in (None, 2):  # the newest version may hold the images it learned from
        with pytest.raises(CodedError) as caught:
            evaluation_job.target(project_dir, {"dataset": 7}, version, None, None)
        assert (caught.value.code, caught.value.params) == ("evaluation_version_deleted", {"version": 7})


def test_on_another_version_the_images_the_model_learned_from_are_left_out(setup):
    client, state, runner, _ = setup
    project_dir = state.store.dir(1)
    datasets = DatasetStore(project_dir)
    split = {"train": 50, "val": 0, "test": 50}
    assert client.post("/api/projects/1/datasets", json={"split": split}).status_code == 200
    datasets.delete(1)  # the model's own version: its parts are kept
    learned = set(datasets.kept_image_ids(1)) - set(datasets.kept_image_ids(1, "test"))
    test = datasets.image_ids(2, "test")
    version, part, _, ids, left_out = evaluation_job.target(project_dir, {"dataset": 1}, 2, None, None)
    assert (version, part) == (2, "test") and ids == [i for i in test if i not in learned]
    assert left_out == len(test) - len(ids) and not learned & set(ids)


def test_a_kfold_version_is_evaluated_on_its_fold_zero_without_a_test_part(setup):
    client, state, runner, _ = setup
    project_dir = state.store.dir(1)
    made = client.post(
        "/api/projects/1/datasets", json={"kfold": 2, "split": {"train": 0, "val": 0, "test": 0}}
    )
    assert made.status_code == 200, made.text
    folds = DatasetStore(project_dir).read(2)["folds"]
    assert evaluation_job.target(project_dir, {}, 2, None, None) == (2, "val", 0, folds[0], 0)
    assert evaluation_job.target(project_dir, {}, 2, "val", 1)[3] == folds[1]


def test_without_a_version_there_is_nothing_to_evaluate_on(setup):
    client, state, runner, _ = setup
    project_dir = state.store.dir(1)
    with pytest.raises(DatasetNotFound):
        evaluation_job.target(project_dir, {}, 5, None, None)
    DatasetStore(project_dir).delete(1)
    with pytest.raises(CodedError) as caught:
        evaluation_job.target(project_dir, {}, None, None, None)
    assert caught.value.code == "no_dataset_version"


def test_an_evaluation_queued_when_its_version_is_deleted_keeps_its_images_and_is_marked(setup):
    client, state, runner, evaluate = setup
    project_dir = state.store.dir(1)
    test = DatasetStore(project_dir).image_ids(1, "test")
    assert client.post("/api/projects/1/datasets", json={}).status_code == 200
    gate, _ = block(runner)
    start(state, runner)
    DatasetStore(project_dir).delete(1)
    gate.append(True)
    done = wait_for(finished(state))
    assert done["status"] == "done", done.get("error")
    assert (done["result"]["version"], done["result"]["left_out"]) == (1, 0)
    assert set(evaluate.calls[0][3]) == set(test)  # the same images, not the test part of version 2
    assert evaluation_job.state_of(runner, project_dir, 1)["result"]["version_deleted"] is True


def test_the_images_to_evaluate_were_reviewed_and_are_active(setup):
    client, state, runner, _ = setup
    project_dir = state.store.dir(1)
    ids = DatasetStore(project_dir).image_ids(1)
    annotations = load_annotations(project_dir)
    del annotations.images[ids[0]]
    save_annotations(project_dir, annotations)
    state.manifest(1).set_status([ids[1]], "excluded")
    items = evaluation_job.evaluable(project_dir, Task.CLASSIFICATION, ids)
    assert [i["id"] for i in items] == ids[2:]
    assert all(i["path"].endswith(".png") for i in items)


def test_an_object_image_reviewed_with_no_objects_counts(setup):
    client, state, runner, _ = setup
    project_dir = state.store.dir(1)
    ids = DatasetStore(project_dir).image_ids(1)
    annotations = load_annotations(project_dir)
    annotations.images[ids[0]] = []
    save_annotations(project_dir, annotations)
    assert ids[0] in [i["id"] for i in evaluation_job.evaluable(project_dir, Task.DETECTION, ids)]
    assert ids[0] not in [i["id"] for i in evaluation_job.evaluable(project_dir, Task.CLASSIFICATION, ids)]


def test_a_regression_image_needs_a_value_a_person_gave(setup):
    client, state, runner, _ = setup
    project_dir = state.store.dir(1)
    ids = DatasetStore(project_dir).image_ids(1)
    annotations = load_annotations(project_dir)
    annotations.images[ids[0]] = [Label("age", value=3.0)]
    annotations.images[ids[1]] = [Label("age", value=4.0, model="m1")]  # only a suggestion
    annotations.images[ids[2]] = []
    save_annotations(project_dir, annotations)
    found = [i["id"] for i in evaluation_job.evaluable(project_dir, Task.REGRESSION, ids[:3])]
    assert found == [ids[0]]


def test_4162_an_image_with_a_label_accepted_in_a_batch_never_measures_a_model(setup):
    """CL #5202: a model is never measured against a guess accepted in a batch and not checked."""
    client, state, runner, _ = setup
    project_dir = state.store.dir(1)
    ids = DatasetStore(project_dir).image_ids(1)
    annotations = load_annotations(project_dir)
    kept = annotations.images[ids[0]][0].label
    annotations.images[ids[0]] = [Label(kept, source="accepted_batch")]
    annotations.images[ids[1]] = [Label(kept, source="confirmed")]
    save_annotations(project_dir, annotations)
    found = [i["id"] for i in evaluation_job.evaluable(project_dir, Task.CLASSIFICATION, ids)]
    assert ids[0] not in found and ids[1] in found


def test_the_evaluation_predicts_then_evaluates_the_part(setup):
    client, state, runner, evaluate = setup
    test = DatasetStore(state.store.dir(1)).image_ids(1, "test")
    queued = start(state, runner)
    assert queued["status"] == "queued" and queued["job"]
    assert (queued["version"], queued["part"], queued["images"]) == (1, "test", 2)
    done = wait_for(finished(state))
    assert done["status"] == "done", done.get("error")
    assert done["phase"] == "" and done["result"]["images"] == 2
    assert (done["result"]["version"], done["result"]["part"], done["result"]["fold"]) == (1, "test", None)
    assert done["result"]["unreadable"] == [] and done["result"]["evaluated"]
    ((dataset, task, model, predictions),) = evaluate.calls
    assert dataset == "dataset" and task is Task.CLASSIFICATION and model == 1
    assert set(predictions) == set(test)
    spec = (state.store.dir(1) / "models" / "m1" / "predict_spec.json").read_text()
    assert '"threshold": 0.05' in spec and '"logits": false' in spec
    assert "torch" in runner.environment.ensured[-1]
    assert (state.store.dir(1) / "evaluation.log").exists()
    ((args, kwargs),) = evaluate.recorded
    assert args[1] == "evaluation" and kwargs["suffix"] == "_m1" and kwargs["eval_key"] == "eval_m1"
    assert kwargs["part"] == "test" and kwargs["images"] == 2
    wait_for(lambda: tmp_dirs(runner) == [])
    shown = evaluation_job.state_of(runner, state.store.dir(1), 1)
    assert shown["status"] == "done" and shown["active"] is None


def test_the_job_keeps_where_it_measured_and_the_main_metric_for_the_activity_page(setup, project):
    client, state, runner, evaluate = setup
    queued = start(state, runner)
    wait_for(finished(state))
    job = wait_for(lambda: (j := runner.tool_job(queued["job"])) and j.status in FINISHED and j)
    assert job.result == {"version": 1, "part": "test", "images": 2, "metric": "accuracy", "value": 0.5}


@pytest.mark.parametrize(
    ("kind", "metrics", "metric", "value"),
    [
        ("classification", {"accuracy": 0.75, "macro_f1": 0.7}, "accuracy", 0.75),
        ("regression", {"mae": 1.0, "r2": 0.4}, "r2", 0.4),
        ("detection", {"map": 0.31, "f1": 0.5}, "map", 0.31),
        ("keypoints", {"oks": 0.6}, "oks", 0.6),
        ("semantic", {"miou": 0.5}, "miou", 0.5),
        ("detection", {}, "map", None),
    ],
)
def test_the_summary_names_the_main_metric_of_each_kind(kind, metrics, metric, value):
    result = {"kind": kind, "metrics": metrics, "version": 2, "part": "val", "images": 9}
    summary = evaluation_job.summary(result)
    assert summary == {"version": 2, "part": "val", "images": 9, "metric": metric, "value": value}


def test_test_time_augmentation_is_asked_for_and_recorded(setup):
    """#325: off by default (older entries have none), sent to the worker and kept in the result."""
    client, state, runner, evaluate = setup
    spec_file = state.store.dir(1) / "models" / "m1" / "predict_spec.json"
    start(state, runner)
    plain = wait_for(finished(state))
    assert plain["tta"] is False and plain["result"]["tta"] is False
    assert json.loads(spec_file.read_text())["options"]["tta"] is False
    queued = start(state, runner, tta=True)
    assert queued["tta"] is True
    done = wait_for(
        lambda: (e := entry(state)).get("status") in FINISHED and e.get("job") == queued["job"] and e
    )
    assert done["status"] == "done" and done["result"]["tta"] is True
    options = json.loads(spec_file.read_text())["options"]
    assert options["tta"] is True and options["confidence"] == evaluation_job.CONFIDENCE
    assert done["result"]["confidence"] == evaluation_job.CONFIDENCE  # recorded, for the panel (#1107)


def test_the_result_records_the_tiles_and_a_kind_without_tiles_ignores_the_trained_ones(setup):
    """#331: a classifier has no tiles, even when its card says it was trained on some (whole images: 0)."""
    client, state, runner, evaluate = setup
    spec_file = state.store.dir(1) / "models" / "m1" / "predict_spec.json"
    ModelStore(state.store.dir(1)).update(1, tiling={"size": 512, "overlap": 0.2})
    start(state, runner)
    done = wait_for(finished(state))
    assert done["status"] == "done" and done["result"]["tiles"] == 0
    assert "tile_size" not in json.loads(spec_file.read_text())["options"]


def test_the_part_and_the_device_lane_can_be_chosen(setup):
    client, state, runner, evaluate = setup
    queued = start(state, runner, "cpu", part="val")
    job = runner.tool_job(queued["job"])
    assert job.kind == evaluation_job.KIND and job.device == "cpu" and queued["part"] == "val"
    done = wait_for(finished(state))
    assert done["status"] == "done" and done["result"]["part"] == "val"
    assert set(evaluate.calls[0][3]) == set(DatasetStore(state.store.dir(1)).image_ids(1, "val"))


def test_images_the_worker_cannot_read_are_listed(setup):
    client, state, runner, evaluate = setup
    start(state, runner, "skip")
    done = wait_for(finished(state))
    assert done["status"] == "done" and len(done["result"]["unreadable"]) == 1
    assert done["result"]["unreadable"][0] not in evaluate.calls[0][3]


def test_a_task_the_evaluation_does_not_know_is_refused(setup, monkeypatch):
    client, state, runner, _ = setup
    monkeypatch.setattr(evaluation_job.evaluation_fiftyone, "TASKS", (Task.CLASSIFICATION,))
    with pytest.raises(CodedError) as caught:
        evaluation_job.start(runner, SimpleNamespace(id=1, task=Task.KEYPOINTS), state.store.dir(1), 1)
    assert caught.value.code == "evaluation_task_unsupported"
    assert caught.value.params == {"task": "keypoints"}
    assert entry(state) == {}


def test_a_keypoints_evaluation_gets_the_poses_a_person_drew(setup):
    """#960: the poses are measured against the annotations, not against FiftyOne's ground truth."""
    client, state, runner, evaluate = setup
    project = dataclasses.replace(state.project(1), task=Task.KEYPOINTS)
    evaluation_job.start(runner, project, state.store.dir(1), 1)
    done = wait_for(finished(state))
    assert done["status"] == "done", done.get("error")
    assert evaluate.calls[0][1] is Task.KEYPOINTS
    assert set(evaluate.truth[0]) >= set(evaluate.calls[0][3])
    records = {r.id: (r.width, r.height) for r in Manifest(state.store.dir(1)).all_readonly()}
    assert evaluate.sizes[0] == records  # the OKS is measured in pixels, as in COCO
    start(state, runner)
    wait_for(lambda: len(evaluate.truth) == 2 and finished(state)())
    assert evaluate.truth[1] is None and evaluate.sizes[1] is None  # the other tasks read the dataset


def test_an_unknown_model_does_not_start(setup):
    client, state, runner, _ = setup
    with pytest.raises(ModelNotFound):
        start(state, runner, model=9)
    assert entry(state, 9) == {}


def test_a_part_without_reviewed_images_does_not_start(setup):
    client, state, runner, _ = setup
    project_dir = state.store.dir(1)
    annotations = load_annotations(project_dir)
    annotations.images.clear()
    save_annotations(project_dir, annotations)
    with pytest.raises(CodedError) as caught:
        start(state, runner)
    assert caught.value.code == "no_images_in_part" and caught.value.params == {"version": 1, "part": "test"}
    assert entry(state) == {}


def test_only_one_evaluation_runs_at_a_time(setup):
    client, state, runner, _ = setup
    evaluation_job._patch(state.store.dir(1), 2, status="running", job="x")
    with pytest.raises(CodedError) as caught:
        start(state, runner)
    assert caught.value.code == "evaluation_running" and caught.value.params == {"model": 2}
    assert entry(state) == {}


def test_the_state_of_another_model_tells_which_one_is_running(setup):
    client, state, runner, _ = setup
    gate, _ = block(runner)
    start(state, runner)
    assert evaluation_job.state_of(runner, state.store.dir(1), 2) == {"active": 1, "left": 0}
    gate.append(True)
    wait_for(finished(state))
    assert evaluation_job.state_of(runner, state.store.dir(1), 2) == {"active": None, "left": 0}


def test_a_queued_evaluation_says_its_place_in_the_queue(setup):
    """#1762: like a training run, the waiting evaluation tells how many jobs of its lane go first."""
    client, state, runner, _ = setup
    gate, _ = block(runner)
    start(state, runner)
    shown = evaluation_job.state_of(runner, state.store.dir(1), 1)
    assert shown["status"] == "queued" and shown["queue_position"] == 1
    gate.append(True)
    done = wait_for(finished(state))
    assert "queue_position" not in evaluation_job.state_of(runner, state.store.dir(1), 1) and done


def test_labels_removed_after_queueing_fail_the_job(setup):
    client, state, runner, evaluate = setup
    gate, _ = block(runner)
    start(state, runner)
    project_dir = state.store.dir(1)
    annotations = load_annotations(project_dir)
    annotations.images.clear()
    save_annotations(project_dir, annotations)
    gate.append(True)
    failed = wait_for(finished(state))
    assert failed["status"] == "failed" and "reviewed" in failed["error"] and evaluate.calls == []


def test_a_worker_failure_is_kept(setup):
    client, state, runner, evaluate = setup
    start(state, runner, "fail")
    failed = wait_for(finished(state))
    assert failed["status"] == "failed" and "too strict" in failed["error"]
    assert failed["phase"] == "" and evaluate.calls == []
    wait_for(lambda: tmp_dirs(runner) == [])


def database_down(*args, **kwargs):
    raise RuntimeError("database down")


def test_a_failure_in_fiftyone_is_kept(setup, monkeypatch):
    client, state, runner, evaluate = setup
    monkeypatch.setattr(evaluation_job.evaluation_fiftyone, "evaluate", database_down)
    start(state, runner)
    failed = wait_for(finished(state))
    assert failed["status"] == "failed" and "database down" in failed["error"] and "result" not in failed


def test_cancel_while_queued_never_starts(setup):
    client, state, runner, evaluate = setup
    gate, blocker = block(runner)
    start(state, runner)
    assert evaluation_job.cancel(runner, 1, state.store.dir(1), 1)["status"] == "cancelled"
    gate.append(True)
    wait_for(lambda: runner.tool_job(blocker).status == "done")
    assert entry(state)["status"] == "cancelled"
    assert (
        evaluation_job.cancel(runner, 1, state.store.dir(1), 1)["status"] == "cancelled"
    )  # nothing to cancel
    assert evaluate.calls == []


def test_the_queue_cancel_button_on_a_waiting_job(setup):
    client, state, runner, evaluate = setup
    gate, blocker = block(runner)
    data = start(state, runner)
    assert runner.cancel_job(data["job"]) is True
    assert entry(state)["status"] == "cancelled"
    gate.append(True)
    wait_for(lambda: runner.tool_job(blocker).status == "done")
    assert evaluate.calls == []


def test_cancelling_a_running_evaluation_kills_its_worker(setup):
    client, state, runner, evaluate = setup
    data = start(state, runner, "slow")
    wait_for(lambda: entry(state).get("phase") == "predicting")
    assert runner.cancel_job(data["job"]) is True
    cancelled = wait_for(finished(state))
    assert cancelled["status"] == "cancelled" and cancelled["phase"] == "" and evaluate.calls == []
    wait_for(lambda: tmp_dirs(runner) == [])


def test_cancelling_a_running_evaluation_from_its_page(setup):
    client, state, runner, evaluate = setup
    start(state, runner, "slow")
    wait_for(lambda: entry(state).get("phase") == "predicting")
    evaluation_job.cancel(runner, 1, state.store.dir(1), 1)
    assert wait_for(finished(state))["status"] == "cancelled"


def test_the_previous_result_stays_when_a_new_evaluation_is_cancelled(setup):
    client, state, runner, _ = setup
    start(state, runner)
    first = wait_for(finished(state))
    gate, _ = block(runner)
    start(state, runner)
    evaluation_job.cancel(runner, 1, state.store.dir(1), 1)
    gate.append(True)
    assert entry(state)["status"] == "cancelled" and entry(state)["result"] == first["result"]


def test_a_job_left_by_a_previous_start_is_interrupted(setup):
    client, state, runner, _ = setup
    evaluation_job._patch(state.store.dir(1), 1, status="running", job="gone")
    shown = evaluation_job.state_of(runner, state.store.dir(1), 1)
    assert shown["status"] == "failed" and shown["error"] == "interrupted" and shown["active"] is None
    assert evaluation_job.state_of(runner, state.store.dir(2), 1) == {"active": None, "left": 0}


def test_a_failure_recording_the_run_is_only_logged(setup, monkeypatch):
    client, state, runner, evaluate = setup
    monkeypatch.setattr(evaluation_job.fiftyone_runs, "record", database_down)
    start(state, runner)
    done = wait_for(finished(state))
    assert done["status"] == "done" and done["result"]["images"] == 2


@pytest.mark.integration
def test_the_model_is_evaluated_in_fiftyone(project, monkeypatch):
    client, state, runner = project
    name = f"test-evaluation-{uuid.uuid4().hex[:8]}"
    monkeypatch.setattr(bridge_datasets, "dataset_name", lambda project_dir, pid: name)
    monkeypatch.setattr(push, "dataset_name", lambda project_dir, pid: name)
    start(state, runner)
    try:
        done = wait_for(finished(state), timeout=180)
        assert done["status"] == "done", done
        result = done["result"]
        assert result["images"] == 2 and result["kind"] == "classification"
        assert set(result["metrics"]) == {"accuracy", "macro_f1"} and result["confusion"]["matrix"]
        dataset = fo.load_dataset(name)
        assert "eval_m1" in dataset.list_evaluations() and len(dataset.load_saved_view("evaluation m1")) == 2
        key = fiftyone_runs.RUN_KEYS["evaluation"] + "_m1"
        config = dataset.get_run_info(key).config.serialize()
        assert config["images"] == 2 and config["part"] == "test" and config["eval_key"] == "eval_m1"
        assert fiftyone_runs.is_ours(key) and fiftyone_runs.delete(dataset, key)
    finally:
        if fo.dataset_exists(name):
            fo.delete_dataset(name)


def kfold_version(client, project_dir):
    made = client.post(
        "/api/projects/1/datasets", json={"kfold": 2, "split": {"train": 0, "val": 0, "test": 0}}
    )
    assert made.status_code == 200, made.text
    return DatasetStore(project_dir).read(2)["folds"]


def test_a_fold_model_is_evaluated_only_on_its_own_fold(setup):
    client, state, runner, _ = setup
    project_dir = state.store.dir(1)
    folds = kfold_version(client, project_dir)
    card = {"dataset": 2, "fold": 1}
    assert evaluation_job.target(project_dir, card, None, None, None) == (2, "val", 1, folds[1], 0)
    for part, fold in (("val", 0), ("train", None), ("test", None)):
        with pytest.raises(CodedError) as caught:
            evaluation_job.target(project_dir, card, None, part, fold)
        assert caught.value.code == "evaluation_fold_only_own" and caught.value.params == {"fold": 1}


def test_a_model_of_every_fold_needs_a_test_part(setup):
    client, state, runner, _ = setup
    project_dir = state.store.dir(1)
    kfold_version(client, project_dir)
    with pytest.raises(CodedError) as caught:
        evaluation_job.target(project_dir, {"dataset": 2, "fold": "all"}, None, None, None)
    assert caught.value.code == "evaluation_needs_test_part"
    with_test = client.post(
        "/api/projects/1/datasets", json={"kfold": 2, "split": {"train": 0, "val": 0, "test": 25}}
    )
    assert with_test.status_code == 200, with_test.text
    test = DatasetStore(project_dir).image_ids(3, "test")
    assert evaluation_job.target(project_dir, {"dataset": 3, "fold": "all"}, None, None, None) == (
        3,
        "test",
        None,
        test,
        0,
    )


def test_the_fold_of_an_older_card_is_read_from_its_configuration(setup):
    client, state, runner, _ = setup
    project_dir = state.store.dir(1)
    card = dict(ModelStore(project_dir).get(1))
    card.pop("fold", None)
    assert evaluation_job.trained_fold(project_dir, card) is None  # trained on a version without folds
    assert evaluation_job.trained_fold(project_dir, {"source": "public", "number": 1}) is None
    assert evaluation_job.trained_fold(project_dir, {"number": 99}) is None
    assert evaluation_job.trained_fold(project_dir, {"fold": 0}) == 0


def test_cancelling_an_evaluation_stops_only_its_own_worker(setup):
    client, state, runner, _ = setup
    killed = []
    runner.cancel_tool = lambda project_id, job, name: killed.append(name)
    gate, _ = block(runner)
    start(state, runner)
    evaluation_job.cancel(runner, 1, state.store.dir(1), 1)
    gate.append(True)
    assert killed == [evaluation_job.WORKER] and evaluation_job.WORKER != "predict"  # the label check's


def test_deleting_a_model_forgets_its_evaluation(setup, monkeypatch):
    client, state, runner, _ = setup
    forgotten = []
    monkeypatch.setattr(evaluation_job.optional, "FIFTYONE", True)
    monkeypatch.setattr(evaluation_job.bridge_datasets, "existing_dataset", lambda *args: "dataset")
    monkeypatch.setattr(evaluation_job.evaluation_fiftyone, "forget", lambda *args: forgotten.append(args))
    start(state, runner)
    wait_for(finished(state))
    deleted = client.request("DELETE", "/api/projects/1/models/1", json={"confirm": True})
    assert deleted.status_code == 200, deleted.text
    assert entry(state) == {}
    assert forgotten == [("dataset", 1)]


def test_deleting_a_model_never_evaluated_leaves_fiftyone_alone(project, monkeypatch):
    opened = []
    monkeypatch.setattr(evaluation_job.optional, "FIFTYONE", True)
    monkeypatch.setattr(evaluation_job.bridge_datasets, "existing_dataset", lambda *args: opened.append(args))
    _, state, _ = project
    evaluation_job.forget(state.store.dir(1), 1, 1)
    assert opened == []


def test_a_model_being_evaluated_cannot_be_deleted(setup):
    client, state, runner, _ = setup
    gate, _ = block(runner)
    start(state, runner)
    refused = client.request("DELETE", "/api/projects/1/models/1", json={"confirm": True})
    assert (refused.status_code, refused.json()["code"]) == (409, "model_in_use")
    evaluation_job.cancel(runner, 1, state.store.dir(1), 1)
    gate.append(True)


def test_a_detector_is_evaluated_with_every_detection_like_its_training_run(tmp_path):
    """#1107: a detector keeps every detection; #1760: a semantic model every pixel; the others keep 0.05."""
    assert evaluation_job.confidence_for("detection") == EVAL_SCORE_THRESH == 0.0
    for kind in ("keypoints", "instance", "obb", "semantic"):
        assert evaluation_job.confidence_for(kind) == EVAL_SCORE_THRESH
    for kind in ("classification", "regression"):
        assert evaluation_job.confidence_for(kind) == evaluation_job.CONFIDENCE


def test_objects_are_counted_at_the_confidence_the_validation_suggested_else_the_default():
    """#1761: P/R/F1 of objects use the default of the model's pre-annotation, never the test set."""
    assert evaluation_job.object_threshold({"suggested_threshold": 0.42}) == (0.42, "validation")
    assert evaluation_job.object_threshold({}) == (0.25, "default")
    assert evaluation_job.object_threshold({"suggested_threshold": float("nan")}) == (0.25, "default")


def test_the_boxes_of_the_worst_images_are_read_one_image_at_a_time(setup):
    """#2545: the state of the evaluation stays small; one image's boxes have their own call."""
    client, state, runner, _ = setup
    boxes = [{"status": "fp", "label": "cat", "score": 0.8, "bbox": [0, 0, 1, 1]}]
    note = {"fp": 1, "fn": 0, "boxes": boxes}
    kept = Manifest(state.store.dir(1)).all()[0]  # an image the project still has is named by its file
    notes = {"a": note, kept.id: {"fp": 0, "fn": 1}}
    result = {"kind": "detection", "version": 1, "worst": ["a", kept.id], "worst_notes": notes}
    evaluation_job._patch(state.store.dir(1), 1, status="done", result=result)
    shown = evaluation_job.state_of(runner, state.store.dir(1), 1)
    assert shown["result"]["worst_notes"] == {
        "a": {"fp": 1, "fn": 0},
        kept.id: {"fp": 0, "fn": 1, "name": kept.name},
    }
    assert evaluation_job.image_note(state.store.dir(1), 1, "a") == {"kind": "detection", "note": note}
    assert evaluation_job.image_note(state.store.dir(1), 1, "b") is None
    assert evaluation_job.image_note(state.store.dir(1), 2, "a") is None


def test_a_wrong_image_outside_the_worst_keeps_its_note_for_the_image_but_not_in_the_list(setup):
    """#4107: Show errors opens wrong images past the worst ones; each still says what the model said."""
    _, state, runner, _ = setup
    notes = {
        "a": {"truth": "x", "prediction": "y", "score": 0.9},
        "b": {"truth": "x", "prediction": "z", "score": 0.4},
    }
    result = {
        "kind": "classification",
        "version": 1,
        "worst": ["a"],
        "worst_notes": notes,
        "class_errors": {"x": ["a", "b"]},
    }
    evaluation_job._patch(state.store.dir(1), 1, status="done", result=result)
    shown = evaluation_job.state_of(runner, state.store.dir(1), 1)["result"]
    assert list(shown["worst_notes"]) == ["a"] and shown["class_errors"] == {"x": ["a", "b"]}
    assert evaluation_job.image_note(state.store.dir(1), 1, "b") == {
        "kind": "classification",
        "note": notes["b"],
    }


# the prediction worker without torch, with an answer that depends only on the image (as a real model's):
# "a" for an id whose sum of characters is odd, "b" otherwise; the device "slow" waits after each image
STEADY_PREDICT = """
import json, sys, time
from pathlib import Path

spec = json.loads(Path(sys.argv[1]).read_text())
(Path(spec["checkpoint"]).parent / "predict_spec.json").write_text(json.dumps(spec))
for step, item in enumerate(spec["items"], start=1):
    odd = sum(map(ord, item["id"])) % 2
    labels = [{"label": "a" if odd else "b", "score": 0.9 if odd else 0.7, "model": spec["model"]}]
    print(json.dumps({"event": "prediction", "id": item["id"], "labels": labels}), flush=True)
    print(json.dumps({"event": "progress", "step": step, "steps": len(spec["items"])}), flush=True)
    if spec["device"] == "slow":
        time.sleep(60)
print(json.dumps({"event": "done", "results": {}}), flush=True)
"""


class ScoredByPredictions:
    """An evaluation whose metrics come from the predictions it gets, in their order."""

    def __init__(self):
        self.calls = []

    def __call__(self, dataset, task, model, predictions, *args):
        self.calls.append(predictions)
        first = [labels[0].label if labels else "" for labels in predictions.values()]
        share = first.count("a") / len(first)
        return {
            "kind": "classification",
            "images": len(predictions),
            "metrics": {"accuracy": share, "macro_f1": share / 2, "order": list(predictions)},
            "classes": [],
            "confusion": {"classes": [], "other": False, "missing": False, "matrix": []},
            "worst": [],
            "fields": [],
        }


def predicted_items(state):
    spec = json.loads((state.store.dir(1) / "models" / "m1" / "predict_spec.json").read_text())
    return [item["id"] for item in spec["items"]]


def test_an_evaluation_cut_short_goes_on_with_the_images_left_and_gives_the_same_metrics(
    setup, tmp_path, monkeypatch
):
    """#3437: what was predicted before a cancel is kept; Retomar predicts only the rest, same metrics."""
    client, state, runner, _ = setup
    project_dir = state.store.dir(1)
    (tmp_path / "predict.py").write_text(STEADY_PREDICT)
    evaluate = ScoredByPredictions()
    monkeypatch.setattr(evaluation_job.evaluation_fiftyone, "evaluate", evaluate)
    monkeypatch.setattr(evaluation_job.resume.done_parts, "PART_SECONDS", 0.0)
    start(state, runner, "cpu")
    whole = wait_for(finished(state))["result"]
    assert whole["images"] == 2 and not evaluation_job.resume.parts_dir(project_dir, 1).exists()
    data = start(state, runner, "slow")
    parts = evaluation_job.resume.parts_dir(project_dir, 1)
    wait_for(lambda: list(parts.glob("part-*.json")))
    runner.cancel_job(data["job"])
    assert wait_for(finished(state))["status"] == "cancelled"
    shown = evaluation_job.state_of(runner, project_dir, 1)
    assert shown["left"] == 1 and shown["result"]["evaluated"] == whole["evaluated"]
    first = predicted_items(state)[0]
    evaluation_job._patch(project_dir, 1, device="cpu")  # the fake worker is quick on this device
    assert evaluation_job.resume_evaluation(runner, state.project(1), project_dir, 1)["status"] == "queued"
    done = wait_for(finished(state))
    assert done["status"] == "done", done.get("error")
    assert first not in predicted_items(state) and len(predicted_items(state)) == 1
    whole_run, resumed = evaluate.calls[0], evaluate.calls[-1]
    assert resumed == whole_run and list(resumed) == list(whole_run)  # same predictions, same order
    assert done["result"]["metrics"] == whole["metrics"]
    assert done["result"]["unreadable"] == whole["unreadable"]
    assert (done["done"], done["total"]) == (2, 2) and not parts.exists()


def test_an_evaluation_the_app_lost_goes_on_and_one_never_stopped_cannot(setup):
    client, state, runner, _ = setup
    project_dir = state.store.dir(1)
    with pytest.raises(CodedError) as error:
        evaluation_job.resume_evaluation(runner, state.project(1), project_dir, 1)
    assert error.value.code == "evaluation_not_resumable"
    start(state, runner)
    wait_for(finished(state))
    with pytest.raises(CodedError):  # done: nothing to go on with
        evaluation_job.resume_evaluation(runner, state.project(1), project_dir, 1)
    evaluation_job._patch(project_dir, 1, status="running", job="gone")
    assert evaluation_job.state_of(runner, project_dir, 1)["left"] == 0  # it kept nothing
    evaluation_job.resume_evaluation(runner, state.project(1), project_dir, 1)
    assert wait_for(finished(state))["status"] == "done"


def test_a_new_evaluation_and_a_deleted_model_drop_the_kept_predictions(setup):
    client, state, runner, _ = setup
    project_dir = state.store.dir(1)
    parts = evaluation_job.resume.parts_dir(project_dir, 1)
    evaluation_job.resume.done_parts.save(parts, "old", {"x": []}, [])
    gate, _ = block(runner)
    start(state, runner)
    assert not parts.exists()
    evaluation_job.cancel(runner, 1, project_dir, 1)
    gate.append(True)
    evaluation_job.resume.done_parts.save(parts, "old", {"x": []}, [])
    evaluation_job.forget(project_dir, 1, 1)
    assert not parts.exists()


def test_4204_a_model_is_evaluated_on_a_task_without_the_images_it_learned_from(setup, project):
    client, state, runner, evaluate = setup
    project_dir = state.store.dir(1)
    test = DatasetStore(project_dir).image_ids(1, "test")
    (task,) = TaskStore(project_dir).load()  # the upload: every image, 6 of them learned by m1
    queued = start(state, runner, task=task.id)
    assert (queued["part"], queued["task"], queued["task_name"], queued["version"]) == (
        "task",
        task.id,
        task.name,
        None,
    )
    assert (queued["images"], queued["left_out"]) == (2, 6)
    done = wait_for(finished(state))
    assert done["status"] == "done", done.get("error")
    result = done["result"]
    assert (result["part"], result["task"], result["task_name"], result["version"]) == (
        "task",
        task.id,
        task.name,
        None,
    )
    assert set(evaluate.calls[0][3]) == set(test)
    shown = evaluation_job.state_of(runner, project_dir, 1)
    assert "version_deleted" not in shown["result"]
    job = wait_for(lambda: (j := runner.tool_job(queued["job"])) and j.status in FINISHED and j)
    assert job.result["task_name"] == task.name and job.result["part"] == "task"
    evaluation_job._patch(project_dir, 1, status="cancelled")
    again = evaluation_job.resume_evaluation(runner, state.project(1), project_dir, 1)
    assert (again["task"], again["task_name"], again["part"]) == (task.id, task.name, "task")
    assert wait_for(finished(state))["status"] == "done"


def test_4204_a_task_the_model_learned_whole_or_without_reviewed_images_is_refused(setup):
    client, state, runner, _ = setup
    project_dir = state.store.dir(1)
    store, versions = TaskStore(project_dir), DatasetStore(project_dir)
    learned = store.create("Learned", images=versions.image_ids(1, "train"))
    with pytest.raises(CodedError) as caught:
        start(state, runner, task=learned.id)
    assert (caught.value.code, caught.value.params) == ("evaluation_task_all_learned", {"task": "Learned"})
    test = versions.image_ids(1, "test")
    annotations = load_annotations(project_dir)
    for image in test:
        del annotations.images[image]
    save_annotations(project_dir, annotations)
    new = store.create("New", images=test)
    with pytest.raises(CodedError) as caught:
        start(state, runner, task=new.id)
    assert (caught.value.code, caught.value.params) == ("no_images_in_task", {"task": "New"})
    with pytest.raises(TaskNotFound):
        start(state, runner, task=99)
