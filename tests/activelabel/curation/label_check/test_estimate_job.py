import json
from types import SimpleNamespace

import numpy as np
import pytest
from label_estimate_cases import estimate_project
from training_fakes import saved_model_project, wait_for

from activelabel.core.errors import CodedError
from activelabel.curation.label_check import estimate_job
from activelabel.curation.label_check import job as label_check_job
from activelabel.images.curation_record import curation_path
from activelabel.images.similarity_index import SimilarityStore
from activelabel.jobs.jobs import RecordedFailure
from activelabel.labels.model import Label, load_annotations, save_annotations
from activelabel.labels.tasks import Task
from activelabel.training.models.store import ModelStore

FINISHED = ("done", "failed", "cancelled")


@pytest.fixture
def setup(tmp_path, monkeypatch):
    """A classification project with embeddings and no model (FiftyOne off)."""
    client, state, runner, ids = estimate_project(tmp_path)
    monkeypatch.setattr(estimate_job.optional, "FIFTYONE", False)
    yield state, runner, ids
    runner.shutdown()


def broken_rows(*args):
    raise ZeroDivisionError("division by zero")


def start(state, runner):
    return estimate_job.start(runner, state.project(1), state.store.dir(1))


def finished(state):
    return lambda: (s := label_check_job.store(state.store.dir(1)).read()).get("status") in FINISHED and s


def refused(state, runner):
    with pytest.raises(CodedError) as error:
        start(state, runner)
    return error.value


def test_without_a_saved_model_there_is_no_trained_model(setup):
    state, runner, _ = setup
    assert estimate_job.trained_model(runner, 1, state.store.dir(1)) is None


def test_the_trained_model_is_the_current_one_else_the_newest(tmp_path, monkeypatch):
    client, state, runner = saved_model_project(tmp_path)
    try:
        project_dir = state.store.dir(1)
        assert estimate_job.trained_model(runner, 1, project_dir) == 1
        (ModelStore(project_dir).dir / "current.json").unlink()
        assert estimate_job.trained_model(runner, 1, project_dir) == 1  # the newest that can predict
    finally:
        runner.shutdown()


def test_the_automatic_model_skips_a_current_model_that_cannot_predict(tmp_path):
    """#2250: a current YOLO model (Ultralytics cannot predict here) is passed over for one that can."""
    client, state, runner = saved_model_project(tmp_path)
    try:
        project_dir = state.store.dir(1)
        models = ModelStore(project_dir)
        yolo = models.path(2)
        yolo.mkdir(parents=True)
        (yolo / "model.json").write_text(json.dumps({"number": 2, "model": "yolo26n"}), encoding="utf-8")
        (models.dir / "current.json").write_text(json.dumps({"model": 2}), encoding="utf-8")
        assert models.current() == 2
        assert estimate_job.trained_model(runner, 1, project_dir) == 1
        (models.path(1) / "model.json").unlink()
        assert estimate_job.trained_model(runner, 1, project_dir) is None  # only the YOLO one is left
    finally:
        runner.shutdown()


def test_the_estimate_finds_the_mislabelled_image(setup):
    state, runner, ids = setup
    queued = start(state, runner)
    assert queued["status"] == "queued" and queued["source"] == "estimate" and queued["model"] is None
    done = wait_for(finished(state))
    assert done["status"] == "done", done.get("error")
    assert done["source"] == "estimate" and done["checked"] == 8 == len(done["scores"])
    assert done["seen_in_training"] == 0 and done["unreadable"] == []
    row = done["scores"][ids[0]]
    assert row["issue"] is True and row["suggested"] == "a" and row["mistakenness"] > 0.5
    assert [i for i, r in done["scores"].items() if r["issue"]] == [ids[0]]
    assert set(row) == {
        "mistakenness",
        "missing",
        "spurious",
        "hardness",
        "issue",
        "suggested",
        "confidence",
        "own",
    }
    assert label_check_job.state_of(runner, state.store.dir(1))["source"] == "estimate"


def test_near_duplicates_count_as_one_image(setup):
    state, runner, ids = setup
    duplicates = {ids[4]: ids[2], ids[6]: ids[2]}  # the three a images left are one group
    curation_path(state.store.dir(1)).write_text(json.dumps({"duplicate_of": duplicates}))
    error = refused(state, runner)
    assert error.code == "label_estimate_not_enough" and error.params == {"classes": 2, "groups": 3}


def test_the_frames_of_a_video_are_one_group(setup):
    """#4438: frames of one video are one group, as in the data split, with their near duplicates."""
    state, runner, ids = setup
    project_dir = state.store.dir(1)
    state.manifest(1).update({i: {"video": "V"} for i in ids[:3]})
    curation_path(project_dir).write_text(json.dumps({"duplicate_of": {ids[5]: ids[2]}}))
    kept, _, _, groups = estimate_job.inputs(state.project(1), project_dir)
    assert kept == ids
    assert groups == [ids[0]] * 3 + [ids[3], ids[4], ids[0], ids[6], ids[7]]


def test_images_without_labels_or_with_an_old_class_are_left_out(setup):
    state, runner, ids = setup
    project_dir = state.store.dir(1)
    annotations = load_annotations(project_dir)
    del annotations.images[ids[1]]
    annotations.images[ids[3]] = [Label("gone")]
    save_annotations(project_dir, annotations)
    kept, vectors, labels, groups = estimate_job.inputs(state.project(1), project_dir)
    assert ids[1] not in kept and ids[3] not in kept and len(kept) == 6 == len(vectors)
    assert groups == kept and labels[0] == "b"


def test_the_estimate_needs_the_similarity_map(setup):
    state, runner, _ = setup
    SimilarityStore(state.store.dir(1)).clear()
    assert refused(state, runner).code == "similarity_map_needed"


def test_the_estimate_needs_labelled_images_with_embeddings(setup):
    state, runner, _ = setup
    SimilarityStore(state.store.dir(1)).save_vectors(["other"], np.ones((1, 8)), "fake")
    assert refused(state, runner).code == "no_labelled_images"


def test_the_estimate_is_for_a_classification_only(setup):
    state, _, _ = setup
    project = SimpleNamespace(task=Task.DETECTION, classes=["a", "b"])
    with pytest.raises(CodedError) as error:
        estimate_job.inputs(project, state.store.dir(1))
    assert error.value.code == "label_check_needs_model"


def test_a_failure_is_recorded(setup, monkeypatch):
    state, _, _ = setup
    store = label_check_job.store(state.store.dir(1))
    store.update(status="queued")
    monkeypatch.setattr(estimate_job.estimate, "estimate_rows", broken_rows)
    with pytest.raises(RecordedFailure):
        estimate_job.run(state.project(1), state.store.dir(1), SimpleNamespace(check=lambda: None))
    saved = store.read()
    assert saved["status"] == "failed" and "division by zero" in saved["error"]


def test_a_cancelled_estimate_does_not_run(setup):
    state, _, _ = setup
    store = label_check_job.store(state.store.dir(1))
    store.update(status="cancelled")
    estimate_job.run(state.project(1), state.store.dir(1), SimpleNamespace(check=lambda: None))
    assert store.read() == {"status": "cancelled"}


def test_a_check_saved_before_the_estimate_is_from_a_model(setup):
    state, runner, _ = setup
    store = label_check_job.store(state.store.dir(1))
    assert label_check_job.state_of(runner, state.store.dir(1)) == {}
    store.update(status="done", scores={})
    assert label_check_job.state_of(runner, state.store.dir(1))["source"] == "model"


def test_an_estimate_limited_to_a_scope_keeps_its_rows_only(setup):
    state, runner, ids = setup
    scope = {"group": 0, "drawn": "", "name": "Cluster 1", "ids": ids[:2]}
    assert estimate_job.start(runner, state.project(1), state.store.dir(1), scope)["scope"] == scope
    done = wait_for(finished(state))
    assert done["status"] == "done", done.get("error")
    assert sorted(done["scores"]) == sorted(ids[:2]) and done["checked"] == 2
    assert done["scores"][ids[0]]["issue"] is True
    with pytest.raises(CodedError):
        estimate_job.start(runner, state.project(1), state.store.dir(1), {**scope, "ids": ["nope"]})
