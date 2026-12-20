"""HTTP API of the groups drawn on the similarity map (#1290): list, create, change, sum up, delete them.

It also sums up the images picked on the map with the Box or the Lasso before they are saved (#1739).
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends
from pydantic import BaseModel

from activelabel.core.errors import CodedError
from activelabel.curation.similarity import drawn_groups
from activelabel.curation.similarity import job as similarity_job
from activelabel.curation.similarity import summary as map_summary
from activelabel.labels.model import load_annotations_readonly
from activelabel.web.core.api_common import task_image_ids
from activelabel.web.core.errors import ApiError, bad_request
from activelabel.web.core.state import AppState, get_state

router = APIRouter(prefix="/api")
STATE = Depends(get_state)


class GroupBody(BaseModel):
    """Body of POST /projects/{id}/curation/groups."""

    name: str
    color_index: int = 0
    polygon: list[list[float]] = []
    ids: list[str] = []


class GroupChange(BaseModel):
    """Body of PATCH /projects/{id}/curation/groups/{group_id}: only the fields sent change."""

    name: str | None = None
    color_index: int | None = None
    polygon: list[list[float]] | None = None


class SelectionBody(BaseModel):
    """Body of POST /projects/{id}/curation/selection/summary: the images picked on the map (#1739)."""

    ids: list[str] = []
    task: int | None = None


def _map(state: AppState, project_id: int) -> tuple[dict[str, Any], str]:
    """The points of the map of a project now and their version.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.

    Returns:
        ``(points, version)``; empty points without a map.
    """
    data = similarity_job.state(state.runner, state.store.dir(project_id), set())
    return data.get("points") or {}, str(data.get("points_version") or "")


def _drawable(state: AppState, project_id: int) -> tuple[dict[str, Any], str]:
    """The map an outline is drawn on.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.

    Returns:
        ``(points, version)`` of the map.

    Raises:
        ApiError: 409 ``group_no_map`` without a map.
    """
    points, version = _map(state, project_id)
    if not points.get("ids"):
        raise ApiError(409, "group_no_map", "Compute the similarity map before drawing a group.")
    return points, version


def _refused(exc: Exception) -> Exception:
    """The HTTP error of a refused change.

    Args:
        exc: The error of the store.

    Returns:
        409 for a name taken, 404 for a group that does not exist, else 400 with the code of the error.
    """
    if isinstance(exc, drawn_groups.GroupNameTaken):
        return ApiError(409, exc.code, str(exc), **exc.params)
    if isinstance(exc, drawn_groups.GroupNotFound):
        return ApiError(404, "group_not_found", "That group does not exist.")
    return bad_request(exc)


@router.get("/projects/{project_id}/curation/groups")
def list_groups(project_id: int, state: AppState = STATE) -> dict[str, Any]:
    """The groups drawn on the map of a project.

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        ``{"groups", "gone", "limit"}``: the groups (each with ``size``, ``ids`` and ``polygon``, the outline
            on the
        map now), how many of their images left the project since the last reading (dropped now) and the
        most groups a project has.
    """
    state.project(project_id)
    points, version = _map(state, project_id)
    existing = {r.id for r in state.manifest(project_id).all_readonly()}
    store = drawn_groups.GroupStore(state.store.dir(project_id))
    groups, gone = store.listed(version, existing, points)
    return {"groups": groups, "gone": gone, "limit": drawn_groups.MAX_GROUPS}


@router.post("/projects/{project_id}/curation/groups")
def create_group(project_id: int, body: GroupBody, state: AppState = STATE) -> dict[str, Any]:
    """Save a group: the images inside the outline drawn on the map now, or the ``ids`` sent.

    Args:
        project_id: Id of the project.
        body: The name, the colour (0 to 7), the outline (positions of the map, 0 to 1) and, optionally,
            the ids of its images (then the outline may be left out: it is worked out from the images).
        state: The shared state of the application.

    Returns:
        The new group.

    Raises:
        ApiError: 409 ``group_no_map`` or ``group_name_taken``; 400 ``group_name_empty``, ``group_name_long``,
            ``group_outline_small``, ``group_outline_empty`` or ``group_limit``.
    """
    state.project(project_id)
    points, version = _drawable(state, project_id)
    store = drawn_groups.GroupStore(state.store.dir(project_id))
    try:
        return store.create(body.name, body.color_index, body.polygon, points, version, body.ids)
    except CodedError as exc:
        raise _refused(exc) from exc


@router.patch("/projects/{project_id}/curation/groups/{group_id}")
def change_group(
    project_id: int, group_id: str, body: GroupChange, state: AppState = STATE
) -> dict[str, Any]:
    """Rename a group, change its colour or draw its outline again.

    Args:
        project_id: Id of the project.
        group_id: The group.
        body: The fields to change.
        state: The shared state of the application.

    Returns:
        The group changed.

    Raises:
        ApiError: 404 ``group_not_found``; 409 ``group_name_taken`` or ``group_no_map`` (a new outline without
            a map); 400 for an invalid name or outline.
    """
    state.project(project_id)
    points, version = _drawable(state, project_id) if body.polygon is not None else _map(state, project_id)
    store = drawn_groups.GroupStore(state.store.dir(project_id))
    try:
        return store.change(group_id, version, points, **body.model_dump())
    except (CodedError, drawn_groups.GroupNotFound) as exc:
        raise _refused(exc) from exc


@router.get("/projects/{project_id}/curation/groups/{group_id}/summary")
def group_summary_of(
    project_id: int, group_id: str, task: int | None = None, state: AppState = STATE
) -> dict[str, Any]:
    """The summary of a drawn group, as the one of a cluster, with the clusters its images come from.

    Args:
        project_id: Id of the project.
        group_id: The group.
        task: Sum up only the images of this task (the map of a task, #1293); None: every image.
        state: The shared state of the application.

    Returns:
        The summary (see :func:`activelabel.curation.similarity.summary.group_summary`) with ``id`` and
        ``typical_image`` (``{id, name, status, width, height}`` of the typical image, for the lightbox; None
        without one).

    Raises:
        ApiError: 404 ``group_not_found``, 404 ``task_not_found``.
    """
    state.project(project_id)
    try:
        group = drawn_groups.GroupStore(state.store.dir(project_id)).get(group_id)
    except drawn_groups.GroupNotFound as exc:
        raise _refused(exc) from exc
    return {"id": group.id, **_summary_of(state, project_id, group.ids, task)}


@router.post("/projects/{project_id}/curation/selection/summary")
def selection_summary_of(project_id: int, body: SelectionBody, state: AppState = STATE) -> dict[str, Any]:
    """Sum up the images picked on the map with the Box or the Lasso, as a drawn group is (#1739).

    Args:
        project_id: Id of the project.
        body: The images picked and the task whose map is shown (None: every image).
        state: The shared state of the application.

    Returns:
        The summary, as :func:`group_summary_of` answers it, without ``id``.

    Raises:
        ApiError: 404 ``project_not_found``, 404 ``task_not_found``.
    """
    state.project(project_id)
    return _summary_of(state, project_id, body.ids, body.task)


def _summary_of(state: AppState, project_id: int, ids: list[str], task: int | None) -> dict[str, Any]:
    """The summary of some images of the map, with their typical image for the lightbox.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        ids: The images.
        task: Sum up only the images of this task; None: every image.

    Returns:
        The summary of :func:`activelabel.curation.similarity.summary.group_summary` with ``typical_image``
        (``{id, name, status, width, height}``; None without one).
    """
    project = state.project(project_id)
    project_dir = state.store.dir(project_id)
    data = similarity_job.state(state.runner, project_dir, set())
    active = {r.id for r in state.manifest(project_id).active()}
    annotations = load_annotations_readonly(project_dir)
    if task is not None:
        keep = task_image_ids(state, project_id, task)
        ids = [i for i in ids if i in keep]
    found = map_summary.group_summary(data, ids, active, annotations, project.task)
    record = state.manifest(project_id).load().get(found["typical"] or "")
    image = {k: getattr(record, k) for k in ("id", "name", "status", "width", "height")} if record else None
    return {**found, "typical_image": image}


@router.delete("/projects/{project_id}/curation/groups/{group_id}")
def delete_group(project_id: int, group_id: str, state: AppState = STATE) -> dict[str, Any]:
    """Delete a group; its images stay as they are.

    Args:
        project_id: Id of the project.
        group_id: The group.
        state: The shared state of the application.

    Returns:
        ``{"deleted": True}``.

    Raises:
        ApiError: 404 ``group_not_found`` (deleted already: the interface takes it as done).
    """
    state.project(project_id)
    if not drawn_groups.GroupStore(state.store.dir(project_id)).delete(group_id):
        raise ApiError(404, "group_not_found", "That group does not exist.")
    return {"deleted": True}
