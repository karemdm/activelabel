"""HTTP API of the edit sessions in external tools: send, pull, apply, undo (see docs/ANNOTATION.md)."""

from __future__ import annotations

import hashlib
import logging
from functools import partial
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel

from activelabel.annotate import credentials, edited
from activelabel.annotations.links import label_hash
from activelabel.core.constants import DATASET_STEPS, PROGRESS_STEPS
from activelabel.core.storage import now, read_json, write_json
from activelabel.fiftyone_bridge import sessions
from activelabel.jobs.jobs import Progress
from activelabel.labels.model import Label, annotations_lock, annotations_path, load_annotations
from activelabel.labels.tasks import Task
from activelabel.sync import diff as diffing
from activelabel.sync.contract import Pulled, ToolError, ToolSettings
from activelabel.web.core.annotation_tools import (
    SESSION_TOOLS,
    open_dataset,
    prepare_dataset,
    session_tool,
    tool_adapter,
    tool_name,
    tool_settings,
)
from activelabel.web.core.errors import ApiError, bad_request, tool_failure
from activelabel.web.core.state import AppState, get_state
from activelabel.workspace import backups
from activelabel.workspace.projects import Project
from activelabel.workspace.tasks_store import TaskNotFound, TaskStore

router = APIRouter(prefix="/api")
STATE = Depends(get_state)
log = logging.getLogger(__name__)


class PrefsBody(BaseModel):
    """Body of PUT /projects/{id}/annotate/prefs."""

    review_first: bool = False


class SendBody(BaseModel):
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


def _local_hashes(project_dir: Path, image_ids: list[str]) -> dict[str, str]:
    """Hash of the local labels of each image (to notice later that they changed).

    Args:
        project_dir: Folder of the project.
        image_ids: The images to hash the labels of.

    Returns:
        Hash of the local labels of each image, by image id.
    """
    annotations = load_annotations(project_dir)
    images = annotations.images if annotations else {}
    return {i: label_hash(images.get(i, [])) for i in image_ids}


def _tell_tool(state: AppState, project_id: int, session: dict[str, Any], applied: bool) -> None:
    """Let the tool bring its copy of the session images in line with the project (apply or discard).

    Best effort: the project is already settled when this runs, so a failure is logged, not raised (the
    images then keep what the tool shows, as before).

    Args:
        state: the application state.
        project_id: id of the project.
        session: the session that was applied or discarded.
        applied: True after an apply (the images now equal the project), False after a discard (they go
            back to the project's labels).
    """
    if session["tool"] not in SESSION_TOOLS:
        return
    project = state.project(project_id)
    annotations = load_annotations(state.store.dir(project_id))
    labels = annotations.images if annotations else {}
    try:
        tool = tool_adapter(session["tool"])
        hook = tool.applied if applied else tool.discarded
        hook(open_dataset(project, state), session["image_ids"], project, labels)
    except Exception:  # noqa: BLE001 - never fail an apply or a discard that already happened
        log.warning("Could not update the tool after the session %s", session["id"], exc_info=True)


def _pulled_file(state: AppState, project_id: int, session_id: str) -> Path:
    """Where the annotations read back for a session are kept.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        session_id: Id of the annotation session.

    Returns:
        Path of the file that holds the annotations read back for the session.
    """
    return sessions.session_dir(state.store.dir(project_id), session_id) / "pulled.json"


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
        ``{session, links, step}``, plus ``kept_fiftyone_edits`` when some images keep edits made in FiftyOne.
        An open session with the same scope and images is reused, not duplicated.
    """
    project_dir = state.store.dir(project.id)
    progress.update(done=0, total=PROGRESS_STEPS, message="Preparing the FiftyOne dataset")
    dataset = prepare_dataset(
        project, state, progress.share(0, DATASET_STEPS, "Preparing the FiftyOne dataset")
    )
    progress.update(done=DATASET_STEPS + 5, message=f"Sending to {body.tool}")
    task = body.task if body.scope == "task" else None
    job = body.job if body.scope == "task" else None
    existing = sessions.find_open(project_dir, body.tool, body.scope, image_ids, task, job)
    session_id = existing["id"] if existing else sessions.new_id()  # the same images: the same session (#699)
    sent = tool.send(dataset, image_ids, project, settings, session_id)
    if existing:
        session = sessions.update(project_dir, session_id, links=sent.links, ref=sent.ref)
    else:
        session = sessions.create(
            project_dir,
            body.tool,
            body.scope,
            image_ids,
            sent.links,
            sent.ref,
            session_id=session_id,
            task=task,
            job=job,
        )
    result: dict[str, Any] = {
        "session": sessions.public(session),
        "links": sent.links,
        "step": "annotate",
    }
    if sent.kept:  # images that still show edits of an earlier session (not brought back yet)
        result["kept_fiftyone_edits"] = sent.kept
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
    return state.jobs.submit(project_id, "annotate_send", job).as_dict()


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
    once when nothing needs a look (see :func:`_needs_review`) and the project does not ask for a review
    first (``annotate_prefs.json``); otherwise they wait for the review, as always.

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
        ``{session, diff}``: the updated session and the summary of the changes, with ``applied`` (the counts)
        when the edits were applied at once, or ``review`` (why not) when they wait for the review.
    """
    project_dir = state.store.dir(project.id)
    image_ids: list[str] = session["image_ids"]
    progress.update(message=f"Reading annotations from {session['tool']}")
    pulled = tool.pull(open_dataset(project, state), image_ids, project, settings, session["ref"])
    annotations = load_annotations(project_dir)
    new_labels, conflicts = diffing.settle(pulled, annotations.images if annotations else {})
    problems = pulled.problems if isinstance(pulled, Pulled) else {}
    tags = pulled.tags if isinstance(pulled, Pulled) else None
    known = pulled.origins if isinstance(pulled, Pulled) else {}
    origins = {
        i: o for i, o in known.items() if i in getattr(pulled, "edited", ())
    }  # others keep the project's
    summary = diffing.diff(project_dir, image_ids, new_labels, project, conflicts, problems, tags, origins)
    write_json(
        _pulled_file(state, project.id, session_id),
        {i: [lb.as_dict() for lb in labels] for i, labels in new_labels.items()},
    )
    updated = sessions.update(
        project_dir,
        session_id,
        status=sessions.PULLED,
        diff=summary,
        base=_local_hashes(project_dir, image_ids),
        image_tags=tags,
        origins=origins,
    )
    result: dict[str, Any] = {"session": sessions.public(updated), "diff": summary}
    if auto_apply:
        why = "asked" if sessions.load_prefs(project_dir)["review_first"] else _needs_review(summary)
        if why:
            result["review"] = why
        else:
            try:
                result["applied"] = _apply_pulled(state, project.id, session_id)
            except ApiError as exc:  # the project changed meanwhile: the review shows it
                result["review"] = exc.code
            result["session"] = sessions.public(_session(state, project.id, session_id))
    return result


def _needs_review(summary: dict[str, Any]) -> str:
    """Why pulled edits must be reviewed before they are applied, or ``""`` when they can go in at once.

    Args:
        summary: The summary of the changes (see :func:`activelabel.sync.diff.diff`).

    Returns:
        ``nothing_changed``, ``problems`` (shapes that cannot be read as they are, conflicts) or
        ``unknown_classes``; ``""`` when the edits can be applied.
    """
    if not summary.get("images_changed"):
        return "nothing_changed"
    if summary.get("problems"):
        return "problems"
    if summary.get("unknown_classes"):
        return "unknown_classes"
    return ""


def _file_hash(project_dir: Path) -> str:
    """Hash of the project's ``annotations.json`` (to notice that it changed after an apply).

    Args:
        project_dir: Folder of the project.

    Returns:
        The SHA-256 of the file, or ``""`` when there is none.
    """
    path = annotations_path(project_dir)
    return hashlib.sha256(path.read_bytes()).hexdigest() if path.exists() else ""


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
    return state.jobs.submit(project_id, "annotate_pull", job).as_dict()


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
    state.busy(project_id)
    return {"applied": _apply_pulled(state, project_id, session_id)}


def _apply_pulled(state: AppState, project_id: int, session_id: str) -> dict[str, Any]:
    """Make the pulled annotations of a session the ground truth (the caller checked that nothing else runs).

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        session_id: Id of the annotation session.

    Returns:
        The counts of what was applied (with ``backup``, the safety copy made first).

    Raises:
        ApiError: 400 ``pull_first``; 409 ``already_applied``, ``already_discarded`` or
            ``annotations_changed``.
    """
    session = _session(state, project_id, session_id)
    try:
        data = read_json(_pulled_file(state, project_id, session_id))
    except ValueError:  # damaged file: the annotations have to be brought back again
        data = None
    if session["status"] != sessions.PULLED or data is None:
        raise ApiError(
            400, "pull_first", "Bring the annotations back first (Pull), then review and apply them."
        )
    new_labels = {i: [Label.from_dict(x) for x in items] for i, items in data.items()}
    project_dir = state.store.dir(project_id)
    with annotations_lock(project_dir):  # the check and the write see the same labels
        session = _session(state, project_id, session_id)  # again: a second click or a discard came first
        if session["status"] == sessions.APPLIED:
            raise ApiError(409, "already_applied", "These annotations were already applied.")
        if session["status"] == sessions.DISCARDED:
            raise ApiError(409, "already_discarded", "These annotations were already discarded.")
        base: dict[str, str] = session.get("base") or {}
        current = _local_hashes(project_dir, session["image_ids"])
        changed = sum(1 for i, h in current.items() if base.get(i) != h)
        if changed:
            raise ApiError(
                409,
                "annotations_changed",
                f"The annotations of {changed} images changed since you brought them back: "
                "bring them back again.",
                count=changed,
            )
        counts = diffing.apply(
            state.store,
            project_id,
            state.manifest(project_id),
            session["image_ids"],
            new_labels,
            last_session={"tool": session["tool"], "session": session_id, "at": now()},
            image_tags=session.get("image_tags"),
            origins=session.get("origins"),
        )
        sessions.update(
            project_dir,
            session_id,
            status=sessions.APPLIED,
            applied=counts,
            applied_file=_file_hash(project_dir),
        )
        _tell_tool(state, project_id, session, applied=True)
    return counts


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
    project_dir = state.store.dir(project_id)
    state.busy(project_id)
    with annotations_lock(project_dir):
        session = _session(state, project_id, session_id)
        applied = session.get("applied") or {}
        if session["status"] != sessions.APPLIED or "backup" not in applied:
            raise ApiError(409, "undo_not_applied", "Only an applied session can be undone.")
        if session.get("applied_file") != _file_hash(project_dir):
            raise ApiError(
                409,
                "undo_changed_since",
                "The annotations changed after this apply, so it cannot be undone here: "
                "use the safety copies.",
            )
        if applied["backup"]:
            try:
                restored = backups.restore_backup(state.store, project_id, applied["backup"])
            except FileNotFoundError as exc:
                raise ApiError(409, "undo_not_applied", "The safety copy of this apply is gone.") from exc
        else:  # the project had no annotations before this apply: it has none again
            annotations_path(project_dir).unlink(missing_ok=True)
            restored = {"restored": "", "backup": "", "images": 0, "labels": 0}
        updated = sessions.update(
            project_dir, session_id, status=sessions.PULLED, applied=None, applied_file=None
        )
    return {"session": sessions.public(updated), "restored": restored}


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
    project_dir = state.store.dir(project_id)
    with annotations_lock(project_dir):
        session = _session(state, project_id, session_id)
        if session["status"] == sessions.APPLIED:
            raise ApiError(
                409, "already_applied", "These annotations were already applied: there is nothing to discard."
            )
        sessions.update(project_dir, session_id, status=sessions.DISCARDED)
        _tell_tool(state, project_id, session, applied=False)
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
    state.busy(project_id)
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
