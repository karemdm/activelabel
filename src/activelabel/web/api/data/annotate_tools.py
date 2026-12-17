"""HTTP API of the annotation tools' settings, and the tool and dataset helpers of the edit sessions.

The routes save, test and forget the address and login of each tool (see docs/ANNOTATION.md); the edit
sessions themselves are in ``annotate.py``, which resolves its tools and datasets through the helpers here.
"""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from activelabel.annotate import credentials
from activelabel.annotate.registry import get_tool
from activelabel.core.errors import CodedError
from activelabel.fiftyone_bridge import datasets as bridge_datasets
from activelabel.fiftyone_bridge import push
from activelabel.labels.model import load_annotations
from activelabel.sync.contract import TOOLS, ToolError, ToolSettings
from activelabel.sync.registry import get_remote
from activelabel.web.core.errors import ApiError, bad_request, tool_failure
from activelabel.web.core.state import AppState, get_state
from activelabel.workspace.projects import Project

router = APIRouter(prefix="/api")
STATE = Depends(get_state)


SESSION_TOOLS = ("fiftyone",)  # the tools that open edit sessions (CVAT is reviewed through the sync)


# -- bodies -------------------------------------------------------------------
class ToolBody(BaseModel):
    """Body of PUT /annotation-tools/{tool}. A missing ``secret`` keeps the stored one."""

    url: str = ""
    username: str = ""
    secret: str | None = None


# -- dataset access (replaced in tests, FiftyOne is slow to start) --------------
def prepare_dataset(
    project: Project, state: AppState, on_progress: Callable[[int, int], None] | None = None
) -> Any:
    """Refresh the project's FiftyOne dataset from the project and return it.

    Args:
        project: The project to refresh the dataset of.
        state: The shared state of the application.
        on_progress: Called with ``(images handled, images in all)`` while the dataset is refreshed.

    Returns:
        The FiftyOne dataset of the project.
    """
    manifest = state.manifest(project.id)
    annotations = load_annotations(state.store.dir(project.id))
    return push.sync_dataset(project, manifest, annotations, on_progress)


def open_dataset(project: Project, state: AppState) -> Any:
    """The project's FiftyOne dataset (None when it does not exist).

    Args:
        project: The project.
        state: The shared state of the application.

    Returns:
        The FiftyOne dataset, or ``None`` when the project has none.
    """
    return bridge_datasets.existing_dataset(state.store.dir(project.id), project.id)


# -- helpers ------------------------------------------------------------------
def tool_name(tool: str) -> str:
    """The name of a known annotation tool, or HTTP 404.

    Args:
        tool: Name of the tool.

    Returns:
        The same name, when it is a known annotation tool.
    """
    if tool not in TOOLS:
        raise ApiError(404, "tool_unknown", f"Unknown annotation tool '{tool}'.", tool=tool)
    return tool


def tool_settings(state: AppState, tool: str) -> ToolSettings:
    """The saved settings of a tool, or HTTP 400 when it is not configured.

    Args:
        state: The shared state of the application.
        tool: Name of the tool.

    Returns:
        The saved settings of the tool, when it is configured.
    """
    settings = credentials.load_settings(state.settings.workspace, tool)
    if not credentials.is_configured(settings):
        raise ApiError(
            400, "tool_not_configured", f"Configure {tool} first (URL, user, password/token).", tool=tool
        )
    return settings


def tool_adapter(name: str) -> Any:
    """The adapter of a tool, or an HTTP error when it cannot be created.

    Args:
        name: Name of the tool.

    Returns:
        The tool adapter.

    Raises:
        ApiError: 501 ``fiftyone_not_installed`` (the light install, #218), or 400 with the tool's code.
        HTTPException: 400 for a problem without a code.
    """
    try:
        return get_tool(name)
    except ToolError as exc:
        if exc.code:  # keep the code: the interface says it in its own language (it was English before)
            status = 501 if exc.code == "fiftyone_not_installed" else 400
            raise ApiError(status, exc.code, str(exc), **exc.params) from exc
        raise HTTPException(400, str(exc)) from exc


def session_tool(name: str) -> Any:
    """The tool of an edit session.

    Args:
        name: Name of the tool of the session.

    Returns:
        The tool adapter.

    Raises:
        ApiError: ``tool_unsupported`` (400) for a session of a tool that has no edit sessions any more
            (CVAT: workspaces made before that may still hold such sessions; they can only be closed).
    """
    if name not in SESSION_TOOLS:
        raise ApiError(
            400,
            "tool_unsupported",
            f"Sessions of '{name}' are no longer supported: close this session.",
            tool=name,
        )
    return tool_adapter(name)


def _remote(tool: str) -> Any:
    """The remote project adapter of a tool, or HTTP 400 when it cannot be created.

    Args:
        tool: Name of the remote tool.

    Returns:
        The remote project adapter of the tool.
    """
    try:
        return get_remote(tool)
    except ToolError as exc:
        raise ApiError(400, "tool_error", str(exc), tool=tool, reason=str(exc)) from exc


# -- tools --------------------------------------------------------------------
@router.get("/annotation-tools")
def list_tools(state: AppState = STATE) -> list[dict[str, Any]]:
    """Every tool with its settings (no secrets).

    Args:
        state: The shared state of the application.

    Returns:
        Every tool with its settings, without secrets.
    """
    return [credentials.public_view(credentials.load_settings(state.settings.workspace, t)) for t in TOOLS]


@router.put("/annotation-tools/{tool}")
def save_tool(tool: str, body: ToolBody, state: AppState = STATE) -> dict[str, Any]:
    """Save URL and user (and the secret, in the system keyring, when given).

    Args:
        tool: Name of the annotation tool.
        body: The URL, user and (optionally) the new secret.
        state: The shared state of the application.

    Returns:
        The settings of the tool, without the secret.
    """
    tool_name(tool)
    if tool != "fiftyone" and not body.url.strip():
        raise ApiError(400, "url_required", "Give the URL of the tool.")
    try:
        settings = credentials.save_settings(
            state.settings.workspace, tool, body.url, body.username, body.secret or None
        )
    except (ToolError, CodedError) as exc:
        raise bad_request(exc) from exc
    return credentials.public_view(settings)


@router.post("/annotation-tools/{tool}/test")
def test_tool(tool: str, state: AppState = STATE) -> dict[str, Any]:
    """Check the connection and login.

    Args:
        tool: Name of the annotation tool.
        state: The shared state of the application.

    Returns:
        ``{ok, message}``: whether the connection and login worked, and a readable text. For CVAT also
        ``code`` and ``params``: ``test_connected`` (with ``url`` and ``user``) or the code of the failure.
    """
    tool_name(tool)
    settings = tool_settings(state, tool)
    try:
        checker = _remote(tool) if tool == "cvat" else tool_adapter(tool)
        message = checker.check(settings)
    except ToolError as exc:
        failure = tool_failure(exc, tool)
        return {"ok": False, "message": str(exc), "code": failure.code, "params": failure.params}
    if tool == "cvat":
        return {
            "ok": True,
            "message": message,
            "code": "test_connected",
            "params": {"url": settings.url.rstrip("/"), "user": settings.username},
        }
    return {"ok": True, "message": message}


@router.delete("/annotation-tools/{tool}")
def forget_tool(tool: str, state: AppState = STATE) -> dict[str, bool]:
    """Forget the settings and the secret of a tool.

    Args:
        tool: Name of the annotation tool.
        state: The shared state of the application.

    Returns:
        ``{removed: true}``.
    """
    tool_name(tool)
    credentials.forget(state.settings.workspace, tool)
    return {"removed": True}
