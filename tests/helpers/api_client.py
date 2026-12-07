"""A test client for the API alone (no pages), on a temporary workspace."""

from pathlib import Path

from fastapi import FastAPI
from fastapi.testclient import TestClient

from activelabel.core.config import Settings
from activelabel.web import (
    active_learning_api,
    annotate_api,
    annotations_api,
    backups_api,
    box_masks_api,
    curation_api,
    datasets_api,
    evaluation_api,
    features_api,
    fiftyone_api,
    fiftyone_runs_api,
    images_api,
    import_api,
    integrity_api,
    jobs_api,
    labels_api,
    mistakenness_api,
    models_api,
    preannotate_api,
    projects_api,
    queue_api,
    similarity_api,
    sync_api,
    tasks_api,
    text_search_api,
    training_api,
    uniqueness_api,
    values_api,
    video_api,
    video_curation_api,
)
from activelabel.web.errors import install_error_handlers
from activelabel.web.state import AppState


def make_client(tmp_path: Path, import_root: Path | None = None) -> tuple[TestClient, AppState]:
    state = AppState(Settings(workspace=tmp_path / "ws", import_root=import_root))
    # runs and pre-annotations stay queued: a test that posts one must never start a real environment
    # install or worker (a test that wants the real thing builds its own runner, as the training tests do)
    state.runner.enqueue = lambda project_id, number: None  # type: ignore[method-assign]
    state.runner.enqueue_preannotation = lambda project_id, number: None  # type: ignore[method-assign]
    app = FastAPI()
    app.state.activelabel = state
    install_error_handlers(app)
    app.include_router(projects_api.router)
    app.include_router(images_api.router)
    app.include_router(integrity_api.router)
    app.include_router(jobs_api.router)
    app.include_router(annotations_api.router)
    app.include_router(curation_api.router)
    app.include_router(fiftyone_api.router)
    app.include_router(annotate_api.router)
    app.include_router(backups_api.router)
    app.include_router(datasets_api.router)
    app.include_router(import_api.router)
    app.include_router(labels_api.router)
    app.include_router(sync_api.router)
    app.include_router(tasks_api.router)
    app.include_router(training_api.router)
    app.include_router(models_api.router)
    app.include_router(evaluation_api.router)
    app.include_router(preannotate_api.router)
    app.include_router(box_masks_api.router)
    app.include_router(active_learning_api.router)
    app.include_router(similarity_api.router)
    app.include_router(mistakenness_api.router)
    app.include_router(fiftyone_runs_api.router)
    app.include_router(uniqueness_api.router)
    app.include_router(text_search_api.router)
    app.include_router(values_api.router)
    app.include_router(video_api.router)
    app.include_router(video_curation_api.router)
    app.include_router(queue_api.router)
    app.include_router(features_api.router)
    return TestClient(app), state


def upload(client: TestClient, project_id: int, paths: list[Path], names: list[str] | None = None):
    files = [
        ("files", (name, path.read_bytes()))
        for name, path in zip(names or [p.name for p in paths], paths, strict=True)
    ]
    return client.post(f"/api/projects/{project_id}/images", files=files)
