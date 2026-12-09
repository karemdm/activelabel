"""What a regression project cannot do is refused with a coded error (#619); what it can do now passes."""

import pytest
from api_client import make_client, upload
from sample_images import make_image

from activelabel.sync.constants import SyncError
from activelabel.sync.plan import make_plan


@pytest.fixture
def regression(tmp_path):
    client, state = make_client(tmp_path)
    made = client.post("/api/projects", json={"name": "R", "task": "regression", "classes": ["age"]})
    assert made.status_code == 200, made.text
    assert upload(client, 1, [make_image(tmp_path / "src" / "a.png", seed=1, fmt="PNG")]).status_code == 200
    return client, state


def _refused(response, code):
    assert response.status_code == 400, response.text
    assert response.json()["code"] == code


def test_a_regression_project_is_created_with_its_targets(regression):
    client, _ = regression
    body = client.get("/api/projects/1").json()
    assert body["task"] == "regression" and body["classes"] == ["age"]


def test_data_split_needs_values(regression):
    client, _ = regression
    answer = client.post("/api/projects/1/datasets", json={})
    assert answer.status_code == 400 and answer.json()["code"] == "nothing_to_split"  # no value yet


def test_pre_annotation_is_no_longer_refused(regression):
    """#712: a regression project pre-annotates its values; without a saved model there is nothing to run."""
    client, _ = regression
    answer = client.post("/api/projects/1/preannotations", json={"task": 1, "model": 1})
    assert (answer.status_code, answer.json()["code"]) == (404, "model_not_found")


def test_the_catalogues_offer_regression_models_and_augmentations(regression):
    client, _ = regression
    models = client.get("/api/training/catalog", params={"type": "regression"}).json()["models"]
    assert models and all(m["id"].startswith("reg_") and m["task_kind"] == "regression" for m in models)
    kinds = client.get("/api/training/augmentations", params={"type": "regression"}).json()["kinds"]
    names = {t["name"] for t in kinds["regression"]["techniques"]}
    assert "hflip" in names and not {"random_resized_crop", "mixup", "cutmix", "random_erasing"} & names


def test_the_cvat_synchronisation_is_refused(regression):
    _, state = regression
    with pytest.raises(SyncError) as caught:
        make_plan(state.store, 1, "cvat", None, None, None)  # type: ignore[arg-type]
    assert getattr(caught.value, "code", "") == "cvat_not_for_regression"


def test_importing_from_cvat_as_a_regression_project_is_refused(regression):
    client, _ = regression
    body = {"tool": "cvat", "kind": "project", "remote_id": 1, "name": "x", "task": "regression"}
    _refused(client.post("/api/import", json=body), "cvat_not_for_regression")


def test_the_pre_annotation_overview_of_a_new_regression_project_is_empty(regression):
    client, _ = regression
    answer = client.get("/api/projects/1/preannotations").json()
    assert answer["models"] == [] and answer["runs"] == []
    assert answer["tasks"][0]["unlabeled"] == 1  # the image without values
