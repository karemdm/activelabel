"""The annotation tools and the FiftyOne dataset the edit sessions and the sync routers resolve."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

from fastapi import HTTPException

from activelabel.annotate import credentials
from activelabel.annotate.registry import get_tool
from activelabel.fiftyone_bridge import datasets as bridge_datasets
from activelabel.fiftyone_bridge import push
from activelabel.labels.model import load_annotations
from activelabel.sync.contract import TOOLS, ToolError, ToolSettings
from activelabel.sync.registry import get_remote
from activelabel.web.core.errors import ApiError, tool_failure
from activelabel.web.core.state import AppState
from activelabel.workspace.projects import Project

SESSION_TOOLS = ("fiftyone",)  # the tools that open edit sessions (CVAT is reviewed through the sync)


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


def remote_adapter(tool: str) -> Any:
    """The remote project adapter of a tool, or HTTP 400 when it cannot be created.

    Args:
        tool: Name of the remote tool.

    Returns:
        The remote project adapter of the tool.
    """
    try:
        return get_remote(tool)
    except ToolError as exc:
        raise tool_failure(exc, tool) from exc
