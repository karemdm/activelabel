import pytest
from training_fakes import save_fold_model, saved_model_project

from activelabel.core.errors import CodedError
from activelabel.curation.label_check import folds, parts
from activelabel.datasets.store import DatasetStore


@pytest.fixture
def project(tmp_path):
    """A project with 8 labeled images, model m1 (no folds) and a 2-fold version 2."""
    client, state, runner = saved_model_project(tmp_path)
    created = client.post(
        "/api/projects/1/datasets", json={"kfold": 2, "split": {"train": 0, "val": 0, "test": 0}}
    )
    assert created.status_code == 200, created.text
    yield client, state, runner
    runner.shutdown()


def test_a_model_without_a_k_fold_version_cannot_be_checked_out_of_fold(project):
    client, state, runner = project
    project_dir = state.store.dir(1)
    assert folds.fold_models(project_dir, 1) == {}
    assert folds.offer(project_dir, 1) == {"available": False, "folds": 0, "models": {}}
    with pytest.raises(CodedError) as caught:
        folds.plan(project_dir, 1)
    assert caught.value.code == "out_of_fold_unavailable"


def test_every_fold_needs_a_model_and_each_scores_its_own_validation_images(project):
    client, state, runner = project
    project_dir = state.store.dir(1)
    first = save_fold_model(client, state, runner, 2, 0)
    offer = folds.offer(project_dir, first)
    assert offer == {"available": False, "folds": 2, "models": {0: first}}
    second = save_fold_model(client, state, runner, 2, 1)
    assert folds.offer(project_dir, first) == {"available": True, "folds": 2, "models": {0: first, 1: second}}
    plan = folds.plan(project_dir, second)
    assert set(plan) == {first, second} and not set(plan[first]) & set(plan[second])
    assert len(plan[first]) + len(plan[second]) == 8
    newer = save_fold_model(client, state, runner, 2, 0)  # the latest model of a fold is the one used
    assert folds.fold_models(project_dir, first)[0] == newer


def test_a_deleted_version_keeps_the_folds_and_the_parts_of_its_models(project):
    client, state, runner = project
    project_dir = state.store.dir(1)
    first = save_fold_model(client, state, runner, 2, 0)
    second = save_fold_model(client, state, runner, 2, 1)
    before = folds.plan(project_dir, second)
    DatasetStore(project_dir).delete(2)
    assert folds.offer(project_dir, first) == {"available": True, "folds": 2, "models": {0: first, 1: second}}
    assert folds.plan(project_dir, second) == before
    card = {"dataset": 2, "fold": 0}
    assert set(parts.parts_of(project_dir, card).values()) == {"train", "val"}
    assert {i for i, part in parts.parts_of(project_dir, card).items() if part == "val"} == set(before[first])
