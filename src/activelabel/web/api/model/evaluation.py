"""HTTP API of the model evaluation: a saved model's metrics on one part of a dataset version (#611)."""

from __future__ import annotations

import logging
from typing import Any

from fastapi import APIRouter

from activelabel.core.errors import CodedError
from activelabel.curation.evaluation import job as evaluation_job
from activelabel.datasets.store import DatasetNotFound
from activelabel.training.environment import devices
from activelabel.training.models.store import ModelNotFound, ModelStore
from activelabel.web.core.api_common import STATE, Body
from activelabel.web.core.errors import ApiError, bad_request, need_fiftyone
from activelabel.web.core.state import AppState
from activelabel.web.core.training_runs import leak_alerts
from activelabel.workspace.projects import ProjectNotFound

LOG = logging.getLogger(__name__)
router = APIRouter(prefix="/api")


class StartBody(Body):
    """Body of POST /projects/{id}/models/{n}/evaluation."""

    device: str = "auto"
    version: int | None = None
    part: str | None = None
    fold: int | None = None
    tta: bool = False  # test-time augmentation (#325): the image and its mirror image, merged
    task: int | None = None  # a task to evaluate on instead of a part of a version (#4204)


def _model_dir(state: AppState, project_id: int, model: int) -> Any:
    """The folder of the project, after checking the model exists.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        model: Number of the saved model.

    Returns:
        The folder of the project.

    Raises:
        ApiError: 404 ``model_not_found``.
    """
    state.project(project_id)  # 404 for an unknown project
    project_dir = state.store.dir(project_id)
    ModelStore(project_dir).get(model)
    return project_dir


@router.get("/projects/{project_id}/models/{model}/evaluation")
def evaluation_state(project_id: int, model: int, state: AppState = STATE) -> dict[str, Any]:
    """The evaluation of a model: state of the job and, once done, its result.

    Args:
        project_id: Id of the project.
        model: Number of the saved model.
        state: The shared state of the application.

    Returns:
        The saved entry (job fields and ``result``; only ``active`` when it was never evaluated); ``active``
        is the number of the model being evaluated now, or None. A result measured on the test part of a
        version with near-identical images in other parts has ``alerts`` (``test_leaks``, as the runs have).

    Raises:
        ApiError: 404 ``model_not_found``.
    """
    project_dir = _model_dir(state, project_id, model)
    entry = evaluation_job.state_of(state.runner, project_dir, model)
    result = entry.get("result")
    if isinstance(result, dict) and result.get("part") == "test" and isinstance(result.get("version"), int):
        alerts = leak_alerts(project_dir, result["version"])
        if alerts:
            return {**entry, "result": {**result, "alerts": alerts}}
    return entry


@router.get("/projects/{project_id}/models/{model}/evaluation/images/{image_id}")
def evaluation_image(project_id: int, model: int, image_id: str, state: AppState = STATE) -> dict[str, Any]:
    """What the evaluation of a model found on one of its worst images: the objects right and wrong (#2545).

    Args:
        project_id: Id of the project.
        model: Number of the saved model.
        image_id: Id of the image.
        state: The shared state of the application.

    Returns:
        ``{"kind", "note"}`` (:func:`activelabel.curation.evaluation.job.image_note`): for objects the
        ``note`` has ``fp``, ``fn`` and the ``boxes`` (``status`` ``tp``, ``fp`` or ``fn``, ``label``,
        ``score`` and a relative ``bbox`` or ``polygons``); for a classification the real class, the
        predicted one and its score.

    Raises:
        ApiError: 404 ``model_not_found``, or ``evaluation_image_not_found`` when the image is not among the
            worst images of the saved result.
    """
    project_dir = _model_dir(state, project_id, model)
    found = evaluation_job.image_note(project_dir, model, image_id)
    if found is None:
        raise ApiError(404, "evaluation_image_not_found", "The evaluation has nothing on this image.")
    return found


@router.post("/projects/{project_id}/models/{model}/evaluation")
def start_evaluation(
    project_id: int, model: int, body: StartBody | None = None, state: AppState = STATE
) -> dict[str, Any]:
    """Queue the evaluation of a model (the lane of the chosen device in the global queue).

    Args:
        project_id: Id of the project.
        model: Number of the saved model.
        body: The device (``auto``, ``cpu``, ``cuda:N`` or ``mps``) and, to change what is evaluated, the
            dataset version, its part (``train``, ``val`` or ``test``) and fold. Without them: the version
            the model was trained on, its ``test`` part (``val`` when that is empty). ``tta`` asks for
            test-time augmentation (off by default). ``task`` evaluates on the images of a task instead
            (#4204): the same evaluation, on its images a person labeled or reviewed; it goes without a
            version, part or fold.
        state: The shared state of the application.

    Returns:
        The model's saved entry, queued.

    Raises:
        ApiError: 404 ``model_not_found`` or ``dataset_not_found``; 400 for a device that is not here, a model
            that cannot predict on this project, a project type FiftyOne cannot evaluate
            (``evaluation_task_unsupported``) or a part or fold that does not fit; 409
            ``evaluation_running`` when a model is being evaluated, ``no_images_in_part`` and
            ``no_dataset_version``; 501 ``fiftyone_not_installed`` without FiftyOne (the evaluation is
            FiftyOne's). A task: 404 ``task_not_found``; 400 ``evaluation_task_and_part`` with a version, part
            or fold; 409 ``no_images_in_task`` and ``evaluation_task_all_learned``.
    """
    project = state.project(project_id)
    need_fiftyone()
    project_dir = _model_dir(state, project_id, model)
    body = body or StartBody()
    if body.task is not None and (body.version, body.part, body.fold) != (None, None, None):
        raise ApiError(
            400, "evaluation_task_and_part", "Evaluate either on a task or on a part of a version, not both."
        )
    try:
        device = devices.check_here(body.device, state.settings.workspace)
    except devices.DeviceError as error:
        raise bad_request(error) from None
    try:
        with state.starting(project.id):  # a write of the project waits or is waited for
            return evaluation_job.start(
                state.runner,
                project,
                project_dir,
                model,
                device,
                body.version,
                body.part,
                body.fold,
                body.tta,
                body.task,
            )
    except CodedError as error:
        raise bad_request(error) from None


@router.post("/projects/{project_id}/models/{model}/evaluation/resume")
def resume_evaluation(project_id: int, model: int, state: AppState = STATE) -> dict[str, Any]:
    """Go on with a canceled or interrupted evaluation: it predicts only the images it did not reach (#3437).

    Args:
        project_id: Id of the project.
        model: Number of the saved model.
        state: The shared state of the application.

    Returns:
        The model's saved entry, queued.

    Raises:
        ApiError: 404 ``model_not_found``; 409 ``evaluation_not_resumable`` for an evaluation that is not
            canceled or interrupted, and ``evaluation_running``; 501 ``fiftyone_not_installed``.
    """
    project = state.project(project_id)
    need_fiftyone()
    project_dir = _model_dir(state, project_id, model)
    with state.starting(project.id):
        return evaluation_job.resume_evaluation(state.runner, project, project_dir, model)


def restore_evaluation(state: AppState, entry: dict[str, Any]) -> None:
    """Queue again an evaluation a stop of the app cut (``queue.json``), skipped when it cannot go on (#3437).

    Args:
        state: The shared state of the application.
        entry: The saved queue entry (``project_id`` and ``params`` with ``model``).
    """
    params = entry.get("params")
    model = int((params if isinstance(params, dict) else {}).get("model") or 0)
    try:
        project = state.project(int(entry.get("project_id", 0)))
        evaluation_job.resume_evaluation(state.runner, project, state.store.dir(project.id), model)
    except (ApiError, CodedError, ModelNotFound, ProjectNotFound, DatasetNotFound):
        LOG.info("The saved evaluation of m%s of project %s cannot go on", model, entry.get("project_id"))
