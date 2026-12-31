"""HTTP API of the label check: possible label errors and hard images from a model's predictions.

The route (``/curation/mistakenness``), the job kind and the state file (``mistakenness.json``)
keep their first name: workspaces and clients already store it.
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Query
from pydantic import Field

from activelabel.annotations import bulk
from activelabel.core.constants import UNFINISHED
from activelabel.core.errors import CodedError, NotFoundError
from activelabel.curation.label_check import estimate_job as label_estimate_job
from activelabel.curation.label_check import folds as label_check_folds
from activelabel.curation.label_check import job as label_job
from activelabel.curation.label_check import suspects
from activelabel.training.environment import devices
from activelabel.training.environment.processes import RunnerError
from activelabel.web.core.api_common import QUERY_ONLY_KNOWN, STATE, Body, OffsetQuery
from activelabel.web.core.errors import ApiError, bad_request
from activelabel.web.core.map_scope import Scope, scope_image_ids
from activelabel.web.core.state import AppState

router = APIRouter(prefix="/api")


SCOPE_NAME_MAX = 100  # characters of the name of a scope
KEEP_MAX = 10_000  # images whose labels one request keeps


class KeepBody(Body):
    """Body of POST /projects/{id}/curation/mistakenness/keep: the images whose labels are right.

    Attributes:
        ids: The images.
        kept: False puts them back on the list (the undo of a Keep).
    """

    ids: list[str] = Field(min_length=1, max_length=KEEP_MAX)
    kept: bool = True


class AcceptBody(Body):
    """Body of POST /projects/{id}/curation/mistakenness/accept: the rows whose suggestions are taken.

    Attributes:
        min_score: the lowest score of the rows (the level the list shows).
        label: only the images that have this class now; all when empty.
    """

    min_score: float = Field(ge=0, le=1)
    label: str = Field("", max_length=200)


class StartBody(Scope):
    """Body of POST /projects/{id}/curation/mistakenness (``model`` None: the automatic mode).

    Without ``group``, ``drawn`` and ``ids`` the whole project is checked; with one, only the images of that
    cluster, drawn group or selection of the map, and ``scope_name`` is how the interface names it in the
    result.
    """

    model: int | None = None
    device: str = "auto"
    out_of_fold: bool = False
    scope_name: str = Field("", max_length=SCOPE_NAME_MAX)


def _scope(state: AppState, project_id: int, body: StartBody) -> dict[str, Any] | None:
    """The scope of the check as the job keeps it.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        body: The body of the request.

    Returns:
        ``{group, drawn, name, ids}``, or None to check the whole project (no cluster, group or selection).
    """
    if body.group is None and not body.drawn and body.ids is None:
        return None
    ids = scope_image_ids(state, project_id, body)
    return {"group": body.group, "drawn": body.drawn, "name": body.scope_name, "ids": ids}


@router.get("/projects/{project_id}/curation/mistakenness")
def label_check_state(project_id: int, state: AppState = STATE) -> dict[str, Any]:
    """The label check of a project: state of the job and, once done, the numbers of each image.

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        The saved state (``{}`` when it was never run), polled while the check runs, so without the row of
        each image or the ids of its scope (#1743): ``suspects`` counts the images under suspicion still to
        review, as the list ``/suspects`` does (a kept or accepted label leaves both), and ``source`` says
        whether the numbers came from a model (``model``) or from the initial estimate without one
        (``estimate``).
    """
    state.project(project_id)  # 404 for an unknown project
    data = label_job.state_of(state.runner, state.store.dir(project_id))
    if data.pop("scores", None) is not None:
        rows = suspects.pending(state.store.dir(project_id), state.manifest(project_id))
        data["suspects"] = len(rows or [])
    if isinstance(data.get("scope"), dict):
        data["scope"] = {k: v for k, v in data["scope"].items() if k != "ids"}
    return data


@router.get("/projects/{project_id}/curation/mistakenness/out-of-fold")
def out_of_fold_offer(project_id: int, model: int | None = None, state: AppState = STATE) -> dict[str, Any]:
    """Which model the label check uses and whether it can score each image with the model of its fold.

    Args:
        project_id: Id of the project.
        model: Number of the saved model chosen for the check (None: the automatic mode, which uses
            :func:`label_estimate_job.trained_model`, #3991).
        state: The shared state of the application.

    Returns:
        ``{model, available, folds, models}``: the model the check uses (None: the initial estimate, without a
        model), the folds of its data split version (0 without K-fold), the model of each fold that has one,
        and whether every fold has one.

    Raises:
        ApiError: 404 ``model_not_found``.
    """
    state.project(project_id)
    project_dir = state.store.dir(project_id)
    used = (
        model
        if model is not None
        else label_estimate_job.trained_model(state.runner, project_id, project_dir)
    )
    if used is None:
        return {"model": None, "available": False, "folds": 0, "models": {}}
    return {"model": used, **label_check_folds.offer(project_dir, used)}


@router.post("/projects/{project_id}/curation/mistakenness")
def start_label_check(project_id: int, body: StartBody, state: AppState = STATE) -> dict[str, Any]:
    """Queue the label check (the lane of the chosen device in the global queue).

    Without a model in the body the mode is automatic: the project's trained model that can predict here
    (:func:`label_estimate_job.trained_model`) when it has one, else, for a classification, the initial
    estimate from the similarity map (``source`` ``estimate``, CPU lane, device and out-of-fold ignored).

    Args:
        project_id: Id of the project.
        body: The number of the saved model (None: automatic), the device (``auto``, ``cpu``, ``cuda:N`` or
            ``mps``), whether to score out-of-fold (every image by the model of its validation fold) and the
            optional scope (a cluster or drawn group of the map, see :class:`StartBody`).
        state: The shared state of the application.

    Returns:
        The saved state, queued.

    Raises:
        ApiError: 404 ``model_not_found``; 400 for a device that is not here; 409
            ``mistakenness_model_unusable`` for a model that cannot predict on this project, 409
            ``mistakenness_running`` when one is queued or running, 409
            ``no_labelled_images`` without labeled images, 409 ``out_of_fold_unavailable`` without a K-fold
            version and a model of every fold; for the estimate, 409 ``label_check_needs_model`` (not a
            classification), ``similarity_map_needed`` or ``label_estimate_not_enough`` (``classes`` and
            ``groups`` needed); 409 ``scope_empty`` for a scope without images.
    """
    project = state.project(project_id)
    scope = _scope(state, project_id, body)
    project_dir = state.store.dir(project_id)
    model = (
        body.model
        if body.model is not None
        else label_estimate_job.trained_model(state.runner, project_id, project_dir)
    )
    try:
        device = devices.check_here(body.device, state.settings.workspace)
    except devices.DeviceError as error:
        raise bad_request(error) from None
    if label_job.state_of(state.runner, project_dir).get("status") in UNFINISHED:
        raise ApiError(409, "mistakenness_running", "The labels are already being checked.")
    try:
        with state.starting(project.id):  # a write of the project waits or is waited for
            if model is None:
                return label_estimate_job.start(state.runner, project, project_dir, scope)
            return label_job.start(state.runner, project, project_dir, model, device, body.out_of_fold, scope)
    except (RunnerError, NotFoundError):
        raise  # the central handler answers with the status of the kind of error (an unknown model is a 404)
    except CodedError as error:
        raise ApiError(409, error.code, str(error), **error.params) from None


@router.get("/projects/{project_id}/curation/mistakenness/suspects", dependencies=[QUERY_ONLY_KNOWN])
def label_check_suspects(
    project_id: int,
    label: str | None = None,
    offset: OffsetQuery = 0,
    limit: int = Query(suspects.PAGE_SIZE, ge=1, le=suspects.MAX_PAGE),
    min_score: float | None = Query(None, ge=0, le=1),
    kept: bool = False,
    state: AppState = STATE,
) -> dict[str, Any]:
    """One page of the images the last check put under suspicion and are still to review (#1742).

    Args:
        project_id: Id of the project.
        label: Only the images that have this class now; all when not given.
        offset: The first row of the page.
        limit: How many rows.
        min_score: Only the rows whose score reaches it; when not given, the lowest level that fits one page.
        kept: List the images whose labels were kept instead (to put them back on the list).
        state: The shared state of the application.

    Returns:
        ``{items, total, all, classes, levels, min_score, kept}`` (see :func:`suspects.page_of`), the highest
        score first, with ``kept`` the number of kept images; every number is 0 before the first check.
    """
    state.project(project_id)
    manifest = state.manifest(project_id)
    project_dir = state.store.dir(project_id)
    held = suspects.pending(project_dir, manifest, only_kept=True) or []
    rows = held if kept else suspects.pending(project_dir, manifest) or []
    names = {r.id: r.name for r in manifest.active()}
    return {**suspects.page_of(rows, names, label or None, offset, limit, min_score), "kept": len(held)}


@router.post("/projects/{project_id}/curation/mistakenness/keep")
def keep_labels(project_id: int, body: KeepBody, state: AppState = STATE) -> dict[str, Any]:
    """Keep the labels of images under suspicion: they leave the list until the next check (#1742).

    With ``kept`` false the images come back to the list (the undo of a Keep).

    Args:
        project_id: Id of the project.
        body: The images, and whether they are kept or put back.
        state: The shared state of the application.

    Returns:
        ``{kept}``: how many images have their labels kept now.

    Raises:
        ApiError: 409 ``mistakenness_running`` while a check is queued or running (its rows will change).
    """
    state.project(project_id)
    store = label_job.store(state.store.dir(project_id))
    with store.lock:
        data = store.read()
        if data.get("status") in UNFINISHED:
            raise ApiError(409, "mistakenness_running", "The labels are being checked.")
        held = set(data.get("kept") or [])
        kept = sorted(held | set(body.ids) if body.kept else held - set(body.ids))
        store.update(kept=kept)
    return {"kept": len(kept)}


@router.post("/projects/{project_id}/curation/mistakenness/accept")
def accept_suggestions(project_id: int, body: AcceptBody, state: AppState = STATE) -> dict[str, Any]:
    """Give every image of the list shown the class the check suggests for it, with one undo (#2305).

    Only suggestions at least :data:`suspects.ACCEPT_CONFIDENCE` likely are taken: a weak model's guesses are
    accepted one by one.

    Args:
        project_id: Id of the project.
        body: The rows: from a lowest score, of one class or all (the list as shown).
        state: The shared state of the application.

    Returns:
        ``{changed, undo}``: how many images took their suggestion, and the token of
        ``/labels/bulk/undo`` that takes them all back ("" when nothing changed).

    Raises:
        ApiError: 400 ``accept_needs_classification`` (a suggestion replaces the class of an image, so only a
            classification project takes it), 409 ``mistakenness_running`` while a check runs, 409 for a
            refused change (nothing written).
    """
    if not state.project(project_id).task.capabilities.single_class:
        raise ApiError(400, "accept_needs_classification", "Only a classification project takes suggestions.")
    if label_job.store(state.store.dir(project_id)).read().get("status") in UNFINISHED:
        raise ApiError(409, "mistakenness_running", "The labels are being checked.")
    rows = suspects.pending(state.store.dir(project_id), state.manifest(project_id)) or []
    names = {
        r["id"]: r["suggested"]
        for r in rows
        if suspects.acceptable(r)
        and suspects.reaches(r, body.min_score)
        and (not body.label or body.label in r["labels"])
    }
    if not names:
        return {"changed": 0, "undo": ""}
    with state.idle(project_id):
        try:
            result = bulk.bulk_set_classes(state.store, project_id, names, "label_check")
        except CodedError as exc:
            raise bad_request(exc) from None
    return {"changed": result.changed, "undo": result.undo}
