"""The life of an edit session in an external tool: send, pull, review, apply, undo and discard.

The web layer resolves the tool and the dataset and queues the jobs; the rules live here. Anything that
needs the tool or its dataset is given as an argument, so this module never imports the web layer.
"""

from __future__ import annotations

import hashlib
import logging
from collections.abc import Callable
from pathlib import Path
from typing import Any

from activelabel.annotations.links import label_hash
from activelabel.core.errors import CodedError, ConflictError
from activelabel.core.storage import now, read_json, write_json
from activelabel.fiftyone_bridge import sessions
from activelabel.labels.model import Label, annotations_lock, annotations_path, load_annotations
from activelabel.sync import diff as diffing
from activelabel.sync.contract import Pulled
from activelabel.workspace import backups
from activelabel.workspace.projects import Project, ProjectStore

log = logging.getLogger(__name__)

#: Tells the tool that a session was applied or discarded: ``notify(session, applied)``.
Notify = Callable[[dict[str, Any], bool], None]


class SessionConflict(ConflictError):
    """The session is in a state that refuses the step (HTTP 409 at the web layer); nothing changed."""


def local_hashes(project_dir: Path, image_ids: list[str]) -> dict[str, str]:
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


def file_hash(project_dir: Path) -> str:
    """Hash of the project's ``annotations.json`` (to notice that it changed after an apply).

    Args:
        project_dir: Folder of the project.

    Returns:
        The SHA-256 of the file, or ``""`` when there is none.
    """
    path = annotations_path(project_dir)
    return hashlib.sha256(path.read_bytes()).hexdigest() if path.exists() else ""


def pulled_file(project_dir: Path, session_id: str) -> Path:
    """Where the annotations read back for a session are kept.

    Args:
        project_dir: Folder of the project.
        session_id: Id of the annotation session.

    Returns:
        Path of the file that holds the annotations read back for the session.
    """
    return sessions.session_dir(project_dir, session_id) / "pulled.json"


def needs_review(summary: dict[str, Any]) -> str:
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


def tell_tool(
    project_dir: Path,
    project: Project,
    session: dict[str, Any],
    tool_of: Callable[[], Any],
    dataset_of: Callable[[], Any],
    applied: bool,
) -> None:
    """Let the tool bring its copy of the session images in line with the project (apply or discard).

    Best effort: the project is already settled when this runs, so a failure is logged, not raised (the
    images then keep what the tool shows, as before).

    Args:
        project_dir: Folder of the project.
        project: The project of the session.
        session: The session that was applied or discarded.
        tool_of: Gives the tool adapter.
        dataset_of: Gives the tool's dataset of the project.
        applied: True after an apply (the images now equal the project), False after a discard (they go
            back to the project's labels).
    """
    annotations = load_annotations(project_dir)
    labels = annotations.images if annotations else {}
    try:
        tool = tool_of()
        if applied:
            tool.applied(dataset_of(), session["image_ids"], project, labels, session.get("marks"))
        else:
            tool.discarded(dataset_of(), session["image_ids"], project, labels)
    except Exception:  # noqa: BLE001 - never fail an apply or a discard that already happened
        log.warning("Could not update the tool after the session %s", session["id"], exc_info=True)


def send_session(
    project_dir: Path,
    project: Project,
    tool: Any,
    settings: Any,
    dataset: Any,
    *,
    tool_name: str,
    scope: str,
    image_ids: list[str],
    task: int | None,
    job: int | None,
) -> dict[str, Any]:
    """Send the images to the tool and record the session; an open one with the same images is reused.

    Args:
        project_dir: Folder of the project.
        project: The project the images belong to.
        tool: The annotation tool that receives the images.
        settings: The saved settings (URL, user, secret) of that tool.
        dataset: The tool's dataset of the project, already refreshed.
        tool_name: Name of the tool.
        scope: What was selected (see :data:`activelabel.fiftyone_bridge.sessions.SCOPES`).
        image_ids: The images to send.
        task: The task of scope ``task``, else None.
        job: The job of scope ``task``, else None.

    Returns:
        ``{session, links, step}``, plus ``kept_fiftyone_edits`` when some images keep edits made in FiftyOne.
    """
    existing = sessions.find_open(project_dir, tool_name, scope, image_ids, task, job)
    session_id = existing["id"] if existing else sessions.new_id()  # the same images: the same session (#699)
    sent = tool.send(dataset, image_ids, project, settings, session_id)
    if existing:
        session = sessions.update(project_dir, session_id, links=sent.links, ref=sent.ref)
    else:
        session = sessions.create(
            project_dir,
            tool_name,
            scope,
            image_ids,
            sent.links,
            sent.ref,
            session_id=session_id,
            task=task,
            job=job,
        )
    result: dict[str, Any] = {"session": sessions.public(session), "links": sent.links, "step": "annotate"}
    if sent.kept:  # images that still show edits of an earlier session (not brought back yet)
        result["kept_fiftyone_edits"] = sent.kept
    return result


def pull_session(
    project_dir: Path,
    project: Project,
    tool: Any,
    settings: Any,
    dataset: Any,
    session: dict[str, Any],
    session_id: str,
) -> dict[str, Any]:
    """Read the annotations back, summarise the changes and keep them for applying.

    Args:
        project_dir: Folder of the project.
        project: The project of the session.
        tool: The annotation tool to read from.
        settings: The saved settings of that tool.
        dataset: The tool's dataset of the project.
        session: The session record (images and reference of the send).
        session_id: Id of the session.

    Returns:
        ``{session, diff}``: the updated session (public form) and the summary of the changes.
    """
    image_ids: list[str] = session["image_ids"]
    pulled = tool.pull(dataset, image_ids, project, settings, session["ref"])
    annotations = load_annotations(project_dir)
    new_labels, conflicts = diffing.settle(pulled, annotations.images if annotations else {})
    is_pulled = isinstance(pulled, Pulled)
    problems = pulled.problems if is_pulled else {}
    tags = pulled.tags if is_pulled else None
    known = pulled.origins if is_pulled else {}
    origins = {
        i: o for i, o in known.items() if i in getattr(pulled, "edited", ())
    }  # others keep the project's
    summary = diffing.diff(project_dir, image_ids, new_labels, project, conflicts, problems, tags, origins)
    write_json(
        pulled_file(project_dir, session_id),
        {i: [lb.as_dict() for lb in labels] for i, labels in new_labels.items()},
    )
    updated = sessions.update(
        project_dir,
        session_id,
        status=sessions.PULLED,
        diff=summary,
        base=local_hashes(project_dir, image_ids),
        image_tags=tags,
        origins=origins,
        marks=pulled.marks if is_pulled else None,
    )
    return {"session": sessions.public(updated), "diff": summary}


def review_reason(project_dir: Path, summary: dict[str, Any]) -> str:
    """Why pulled edits wait for a review instead of being applied at once, or ``""`` when they can go in.

    Args:
        project_dir: Folder of the project (its preference "review first" counts).
        summary: The summary of the pulled changes.

    Returns:
        ``asked`` when the project wants a review first, else the reason of :func:`needs_review`.
    """
    return "asked" if sessions.load_prefs(project_dir)["review_first"] else needs_review(summary)


def apply_pulled(
    store: ProjectStore,
    manifest_of: Callable[[], Any],
    project_id: int,
    session_id: str,
    notify: Notify,
) -> dict[str, Any]:
    """Make the pulled annotations of a session the ground truth (the caller checked that nothing else runs).

    Args:
        store: The project store.
        manifest_of: Gives the image manifest of the project.
        project_id: Id of the project.
        session_id: Id of the annotation session.
        notify: Tells the tool after the apply.

    Returns:
        The counts of what was applied (with ``backup``, the safety copy made first).

    Raises:
        CodedError: ``pull_first``.
        SessionConflict: ``already_applied``, ``already_discarded`` or ``annotations_changed``.
        sessions.SessionNotFound: The session does not exist.
    """
    project_dir = store.dir(project_id)
    session = sessions.get(project_dir, session_id)
    try:
        data = read_json(pulled_file(project_dir, session_id))
    except ValueError:  # damaged file: the annotations have to be brought back again
        data = None
    if session["status"] != sessions.PULLED or data is None:
        raise CodedError("pull_first", "Bring the annotations back first (Pull), then review and apply them.")
    new_labels = {i: [Label.from_dict(x) for x in items] for i, items in data.items()}
    with annotations_lock(project_dir):  # the check and the write see the same labels
        session = sessions.get(project_dir, session_id)  # again: a second click or a discard came first
        if session["status"] == sessions.APPLIED:
            raise SessionConflict("already_applied", "These annotations were already applied.")
        if session["status"] == sessions.DISCARDED:
            raise SessionConflict("already_discarded", "These annotations were already discarded.")
        base: dict[str, str] = session.get("base") or {}
        current = local_hashes(project_dir, session["image_ids"])
        changed = sum(1 for i, h in current.items() if base.get(i) != h)
        if changed:
            raise SessionConflict(
                "annotations_changed",
                f"The annotations of {changed} images changed since you brought them back: "
                "bring them back again.",
                count=changed,
            )
        counts = diffing.apply(
            store,
            project_id,
            manifest_of(),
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
            applied_file=file_hash(project_dir),
        )
        notify(session, True)
    return counts


def undo_apply(store: ProjectStore, project_id: int, session_id: str) -> dict[str, Any]:
    """Take back the apply of a session: the safety copy made by the apply becomes the annotations again.

    The session goes back to ``pulled``. A project that had no annotations before the apply has none again.

    Args:
        store: The project store.
        project_id: Id of the project.
        session_id: Id of the annotation session.

    Returns:
        ``{session, restored}``: the session (public form) and the result of the restore.

    Raises:
        SessionConflict: ``undo_not_applied`` (not applied, or the safety copy is gone) or
            ``undo_changed_since`` (the annotations changed after the apply).
        sessions.SessionNotFound: The session does not exist.
    """
    project_dir = store.dir(project_id)
    with annotations_lock(project_dir):
        session = sessions.get(project_dir, session_id)
        applied = session.get("applied") or {}
        if session["status"] != sessions.APPLIED or "backup" not in applied:
            raise SessionConflict("undo_not_applied", "Only an applied session can be undone.")
        if session.get("applied_file") != file_hash(project_dir):
            raise SessionConflict(
                "undo_changed_since",
                "The annotations changed after this apply, so it cannot be undone here: "
                "use the safety copies.",
            )
        if applied["backup"]:
            try:
                restored = backups.restore_backup(store, project_id, applied["backup"])
            except FileNotFoundError as exc:
                raise SessionConflict("undo_not_applied", "The safety copy of this apply is gone.") from exc
        else:  # the project had no annotations before this apply: it has none again
            annotations_path(project_dir).unlink(missing_ok=True)
            restored = {"restored": "", "backup": "", "images": 0, "labels": 0}
        updated = sessions.update(
            project_dir, session_id, status=sessions.PULLED, applied=None, applied_file=None
        )
    return {"session": sessions.public(updated), "restored": restored}


def discard_session(project_dir: Path, session_id: str, notify: Notify) -> None:
    """Throw away the pulled annotations (the project does not change) and undo the edits in the tool.

    The check and the change of status happen under the lock of the annotations, like in apply, so of
    an apply and a discard of the same session exactly one wins and the other is refused.

    Args:
        project_dir: Folder of the project.
        session_id: Id of the annotation session.
        notify: Tells the tool after the discard.

    Raises:
        SessionConflict: ``already_applied``.
        sessions.SessionNotFound: The session does not exist.
    """
    with annotations_lock(project_dir):
        session = sessions.get(project_dir, session_id)
        if session["status"] == sessions.APPLIED:
            raise SessionConflict(
                "already_applied", "These annotations were already applied: there is nothing to discard."
            )
        sessions.update(project_dir, session_id, status=sessions.DISCARDED)
        notify(session, False)
