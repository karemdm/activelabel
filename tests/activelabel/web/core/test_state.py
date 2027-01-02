"""The shared state: lookups that answer with readable HTTP errors."""

from __future__ import annotations

import threading
from pathlib import Path
from types import SimpleNamespace

import pytest
from races import start_blocked

from activelabel.core.config import Settings
from activelabel.images.manifest import ImageRecord, Manifest
from activelabel.web.core.errors import ApiError, status_of
from activelabel.web.core.state import AppState
from activelabel.workspace.projects import ProjectNotFound


@pytest.fixture
def state(tmp_path: Path) -> AppState:
    return AppState(Settings(workspace=tmp_path / "ws"))


def test_missing_project_is_a_404_with_a_code(state: AppState) -> None:
    with pytest.raises(ProjectNotFound) as caught:
        state.project(99)
    assert (status_of(caught.value), caught.value.code) == (404, "project_not_found")


def test_manifest_with_images_refuses_an_empty_project(state: AppState) -> None:
    project = state.store.create("Cats", "", "classification", ["cat"])
    with pytest.raises(ApiError) as caught:
        state.manifest_with_images(project.id)
    assert (caught.value.status_code, caught.value.code) == (400, "no_images")


def test_manifest_with_images_tells_excluded_images_from_no_images(state: AppState) -> None:
    project = state.store.create("Cats", "", "classification", ["cat"])
    Manifest(state.store.dir(project.id)).add([ImageRecord("a", "a.png", "images/a.png", 8, 8, 1, "t")])
    Manifest(state.store.dir(project.id)).set_status(["a"], "excluded")
    with pytest.raises(ApiError) as caught:
        state.manifest_with_images(project.id)
    assert (caught.value.status_code, caught.value.code) == (400, "all_images_excluded")
    assert caught.value.params == {"count": 1}


def test_busy_is_quiet_for_an_idle_project(state: AppState) -> None:
    project = state.store.create("Cats", "", "classification", ["cat"])
    assert state.busy(project.id) is None
    assert state.busy(project.id, training=True) is None


def test_busy_refuses_while_a_job_runs(state: AppState) -> None:
    project = state.store.create("Cats", "", "classification", ["cat"])
    release = threading.Event()
    state.jobs.submit(project.id, "analyze", lambda progress: release.wait(5) and {})
    try:
        with pytest.raises(ApiError) as caught:
            state.busy(project.id)
        assert (caught.value.status_code, caught.value.code) == (409, "busy")
    finally:
        release.set()
        state.jobs.shutdown()


def _stop(asked: list[str], stop: threading.Event) -> None:
    asked.append("owner")
    stop.set()


def test_cancel_job_hands_a_runner_job_to_its_owner(state: AppState) -> None:
    stop, asked = threading.Event(), []
    job_id = state.runner.enqueue_tool(
        1, "analysis", lambda progress: stop.wait(5), {}, device="cpu", on_cancel=lambda: _stop(asked, stop)
    )
    assert state.cancel_job(job_id).id == job_id and asked == ["owner"]


def test_cancel_job_asks_a_light_job_to_stop(state: AppState) -> None:
    stop = threading.Event()
    job = state.jobs.submit(1, "sync", lambda progress: stop.wait(5))
    try:
        assert state.cancel_job(job.id) is job
    finally:
        stop.set()


def test_cancel_job_of_an_unknown_id_raises_key_error(state: AppState) -> None:
    with pytest.raises(KeyError):
        state.cancel_job("nothing")
    state.runner.shutdown()


def test_idle_holds_the_admission_lock_so_no_job_is_queued_inside_the_block(state: AppState) -> None:
    errors: list[BaseException] = []
    with state.idle(1, training=True):  # a direct write of the project's files in progress
        submitting = start_blocked(lambda: state.jobs.submit_if_idle(1, "pull", lambda progress: {}), errors)
    submitting.join(5)
    assert not errors and len(state.jobs.list(1)) == 1


def test_idle_refuses_a_busy_project_with_a_409(state: AppState) -> None:
    gate = threading.Event()
    state.jobs.submit(1, "import", lambda progress: gate.wait(5) and {})
    with pytest.raises(ApiError) as caught, state.idle(1):
        pass
    gate.set()
    assert (caught.value.status_code, caught.value.code) == (409, "busy")


def test_an_export_or_a_thumbnail_rebuild_does_not_move_updated_but_other_jobs_do(state: AppState) -> None:
    """An export or a thumbnail rebuild leaves "Updated" as it is; any other job moves it."""
    project = state.store.create("Cats", "", "classification", ["cat"])
    touched: list[int] = []
    state.store.touch = touched.append  # type: ignore[method-assign]
    for kind in ("project_export", "dataset_export", "rebuild_thumbnails"):
        state.job_finished(SimpleNamespace(kind=kind, project_id=project.id))  # type: ignore[arg-type]
    assert touched == []
    state.job_finished(SimpleNamespace(kind="similarity", project_id=project.id))  # type: ignore[arg-type]
    assert touched == [project.id]


def test_existing_holds_the_admission_lock_and_refuses_a_missing_project(state: AppState) -> None:
    """A small write of a project's files runs under the lock a delete takes, or answers 404 (#4533)."""
    project = state.store.create("Cats", "", "classification", ["cat"])
    held: list[bool] = []
    with state.existing(project.id):
        lock = state.jobs.admission(project.id)
        other = threading.Thread(target=lambda: held.append(lock.acquire(timeout=0.05)))
        other.start()
        other.join(5)
    assert held == [False]
    with pytest.raises(ProjectNotFound), state.existing(99):
        pytest.fail("the block runs only for a project that exists")
