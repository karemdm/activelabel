"""HTTP API of the annotation tools' settings, and the tool and dataset helpers of the edit sessions.

The routes save, test and forget the address and login of each tool (see docs/ANNOTATION.md); the edit
sessions themselves are in ``annotate.py``, which resolves its tools and datasets through the helpers here.
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends

from activelabel.annotate import credentials
from activelabel.core.errors import CodedError
from activelabel.sync.contract import TOOLS, ToolError
from activelabel.web.core.annotation_tools import remote_adapter, tool_adapter, tool_name, tool_settings
from activelabel.web.core.api_common import Body
from activelabel.web.core.errors import ApiError, bad_request, tool_failure
from activelabel.web.core.state import AppState, get_state

router = APIRouter(prefix="/api")
STATE = Depends(get_state)


# -- bodies -------------------------------------------------------------------
class ToolBody(Body):
    """Body of PUT /annotation-tools/{tool}. A missing ``secret`` keeps the stored one."""

    url: str = ""
    username: str = ""
    secret: str | None = None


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
        checker = remote_adapter(tool) if tool == "cvat" else tool_adapter(tool)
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
