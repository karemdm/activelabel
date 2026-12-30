"""HTTP API of synchronization with CVAT (see docs/SYNC.md)."""

from __future__ import annotations

from functools import partial
from typing import Any

from fastapi import APIRouter, Depends
from pydantic import field_validator

from activelabel.annotate import credentials
from activelabel.annotations import links
from activelabel.images.manifest import Manifest
from activelabel.importing.cvat_import import linked_projects
from activelabel.jobs.jobs import Progress
from activelabel.sync import apply as sync_apply
from activelabel.sync import constants, plan_files, unsent
from activelabel.sync import plan as sync_plan
from activelabel.sync.contract import ToolError, ToolSettings
from activelabel.sync.cvat.http import RemoteNotFound
from activelabel.sync.remote import RemoteProject
from activelabel.web.core.annotation_tools import remote_adapter, tool_settings
from activelabel.web.core.api_common import Body
from activelabel.web.core.errors import ApiError, tool_failure
from activelabel.web.core.remote_status import forget_remote
from activelabel.web.core.state import AppState, get_state

router = APIRouter(prefix="/api")
STATE = Depends(get_state)
SYNC_TOOLS = ("cvat",)
MAX_UNSENT_IDS = 200  # ids listed by the unsent-changes endpoint (the count is always whole)


class PlanBody(Body):
    """Body of POST /projects/{id}/sync/{tool}."""

    create: bool = False
    remote_id: str | int | None = None
    scope: str = "project"  # project, task or job (docs/TASKS.md)
    direction: str = "both"  # both, pull (the tool wins) or push (this project wins)
    task: int | None = None
    job: int | None = None

    @field_validator("remote_id")
    @classmethod
    def _digits(cls, value: str | int | None) -> str | int | None:
        """Accept only the numeric id CVAT gives its projects (it goes into the address of the request).

        Args:
            value: The id as sent.

        Returns:
            The id, unchanged.

        Raises:
            ValueError: it is not a whole number of digits.
        """
        if value is not None and not (str(value).isascii() and str(value).isdigit()):
            raise ValueError("remote_id must be the numeric id of the CVAT project")
        return value


class ApplyBody(Body):
    """Body of POST /projects/{id}/sync/{tool}/{plan_id}/apply."""

    resolutions: dict[str, str] = {}
    default: str | None = None
    delete_tasks: bool = False  # delete in the tool the tasks deleted in ActiveLabel
    rename_project: bool = True  # carry out the planned rename of the project (refused alone, #3941)


def _tool(tool: str) -> str:
    """The name of a tool that can be synchronized, or HTTP 404.

    Args:
        tool: Name of the tool.

    Returns:
        The same name, when the tool can be synchronized.
    """
    if tool not in SYNC_TOOLS:
        raise ApiError(404, "tool_unknown", f"Unknown tool '{tool}' (use cvat).", tool=tool)
    return tool


@router.get("/cvat/audit")
def cvat_audit(state: AppState = STATE) -> dict[str, Any]:
    """Read-only list of the CVAT tasks per project of the configured server (nothing is changed).

    The tasks in no project come grouped by name pattern; a project linked to one of ours says which.

    Args:
        state: The shared state of the application.

    Returns:
        ``{url, ...}``: the CVAT tasks per project and the loose ones, grouped.
    """
    settings = tool_settings(state, "cvat")
    try:
        found = remote_adapter("cvat").audit(settings)
    except ToolError as exc:
        raise tool_failure(exc, "cvat") from exc
    linked = {rid: {"id": p.id, "name": p.name} for rid, p in linked_projects(state.store, settings).items()}
    for entry in found["projects"]:
        entry["linked_to"] = linked.get(str(entry["id"]))
    return {"url": settings.url.rstrip("/"), **found}


@router.get("/projects/{project_id}/links")
def list_links(project_id: int, state: AppState = STATE) -> dict[str, Any]:
    """Links of a project with remote projects.

    A link written for a tool that cannot be synchronized any more (an old workspace) is listed with
    ``supported: false``: it can only be unlinked. The ``url`` of a CVAT project is built on the server
    address set up now, so it follows a change of that address. ``images`` counts the linked images that are
    still active in the project: an image left out by a comparison is no longer one of its images (#3475).

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        ``{links}``.
    """
    state.project(project_id)
    found = links.load_links(state.store.dir(project_id))
    active = set(Manifest(state.store.dir(project_id)).active_ids())
    out = []
    for tool, link in found.items():
        view = {**links.public_view(tool, link), "supported": tool in SYNC_TOOLS}
        view["images"] = sum(1 for image_id in link.get("items", {}) if image_id in active)
        server = credentials.server_url(state.settings.workspace, tool) if tool in SYNC_TOOLS else ""
        if (
            server and view["remote_id"]
        ):  # the address set up now, not the one of the day it was linked (#684)
            view["url"] = f"{server}/projects/{view['remote_id']}"
        out.append(view)
    return {"links": out}


@router.get("/projects/{project_id}/sync/{tool}/unsent")
def unsent_changes(project_id: int, tool: str, state: AppState = STATE) -> dict[str, Any]:
    """Images changed here since the last synchronization and not sent to the tool (local, read-only).

    Nothing is sent and the tool is not contacted: ActiveLabel stays the source of truth and a push is
    always a reviewed comparison.

    Args:
        project_id: Id of the project.
        tool: Name of the remote tool (``cvat``).
        state: The shared state of the application.

    Returns:
        ``{linked, count, images}``: whether the project is linked to the tool, how many linked images
        changed here, and the first ids of them.
    """
    state.project(project_id)
    _tool(tool)
    found = unsent.unsent_images(state.store.dir(project_id), tool)
    return {"linked": found is not None, "count": len(found or []), "images": (found or [])[:MAX_UNSENT_IDS]}


@router.delete("/projects/{project_id}/links/{tool}")
def unlink(project_id: int, tool: str, state: AppState = STATE) -> dict[str, bool]:
    """Forget the link with a tool (the remote project is not touched). Refused (409) while a job runs.

    Any link can be forgotten, also one of a tool that cannot be synchronized any more.

    Args:
        project_id: Id of the project.
        tool: Name of the remote tool (``cvat``).
        state: The shared state of the application.

    Returns:
        ``{unlinked: true}``.
    """
    state.project(project_id)
    with state.idle(project_id):  # a running comparison or sync could write the link again
        if not links.remove_link(state.store.dir(project_id), tool):
            raise ApiError(404, "not_linked", f"This project is not linked to {tool}.", tool=tool)
    return {"unlinked": True}


def _plan_job(
    state: AppState,
    project_id: int,
    tool: str,
    settings: ToolSettings,
    remote: RemoteProject,
    body: PlanBody,
    remote_id: str | None,
    progress: Progress,
) -> dict[str, Any]:
    """Body of the ``sync_plan`` job: compare the project with the remote one and save the comparison.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        tool: Name of the remote tool.
        settings: The saved settings (URL, user, secret) of the tool.
        remote: The remote project adapter of the tool.
        body: The request (create, scope, task, job and direction).
        remote_id: Id of the remote project to link to, when given.
        progress: Where the job reports its progress.

    Returns:
        The saved comparison (id and summary of the differences).
    """
    try:
        found = sync_plan.make_plan(
            state.store,
            project_id,
            tool,
            settings,
            remote,
            progress,
            body.create,
            remote_id,
            scope=body.scope,
            task_id=body.task,
            job=body.job,
            direction=body.direction,
        )
    except RemoteNotFound:
        forget_remote(project_id)  # the task list must not keep offering the deleted project (#695)
        raise
    if found.get("tasks_removed_remote"):
        forget_remote(project_id)  # a task deleted in CVAT: its menu must stop pointing there
    return found


@router.post("/projects/{project_id}/sync/{tool}")
def plan(project_id: int, tool: str, body: PlanBody | None = None, state: AppState = STATE) -> dict[str, Any]:
    """Compare the project with its remote project (job ``sync_plan``; result: the plan).

    Args:
        project_id: Id of the project.
        tool: Name of the remote tool (``cvat``).
        body: Direction, scope, task, job and whether to create the remote project.
        state: The shared state of the application.

    Returns:
        The queued job (id and state); its result is read from the job when it finishes.
    """
    state.project(project_id)
    _tool(tool)
    body = body or PlanBody()
    if body.direction not in constants.DIRECTIONS:
        raise ApiError(400, "direction_invalid", "The direction must be both, pull or push.")
    if body.scope not in constants.SCOPES:
        raise ApiError(400, "scope_invalid", "The scope must be project, task or job.")
    if body.scope != "project" and body.task is None:
        raise ApiError(400, "task_required", "Choose the task.")
    if body.scope == "job" and body.job is None:
        raise ApiError(400, "job_required", "Choose the job.")
    state.busy(project_id)  # the input is checked first: a wrong request is wrong whatever the state
    settings = tool_settings(state, tool)
    remote = remote_adapter(tool)
    remote_id = str(body.remote_id) if body.remote_id not in (None, "") else None
    job = partial(_plan_job, state, project_id, tool, settings, remote, body, remote_id)
    return state.jobs.submit_if_idle(project_id, "sync_plan", job).as_dict()


def _apply_job(
    state: AppState,
    project_id: int,
    tool: str,
    settings: ToolSettings,
    remote: RemoteProject,
    plan_id: str,
    body: ApplyBody,
    progress: Progress,
) -> dict[str, Any]:
    """Body of the ``sync_apply`` job: carry out a saved comparison.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        tool: Name of the remote tool.
        settings: The saved settings (URL, user, secret) of the tool.
        remote: The remote project adapter of the tool.
        plan_id: Id of the saved comparison.
        body: The request (resolutions, default choice, whether to delete tasks and to rename the project).
        progress: Where the job reports its progress.

    Returns:
        The counts of what was applied.
    """
    result = sync_apply.apply_plan(
        state.store,
        project_id,
        tool,
        settings,
        remote,
        plan_id,
        body.resolutions,
        body.default,
        progress,
        delete_tasks=body.delete_tasks,
        rename_project=body.rename_project,
    )
    forget_remote(project_id)  # what the apply changed in CVAT is read again
    return result


@router.delete("/projects/{project_id}/sync/{tool}/{plan_id}")
def discard(project_id: int, tool: str, plan_id: str, state: AppState = STATE) -> dict[str, bool]:
    """Throw a comparison away: it cannot be applied afterwards (404), from any tab.

    Args:
        project_id: Id of the project.
        tool: The remote tool (``cvat``).
        plan_id: Id of the comparison.
        state: The shared state of the application.

    Returns:
        ``{discarded: True}``.

    Raises:
        ApiError: 404 ``plan_not_found`` when the comparison does not exist.
    """
    state.project(project_id)
    _tool(tool)
    if not plan_files.discard_plan(state.store.dir(project_id), plan_id):
        raise ApiError(
            404, "plan_not_found", "This comparison does not exist (it may be old). Synchronize again."
        )
    return {"discarded": True}


@router.post("/projects/{project_id}/sync/{tool}/{plan_id}/apply")
def apply(
    project_id: int, tool: str, plan_id: str, body: ApplyBody | None = None, state: AppState = STATE
) -> dict[str, Any]:
    """Carry out a comparison (job ``sync_apply``; result: counts).

    Args:
        project_id: Id of the project.
        tool: Name of the remote tool (``cvat``).
        plan_id: Id of the saved comparison.
        body: The resolutions, the default choice and whether to delete tasks.
        state: The shared state of the application.

    Returns:
        The queued job (id and state); its result is read from the job when it finishes.
    """
    state.project(project_id)
    _tool(tool)
    if plan_files.load_plan(state.store.dir(project_id), plan_id) is None:
        raise ApiError(
            404, "plan_not_found", "This comparison does not exist (it may be old). Synchronize again."
        )
    state.busy(project_id)
    settings = tool_settings(state, tool)
    remote = remote_adapter(tool)
    body = body or ApplyBody()
    if body.default not in (None, "", "local", "remote") or any(
        v not in constants.CHOICES for v in body.resolutions.values()
    ):
        raise ApiError(400, "resolution_invalid", "Resolutions and default must be 'local' or 'remote'.")
    job = partial(_apply_job, state, project_id, tool, settings, remote, plan_id, body)
    # the screen matches the apply to the comparison it applied by this name
    return state.jobs.submit_if_idle(project_id, "sync_apply", job, {"plan_id": plan_id}).as_dict()
