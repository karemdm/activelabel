"""HTTP API of the edit sessions in external tools: send, pull, apply, undo (see docs/ANNOTATION.md)."""

from __future__ import annotations

import logging
from functools import partial
from typing import Any

from fastapi import APIRouter, Depends, Query

from activelabel.annotate import credentials, edited
from activelabel.annotate import session_flow as flow
from activelabel.core.constants import DATASET_STEPS, PROGRESS_STEPS
from activelabel.core.errors import CodedError
from activelabel.core.textcheck import message_of
from activelabel.fiftyone_bridge import sessions
from activelabel.jobs.jobs import Progress
from activelabel.labels.tasks import Task
from activelabel.sync.contract import ToolError, ToolSettings
from activelabel.web.core.annotation_tools import (
    SESSION_TOOLS,
    open_dataset,
    prepare_dataset,
    session_tool,
    tool_adapter,
    tool_name,
    tool_settings,
)
from activelabel.web.core.api_common import Body
from activelabel.web.core.errors import ApiError, bad_request, tool_failure
from activelabel.web.core.state import AppState, get_state
from activelabel.workspace.projects import Project
from activelabel.workspace.tasks_store import TaskNotFound, TaskStore

router = APIRouter(prefix="/api")
STATE = Depends(get_state)
log = logging.getLogger(__name__)


class PrefsBody(Body):
    """Body of PUT /projects/{id}/annotate/prefs."""

    review_first: bool = False


class SendBody(Body):
    """Body of POST /projects/{id}/annotate."""

    tool: str
    scope: str = "all"
    ids: list[str] = []
    issue: str = ""
    task: int | None = None  # scope "task": the task whose active images are sent
    job: int | None = None  # scope "task": only this job of the task


def _session(state: AppState, project_id: int, session_id: str) -> dict[str, Any]:
    """A session of the project, or HTTP 404.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        session_id: Id of the annotation session.

    Returns:
        The session record.
    """
    state.project(project_id)
    try:
        return sessions.get(state.store.dir(project_id), session_id)
    except sessions.SessionNotFound:
        raise ApiError(
            404, "session_not_found", "This annotation session does not exist (it may have been closed)."
        ) from None


def _tell_tool(state: AppState, project_id: int, session: dict[str, Any], applied: bool) -> None:
    """Let the tool bring its copy of the session images in line with the project (apply or discard).

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        session: The session that was applied or discarded.
        applied: True after an apply, False after a discard.
    """
    if session["tool"] not in SESSION_TOOLS:
        return
    project = state.project(project_id)
    flow.tell_tool(
        state.store.dir(project_id),
        project,
        session,
        partial(tool_adapter, session["tool"]),
        partial(open_dataset, project, state),
        applied,
    )


_needs_review = flow.needs_review


def _flow_error(exc: Exception) -> ApiError:
    """The API error of a refused session step: 404 for a missing session, 409 for a conflict, else 400.

    Args:
        exc: The error of :mod:`activelabel.annotate.session_flow`.

    Returns:
        The API error, with the code and params of ``exc``.
    """
    if isinstance(exc, sessions.SessionNotFound):
        return ApiError(
            404, "session_not_found", "This annotation session does not exist (it may have been closed)."
        )
    assert isinstance(exc, CodedError)
    return ApiError(
        409 if isinstance(exc, flow.SessionConflict) else 400, exc.code, message_of(exc), **exc.params
    )


# -- sessions -----------------------------------------------------------------
@router.get("/projects/{project_id}/annotate")
def list_sessions(project_id: int, state: AppState = STATE) -> dict[str, Any]:
    """Annotation sessions of a project, newest first.

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        ``{sessions, edited_count, edited}``: the sessions of the project, newest first; how many images
        were edited in the FiftyOne App and are not in the project yet (#700), and how many of them each
        session holds (by session id; see :func:`activelabel.annotate.edited.summary`). The count asks
        the database for a fingerprint of the session images and reads them only when one was saved
        since the last count; it is 0 without an open session, so the call stays cheap.
    """
    project = state.project(project_id)
    project_dir = state.store.dir(project_id)
    return {
        "sessions": [sessions.public(s) for s in sessions.list_sessions(project_dir)],
        **edited.summary(project_dir, partial(open_dataset, project, state), project.task),
    }


def _send_job(
    state: AppState,
    project: Project,
    tool: Any,
    settings: ToolSettings,
    body: SendBody,
    image_ids: list[str],
    progress: Progress,
) -> dict[str, Any]:
    """Body of the ``annotate_send`` job: refresh the FiftyOne dataset, send the images, record the session.

    Args:
        state: The shared state of the application.
        project: The project the images belong to.
        tool: The annotation tool that receives the images.
        settings: The saved settings (URL, user, secret) of that tool.
        body: The request (tool name and scope).
        image_ids: The images to send.
        progress: Where the job reports its progress.

    Returns:
        ``{session, links, step}`` (see :func:`activelabel.annotate.session_flow.send_session`).
    """
    progress.update(done=0, total=PROGRESS_STEPS, message="Preparing the FiftyOne dataset")
    dataset = prepare_dataset(
        project, state, progress.share(0, DATASET_STEPS, "Preparing the FiftyOne dataset")
    )
    progress.update(done=DATASET_STEPS + 5, message=f"Sending to {body.tool}")
    result = flow.send_session(
        state.store.dir(project.id),
        project,
        tool,
        settings,
        dataset,
        tool_name=body.tool,
        scope=body.scope,
        image_ids=image_ids,
        task=body.task if body.scope == "task" else None,
        job=body.job if body.scope == "task" else None,
    )
    progress.update(done=PROGRESS_STEPS)
    return result


@router.post("/projects/{project_id}/annotate")
def send(project_id: int, body: SendBody, state: AppState = STATE) -> dict[str, Any]:
    """Send images to a tool (job; result ``{session, links}``).

    Args:
        project_id: Id of the project.
        body: The tool, the scope and the images or issue to send.
        state: The shared state of the application.

    Returns:
        The queued job (id and state); its result is read from the job when it finishes.

    Raises:
        ApiError: ``fiftyone_keypoints_not_editable`` (400) for a keypoints project, which the FiftyOne
            App cannot edit, ``fiftyone_regression_not_editable`` (400) for a regression project (its values
            are edited in ActiveLabel and only shown in FiftyOne), plus the usual errors of the tool, scope
            and images.
    """
    project = state.project(project_id)
    tool_name(body.tool)
    tool = session_tool(body.tool)
    if project.task is Task.KEYPOINTS:  # the FiftyOne App cannot edit keypoints
        raise ApiError(
            400,
            "fiftyone_keypoints_not_editable",
            "The FiftyOne App does not edit keypoints: edit them in the image window of ActiveLabel.",
        )
    if project.task is Task.REGRESSION:  # values are edited in ActiveLabel; FiftyOne only shows them (#619)
        raise ApiError(
            400,
            "fiftyone_regression_not_editable",
            "The FiftyOne App edits no values: edit them in ActiveLabel (Images).",
        )
    if body.scope not in sessions.SCOPES:
        raise ApiError(
            400,
            "scope_unknown",
            f"Unknown scope '{body.scope}' (use: {', '.join(sessions.SCOPES)}).",
            scope=body.scope,
        )
    manifest = state.manifest_with_images(project_id)
    state.busy(project_id)
    settings = tool_settings(state, body.tool)
    if body.scope == "task" and body.task is not None:
        try:
            TaskStore(state.store.dir(project_id)).get(body.task)
        except TaskNotFound:
            raise ApiError(404, "task_not_found", "This task does not exist.") from None
    try:
        image_ids = sessions.select_images(
            manifest, body.scope, body.ids, body.issue, task=body.task, job=body.job
        )
    except ValueError as exc:
        raise bad_request(exc) from exc
    job = partial(_send_job, state, project, tool, settings, body, image_ids)
    return state.jobs.submit_if_idle(project_id, "annotate_send", job).as_dict()


def _pull_job(
    state: AppState,
    project: Project,
    tool: Any,
    settings: ToolSettings,
    session: dict[str, Any],
    session_id: str,
    progress: Progress,
    auto_apply: bool = False,
) -> dict[str, Any]:
    """Body of the ``annotate_pull`` job: read the annotations back, summarise and keep them for applying.

    With ``auto_apply`` (the "Enviar ao ActiveLabel" button of the FiftyOne App) the edits are applied at
    once when nothing needs a look (see :func:`activelabel.annotate.session_flow.needs_review`) and the
    project does not ask for a review first; otherwise they wait for the review, as always.

    Args:
        state: The shared state of the application.
        project: The project of the session.
        tool: The annotation tool to read from.
        settings: The saved settings (URL, user, secret) of that tool.
        session: The session record (tool, images and reference of the send).
        session_id: Id of the session.
        progress: Where the job reports its progress.
        auto_apply: Apply at once when nothing needs a review.

    Returns:
        ``{session, diff}``, with ``applied`` (the counts) when the edits were applied at once, or
        ``review`` (why not) when they wait for the review.
    """
    project_dir = state.store.dir(project.id)
    progress.update(message=f"Reading annotations from {session['tool']}")
    result = flow.pull_session(
        project_dir, project, tool, settings, open_dataset(project, state), session, session_id
    )
    if auto_apply:
        why = flow.review_reason(project_dir, result["diff"])
        if why:
            result["review"] = why
        else:
            try:
                result["applied"] = _apply_pulled(state, project.id, session_id)
            except ApiError as exc:  # the project changed meanwhile: the review shows it
                result["review"] = exc.code
            result["session"] = sessions.public(_session(state, project.id, session_id))
    return result


@router.post("/projects/{project_id}/annotate/{session_id}/pull")
def pull(
    project_id: int,
    session_id: str,
    apply: str = Query("", pattern="^(|auto)$"),
    state: AppState = STATE,
) -> dict[str, Any]:
    """Read the annotations back and summarise the changes (job; result ``{session, diff}``).

    Args:
        project_id: Id of the project.
        session_id: Id of the annotation session.
        apply: ``auto`` applies the edits at once when nothing needs a review (see :func:`_pull_job`); an
            applied session can then be read back again (its images were edited again after a send from
            the App).
        state: The shared state of the application.

    Returns:
        The queued job (id and state); its result is read from the job when it finishes.
    """
    session = _session(state, project_id, session_id)
    again = (
        session["status"] == sessions.APPLIED and apply == "auto"
    )  # edited again after a send from the App
    if session["status"] in (sessions.APPLIED, sessions.DISCARDED) and not again:
        raise ApiError(
            409,
            "session_finished",
            f"This session was already {session['status']}. Start a new one.",
            status=session["status"],
        )
    state.busy(project_id)
    project = state.project(project_id)
    tool = session_tool(session["tool"])
    settings = tool_settings(state, session["tool"])
    job = partial(_pull_job, state, project, tool, settings, session, session_id, auto_apply=apply == "auto")
    return state.jobs.submit_if_idle(project_id, "annotate_pull", job).as_dict()


@router.post("/projects/{project_id}/annotate/{session_id}/apply")
def apply_session(project_id: int, session_id: str, state: AppState = STATE) -> dict[str, Any]:
    """Make the pulled annotations the ground truth of the session images.

    Args:
        project_id: Id of the project.
        session_id: Id of the annotation session.
        state: The shared state of the application.

    Returns:
        ``{applied}``: the counts of what was applied.
    """
    _session(state, project_id, session_id)
    with state.idle(project_id):
        return {"applied": _apply_pulled(state, project_id, session_id)}


def _apply_pulled(state: AppState, project_id: int, session_id: str) -> dict[str, Any]:
    """Make the pulled annotations of a session the ground truth (the caller checked that nothing else runs).

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        session_id: Id of the annotation session.

    Returns:
        The counts of what was applied (see :func:`activelabel.annotate.session_flow.apply_pulled`).

    Raises:
        ApiError: 400 ``pull_first``; 404 ``session_not_found``; 409 ``already_applied``,
            ``already_discarded`` or ``annotations_changed``.
    """
    try:
        return flow.apply_pulled(
            state.store,
            partial(state.manifest, project_id),
            project_id,
            session_id,
            partial(_tell_tool, state, project_id),
        )
    except (CodedError, sessions.SessionNotFound) as exc:
        raise _flow_error(exc) from exc


@router.post("/projects/{project_id}/annotate/{session_id}/undo")
def undo_apply(project_id: int, session_id: str, state: AppState = STATE) -> dict[str, Any]:
    """Take back the apply of a session: the safety copy made by the apply becomes the annotations again.

    The session goes back to ``pulled``, so its edits can be reviewed and applied again, or discarded. A
    project that had no annotations before the apply has none again.

    Args:
        project_id: Id of the project.
        session_id: Id of the annotation session.
        state: The shared state of the application.

    Returns:
        ``{session, restored}``: the session and the result of the restore.

    Raises:
        ApiError: 409 ``undo_not_applied`` when the session is not applied (or its safety copy is gone),
            409 ``undo_changed_since`` when the annotations changed after the apply (the copy would undo
            that too).
    """
    with state.idle(project_id):
        try:
            return flow.undo_apply(state.store, project_id, session_id)
        except (CodedError, sessions.SessionNotFound) as exc:
            raise _flow_error(exc) from exc


@router.get("/projects/{project_id}/annotate/prefs")
def get_prefs(project_id: int, state: AppState = STATE) -> dict[str, Any]:
    """How the project's edit sessions are brought back.

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        ``{review_first}``.
    """
    state.project(project_id)
    return sessions.load_prefs(state.store.dir(project_id))


@router.put("/projects/{project_id}/annotate/prefs")
def put_prefs(project_id: int, body: PrefsBody, state: AppState = STATE) -> dict[str, Any]:
    """Choose whether edits sent from the FiftyOne App wait for a review ("Revisar antes de aplicar").

    Args:
        project_id: Id of the project.
        body: ``{review_first}``.
        state: The shared state of the application.

    Returns:
        The preferences as saved.
    """
    state.project(project_id)
    return sessions.save_prefs(state.store.dir(project_id), body.review_first)


@router.post("/projects/{project_id}/annotate/{session_id}/discard")
def discard_session(project_id: int, session_id: str, state: AppState = STATE) -> dict[str, bool]:
    """Throw away the pulled annotations (the project does not change) and undo the edits in the tool.

    The check and the change of status happen under the lock of the annotations, like in apply, so of
    an apply and a discard of the same session exactly one wins and the other is refused (409).

    Args:
        project_id: Id of the project.
        session_id: Id of the annotation session.
        state: The shared state of the application.

    Returns:
        ``{discarded: true}``.
    """
    _session(state, project_id, session_id)
    try:
        flow.discard_session(state.store.dir(project_id), session_id, partial(_tell_tool, state, project_id))
    except (CodedError, sessions.SessionNotFound) as exc:
        raise _flow_error(exc) from exc
    return {"discarded": True}


@router.delete("/projects/{project_id}/annotate/{session_id}")
def close_session(project_id: int, session_id: str, state: AppState = STATE) -> dict[str, bool]:
    """Forget a session.

    A session of a tool that has no edit sessions any more (an old workspace may still hold one) is only
    forgotten: no tool is contacted.

    Args:
        project_id: Id of the project.
        session_id: Id of the annotation session.
        state: The shared state of the application.

    Returns:
        ``{closed: true}``.
    """
    session = _session(state, project_id, session_id)
    with state.idle(project_id):
        if session["tool"] in SESSION_TOOLS:
            settings = credentials.load_settings(state.settings.workspace, session["tool"])
            try:
                tool_adapter(session["tool"]).close(
                    open_dataset(state.project(project_id), state), settings, session.get("ref", {})
                )
            except ToolError as exc:
                raise tool_failure(exc, session["tool"]) from exc
        sessions.close(state.store.dir(project_id), session_id)
        return {"closed": True}
