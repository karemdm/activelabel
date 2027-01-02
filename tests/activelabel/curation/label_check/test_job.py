import json
import uuid

import fiftyone as fo
import pytest
from training_fakes import save_fold_model, saved_model_project, tmp_dirs, wait_for

from activelabel.core.errors import CodedError
from activelabel.curation.label_check import check as label_check
from activelabel.curation.label_check import job as label_job
from activelabel.curation.label_check import view as label_check_view
from activelabel.curation.runs import fiftyone_runs
from activelabel.fiftyone_bridge import datasets as bridge_datasets
from activelabel.fiftyone_bridge import push
from activelabel.labels.model import load_annotations, save_annotations
from activelabel.training.models.store import ModelNotFound, ModelStore

FINISHED = ("done", "failed", "cancelled")


class Spy:
    """Wraps ``label_check.score``: remembers its arguments and gives the real rows."""

    def __init__(self, real):
        self.real = real
        self.calls = []

    def __call__(self, *args):
        self.calls.append(args)
        return self.real(*args)


@pytest.fixture
def project(tmp_path):
    """A project with 8 labeled images and a saved model m1, whose runner has fake workers."""
    client, state, runner = saved_model_project(tmp_path)
    yield client, state, runner
    runner.shutdown()


@pytest.fixture
def setup(project, monkeypatch):
    """The same project with FiftyOne off and the scoring watched."""
    client, state, runner = project
    score = Spy(label_job.label_check.score)
    monkeypatch.setattr(label_job.label_check, "score", score)
    monkeypatch.setattr(label_job.optional, "FIFTYONE", False)
    return client, state, runner, score


def current(state):
    return label_job.store(state.store.dir(1)).read()


def finished(state):
    return lambda: (s := current(state)).get("status") in FINISHED and s


def start(state, runner, device="auto", model=1, out_of_fold=False):
    return label_job.start(runner, state.project(1), state.store.dir(1), model, device, out_of_fold)


def block(runner):
    """Occupy the lane until the returned gate gets an item."""
    gate: list[bool] = []
    blocker = runner.enqueue_tool(1, "block", lambda progress: wait_for(lambda: progress.check() or gate, 30))
    return gate, blocker


def test_the_labelled_images_are_the_active_ones_that_have_labels(setup):
    client, state, runner, _ = setup
    project_dir = state.store.dir(1)
    ids = sorted(r.id for r in state.manifest(1).active())
    annotations = load_annotations(project_dir)
    del annotations.images[ids[0]]
    save_annotations(project_dir, annotations)
    state.manifest(1).set_status([ids[1]], "excluded")
    items = label_job.labelled_images(project_dir)
    assert sorted(i["id"] for i in items) == ids[2:]
    assert all(i["path"].endswith(".png") for i in items)


def test_an_image_with_a_pre_annotation_to_review_is_not_checked(setup):
    client, state, runner, _ = setup
    project_dir = state.store.dir(1)
    ids = sorted(r.id for r in state.manifest(1).active())
    annotations = load_annotations(project_dir)
    annotations.images[ids[0]][0].score = 0.9  # a model's suggestion: not ground truth yet
    save_annotations(project_dir, annotations)
    assert sorted(i["id"] for i in label_job.labelled_images(project_dir)) == ids[1:]


def test_the_check_predicts_then_scores_the_labelled_images(setup):
    client, state, runner, score = setup
    queued = start(state, runner)
    assert queued["status"] == "queued" and queued["job"] and queued["model"] == 1
    done = wait_for(finished(state))
    assert done["status"] == "done", done.get("error")
    assert len(done["scores"]) == 8 and done["checked"] == 8
    job = wait_for(lambda: (j := runner.tool_job(queued["job"])) and j.status == "done" and j)
    suspects = sum(label_check.is_suspect(r) for r in done["scores"].values())
    assert job.result == {"images": 8, "suspects": suspects}  # what the Activity says of the check (#4581)
    assert done["phase"] == "" and done["unreadable"] == []
    row = next(iter(done["scores"].values()))
    assert set(row) == {
        "mistakenness",
        "missing",
        "spurious",
        "hardness",
        "issue",
        "suggested",
        "confidence",
        "own",
        "part",
    }
    assert {r["part"] for r in done["scores"].values()} <= {"train", "val", "test"}
    assert done["seen_in_training"] == sum(r["part"] == "train" for r in done["scores"].values()) > 0
    assert 0 <= row["mistakenness"] <= 1 and row["hardness"] is not None and done["fiftyone_error"] == ""
    ((task, truth, predictions, logits, classes),) = score.calls
    assert task.value == "classification" and classes == ["a", "b"] and len(truth) == 8
    assert len(predictions) == 8 and set(logits) == set(predictions)  # a classification asks for the logits
    labelled = [v for v in predictions.values() if v]
    assert len(labelled) == 7 and all([lab.label for lab in v] == ["a"] for v in labelled)  # none for image 1
    spec = json.loads((state.store.dir(1) / "models" / "m1" / "predict_spec.json").read_text())
    assert spec["logits"] is True and spec["device"] == "auto" and spec["keep"] is None
    assert spec["threshold"] == label_job.CONFIDENCE and len(spec["items"]) == 8
    assert "torch" in runner.environment.ensured[-1]
    assert (state.store.dir(1) / "mistakenness.log").exists()
    wait_for(lambda: tmp_dirs(runner) == [])
    assert label_job.state_of(runner, state.store.dir(1))["status"] == "done"


def test_the_job_is_of_the_chosen_device_lane(setup):
    client, state, runner, _ = setup
    job = runner.tool_job(start(state, runner, "cpu")["job"])
    assert job.kind == label_job.KIND and job.device == "cpu"
    assert wait_for(finished(state))["status"] == "done"


def test_images_the_worker_cannot_read_are_listed(setup):
    client, state, runner, score = setup
    start(state, runner, "skip")
    done = wait_for(finished(state))
    assert done["status"] == "done" and len(done["unreadable"]) == 1
    assert done["unreadable"][0] not in done["scores"]


def test_without_labelled_images_it_does_not_start(setup):
    client, state, runner, _ = setup
    project_dir = state.store.dir(1)
    annotations = load_annotations(project_dir)
    annotations.images.clear()
    save_annotations(project_dir, annotations)
    with pytest.raises(CodedError) as caught:
        start(state, runner)
    assert caught.value.code == "no_labelled_images"
    assert current(state) == {}


def test_an_unknown_model_does_not_start(setup):
    client, state, runner, _ = setup
    with pytest.raises(ModelNotFound):
        start(state, runner, model=9)
    assert current(state) == {}


def test_labels_removed_after_queueing_fail_the_job(setup):
    client, state, runner, score = setup
    gate, _ = block(runner)
    start(state, runner)
    project_dir = state.store.dir(1)
    annotations = load_annotations(project_dir)
    annotations.images.clear()
    save_annotations(project_dir, annotations)
    gate.append(True)
    failed = wait_for(finished(state))
    assert failed["status"] == "failed" and "label" in failed["error"].lower() and score.calls == []


def test_a_worker_failure_is_kept(setup):
    client, state, runner, score = setup
    start(state, runner, "fail")
    failed = wait_for(finished(state))
    assert failed["status"] == "failed" and "too strict" in failed["error"]
    assert failed["phase"] == "" and score.calls == []
    wait_for(lambda: tmp_dirs(runner) == [])


def test_cancel_while_queued_never_starts(setup):
    client, state, runner, score = setup
    gate, blocker = block(runner)
    start(state, runner)
    assert label_job.cancel(runner, 1, state.store.dir(1))["status"] == "cancelled"
    gate.append(True)
    wait_for(lambda: runner.tool_job(blocker).status == "done")
    assert current(state)["status"] == "cancelled"
    assert label_job.cancel(runner, 1, state.store.dir(1))["status"] == "cancelled"  # nothing to cancel
    assert score.calls == []


def test_the_queue_cancel_button_on_a_waiting_job(setup):
    client, state, runner, score = setup
    gate, blocker = block(runner)
    data = start(state, runner)
    assert runner.cancel_job(data["job"]) is True
    assert current(state)["status"] == "cancelled"
    gate.append(True)
    wait_for(lambda: runner.tool_job(blocker).status == "done")
    assert score.calls == []


def test_cancelling_a_running_check_kills_its_worker(setup):
    client, state, runner, score = setup
    data = start(state, runner, "slow")
    wait_for(lambda: current(state).get("phase") == "predicting")
    assert runner.cancel_job(data["job"]) is True
    cancelled = wait_for(finished(state))
    assert cancelled["status"] == "cancelled" and cancelled["phase"] == "" and score.calls == []
    wait_for(lambda: tmp_dirs(runner) == [])


def test_cancelling_a_running_check_from_its_page(setup):
    client, state, runner, score = setup
    start(state, runner, "slow")
    wait_for(lambda: current(state).get("phase") == "predicting")
    label_job.cancel(runner, 1, state.store.dir(1))
    assert wait_for(finished(state))["status"] == "cancelled"


def test_the_previous_scores_stay_when_a_new_check_is_cancelled(setup):
    client, state, runner, _ = setup
    start(state, runner)
    first = wait_for(finished(state))
    gate, _ = block(runner)
    start(state, runner)
    label_job.cancel(runner, 1, state.store.dir(1))
    gate.append(True)
    assert current(state)["status"] == "cancelled" and current(state)["scores"] == first["scores"]


def test_a_job_left_by_a_previous_start_is_interrupted(setup):
    client, state, runner, _ = setup
    label_job.store(state.store.dir(1)).update(status="running", job="gone")
    shown = label_job.state_of(runner, state.store.dir(1))
    assert shown["status"] == "failed" and shown["error"] == "interrupted"
    assert label_job.state_of(runner, state.store.dir(2)) == {}


def database_down(*args, **kwargs):
    raise RuntimeError("database down")


def test_out_of_fold_each_image_is_scored_by_the_model_of_its_fold(setup):
    client, state, runner, score = setup
    created = client.post(
        "/api/projects/1/datasets", json={"kfold": 2, "split": {"train": 0, "val": 0, "test": 0}}
    )
    assert created.status_code == 200, created.text
    first, second = (save_fold_model(client, state, runner, 2, fold) for fold in (0, 1))
    queued = start(state, runner, model=first, out_of_fold=True)
    assert queued["out_of_fold"] is True
    done = wait_for(finished(state))
    assert done["status"] == "done", done.get("error")
    assert len(done["scores"]) == 8 and done["seen_in_training"] == 0
    assert {r["part"] for r in done["scores"].values()} == {"val"}
    specs = [
        json.loads((state.store.dir(1) / "models" / f"m{n}" / "predict_spec.json").read_text())
        for n in (first, second)
    ]
    assert sorted(len(spec["items"]) for spec in specs) == [4, 4]  # each model saw only its own fold


def test_out_of_fold_without_models_of_every_fold_does_not_start(setup):
    client, state, runner, score = setup
    with pytest.raises(CodedError) as caught:
        start(state, runner, out_of_fold=True)
    assert caught.value.code == "out_of_fold_unavailable" and current(state) == {}


def test_a_failure_showing_the_check_in_fiftyone_keeps_the_scores(setup, monkeypatch):
    client, state, runner, score = setup
    monkeypatch.setattr(label_job.optional, "FIFTYONE", True)
    monkeypatch.setattr(label_check_view.optional, "FIFTYONE", True)
    monkeypatch.setattr(label_check_view.push, "sync_dataset", database_down)
    start(state, runner)
    done = wait_for(finished(state))
    assert done["status"] == "done" and len(done["scores"]) == 8
    assert "database down" in done["fiftyone_error"]


@pytest.mark.integration
def test_the_check_is_shown_in_fiftyone(project, monkeypatch):
    client, state, runner = project
    name = f"test-mistakenness-{uuid.uuid4().hex[:8]}"
    monkeypatch.setattr(bridge_datasets, "dataset_name", lambda project_dir, pid: name)
    monkeypatch.setattr(push, "dataset_name", lambda project_dir, pid: name)
    start(state, runner)
    try:
        done = wait_for(finished(state), timeout=180)
        assert done["status"] == "done" and done["fiftyone_error"] == "", done
        assert len(done["scores"]) == 8 and all(s["hardness"] is not None for s in done["scores"].values())
        dataset = fo.load_dataset(name)
        assert dataset.has_sample_field("hardness") and dataset.has_sample_field("label_issue")
        config = dataset.get_run_info(fiftyone_runs.RUN_KEYS["mistakenness"]).config.serialize()
        assert config["images"] == 8 and "hardness" in config["fields"]
    finally:
        if fo.dataset_exists(name):
            fo.delete_dataset(name)


def test_a_mapped_classification_model_is_compared_by_its_labels_only(setup, monkeypatch):
    """#728: a public ImageNet network answers in its 1000 categories, not in the project's classes."""
    client, state, runner, score = setup
    card = ModelStore(state.store.dir(1)).add_public("imagenet_resnet50", {"goldfish": "a"}, ["a", "b"])
    asked = []
    monkeypatch.setattr(runner, "predict", lambda *args, **kwargs: asked.append(kwargs))
    start(state, runner, model=card["number"])
    done = wait_for(finished(state))
    assert done["status"] == "done", done.get("error")
    assert asked == [{"logits": False}]
    ((_task, _truth, _predictions, logits, classes),) = score.calls
    assert logits is None and classes == ["a"]


def test_a_check_limited_to_a_scope_predicts_on_its_images_only(setup):
    client, state, runner, score = setup
    ids = sorted(r.id for r in state.manifest(1).active())
    scope = {"group": None, "drawn": "g1", "name": "Night", "ids": ids[:3]}
    queued = label_job.start(runner, state.project(1), state.store.dir(1), 1, "auto", False, scope)
    assert queued["scope"] == scope
    done = wait_for(finished(state))
    assert done["status"] == "done", done.get("error")
    assert sorted(done["scores"]) == ids[:3] and done["checked"] == 3
    ((_, truth, _, _, _),) = score.calls
    assert sorted(truth) == ids[:3]
    with pytest.raises(CodedError):
        empty = {**scope, "ids": []}
        label_job.start(runner, state.project(1), state.store.dir(1), 1, "auto", False, empty)
