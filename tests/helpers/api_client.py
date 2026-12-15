"""A test client for the API alone (no pages), on a temporary workspace."""

from pathlib import Path

from fastapi import FastAPI
from fastapi.testclient import TestClient

from activelabel.core.config import Settings
from activelabel.web.api.curation import active_learning as active_learning_api
from activelabel.web.api.curation import curation as curation_api
from activelabel.web.api.curation import evaluation as evaluation_api
from activelabel.web.api.curation import fiftyone_runs as fiftyone_runs_api
from activelabel.web.api.curation import map_groups as map_groups_api
from activelabel.web.api.curation import mistakenness as mistakenness_api
from activelabel.web.api.curation import scope_actions as scope_actions_api
from activelabel.web.api.curation import similarity as similarity_api
from activelabel.web.api.curation import text_search as text_search_api
from activelabel.web.api.curation import uniqueness as uniqueness_api
from activelabel.web.api.curation import video as video_curation_api
from activelabel.web.api.data import annotate as annotate_api
from activelabel.web.api.data import annotate_tools as annotate_tools_api
from activelabel.web.api.data import annotations as annotations_api
from activelabel.web.api.data import datasets as datasets_api
from activelabel.web.api.data import fiftyone as fiftyone_api
from activelabel.web.api.data import image_list as image_list_api
from activelabel.web.api.data import images as images_api
from activelabel.web.api.data import importing as import_api
from activelabel.web.api.data import labels as labels_api
from activelabel.web.api.data import sync as sync_api
from activelabel.web.api.data import values as values_api
from activelabel.web.api.data import video as video_api
from activelabel.web.api.model import augment_preview as augment_preview_api
from activelabel.web.api.model import batch_predict as batch_predict_api
from activelabel.web.api.model import box_masks as box_masks_api
from activelabel.web.api.model import gradcam as gradcam_api
from activelabel.web.api.model import models as models_api
from activelabel.web.api.model import preannotate as preannotate_api
from activelabel.web.api.model import run_detail as run_detail_api
from activelabel.web.api.model import training as training_api
from activelabel.web.api.model import training_catalog as training_catalog_api
from activelabel.web.api.workspace import backups as backups_api
from activelabel.web.api.workspace import example as example_api
from activelabel.web.api.workspace import features as features_api
from activelabel.web.api.workspace import history as history_api
from activelabel.web.api.workspace import integrity as integrity_api
from activelabel.web.api.workspace import jobs as jobs_api
from activelabel.web.api.workspace import projects as projects_api
from activelabel.web.api.workspace import queue as queue_api
from activelabel.web.api.workspace import tasks as tasks_api
from activelabel.web.core.errors import install_error_handlers
from activelabel.web.core.state import AppState


def make_client(tmp_path: Path, import_root: Path | None = None) -> tuple[TestClient, AppState]:
    state = AppState(Settings(workspace=tmp_path / "ws", import_root=import_root))
    # runs and pre-annotations stay queued: a test that posts one must never start a real environment
    # install or worker (a test that wants the real thing builds its own runner, as the training tests do)
    state.runner.enqueue = lambda project_id, number: None  # type: ignore[method-assign]
    state.runner.enqueue_preannotation = lambda project_id, number: None  # type: ignore[method-assign]
    app = FastAPI()
    app.state.activelabel = state
    install_error_handlers(app)
    app.include_router(example_api.router)
    app.include_router(projects_api.router)
    app.include_router(images_api.router)
    app.include_router(image_list_api.router)
    app.include_router(integrity_api.router)
    app.include_router(jobs_api.router)
    app.include_router(annotations_api.router)
    app.include_router(curation_api.router)
    app.include_router(fiftyone_api.router)
    app.include_router(annotate_api.router)
    app.include_router(annotate_tools_api.router)
    app.include_router(backups_api.router)
    app.include_router(datasets_api.router)
    app.include_router(import_api.router)
    app.include_router(labels_api.router)
    app.include_router(sync_api.router)
    app.include_router(tasks_api.router)
    app.include_router(training_api.router)
    app.include_router(training_catalog_api.router)
    app.include_router(run_detail_api.router)
    app.include_router(models_api.router)
    app.include_router(evaluation_api.router)
    app.include_router(preannotate_api.router)
    app.include_router(augment_preview_api.router)
    app.include_router(batch_predict_api.router)
    app.include_router(gradcam_api.router)
    app.include_router(box_masks_api.router)
    app.include_router(active_learning_api.router)
    app.include_router(similarity_api.router)
    app.include_router(map_groups_api.router)
    app.include_router(scope_actions_api.router)
    app.include_router(mistakenness_api.router)
    app.include_router(fiftyone_runs_api.router)
    app.include_router(uniqueness_api.router)
    app.include_router(text_search_api.router)
    app.include_router(values_api.router)
    app.include_router(video_api.router)
    app.include_router(video_curation_api.router)
    app.include_router(queue_api.router)
    app.include_router(history_api.router)
    app.include_router(features_api.router)
    return TestClient(app), state


def upload(client: TestClient, project_id: int, paths: list[Path], names: list[str] | None = None):
    files = [
        ("files", (name, path.read_bytes()))
        for name, path in zip(names or [p.name for p in paths], paths, strict=True)
    ]
    return client.post(f"/api/projects/{project_id}/images", files=files)
