"""Give one class to many images at once (``POST /projects/{id}/labels/bulk``) and take it back in one step.

Every image gets the same checks and the same ``revision`` rule as a single edit, and the images are saved
together with :func:`activelabel.annotations.edit.save_many_image_labels` (one write of ``annotations.json``,
however many images). The whole request is checked first and nothing is written when any image is refused: the
refusal lists every image with its problem. Before the first write one safety copy
of ``annotations.json`` is made (reason ``bulk``), and the labels each image had are kept in
``bulk_undo.json`` with a token, so :func:`undo_bulk` puts them back. Only the last bulk change can be
undone, and an image edited since is reported instead of overwritten. Nothing is sent to CVAT: the images
are marked as edited here, like any edit.
"""

from __future__ import annotations

import secrets
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from activelabel.annotations import edit
from activelabel.core.errors import CodedError, ConflictError, NotFoundError
from activelabel.core.storage import now, read_json, write_json
from activelabel.labels.model import Label, annotations_lock, load_annotations
from activelabel.labels.tasks import Task
from activelabel.workspace.backups import make_backup
from activelabel.workspace.projects import ProjectStore

ADD = "add"
REPLACE = "replace"
MODES = (ADD, REPLACE)
UNDO_FILE = "bulk_undo.json"
LABELS_CHANGED = "labels_changed"


@dataclass
class BulkResult:
    """What :func:`bulk_set_class` did.

    Attributes:
        changed: images whose labels were written.
        unchanged: images left as they were (they already had that class, or have no label to change).
        revisions: new revision of each image written, by image id.
        classes_added: classes added to the project.
        backup: file name of the safety copy ("" when the project had no annotations yet).
        undo: token for :func:`undo_bulk`.
    """

    changed: int
    unchanged: int
    revisions: dict[str, str]
    classes_added: list[str]
    backup: str
    undo: str


def _new_labels(task: Task, current: list[Label], name: str, mode: str) -> list[Label]:
    """The labels an image gets for a bulk class.

    Args:
        task: the project type.
        current: the labels of the image now.
        name: the class.
        mode: ``add`` (a label of the class is added) or ``replace`` (classification: the image gets only that
            label; other types: every existing label takes the class and keeps its shape).

    Returns:
        The new labels (equal to ``current`` when nothing changes).
    """
    if mode == ADD:
        return [*current, Label(name)]
    if task is Task.CLASSIFICATION:
        return [Label(name)]
    return [
        Label(**{**lb.__dict__, "label": name, "interpolated": None}) for lb in current
    ]  # reclassified: confirmed


def _conflict(image_id: str, problem: str, **extra: Any) -> dict[str, Any]:
    """One entry of the conflict report.

    Args:
        image_id: the image.
        problem: ``labels_changed`` or a problem of :data:`activelabel.annotations.edit.EDIT_PROBLEMS`.
        **extra: more fields (``revision``: the current one).

    Returns:
        ``{id, problem, ...}``.
    """
    return {"id": image_id, "problem": problem, **extra}


def _refuse(conflicts: list[dict[str, Any]]) -> CodedError:
    """The error for a request that cannot be applied as a whole.

    Args:
        conflicts: the conflict entries, one per image.

    Returns:
        ``bulk_conflicts`` with ``count`` and the first :data:`edit.MAX_LISTED` entries as ``images``.
    """
    return ConflictError(
        "bulk_conflicts",
        f"{len(conflicts)} images cannot be changed; nothing was written.",
        count=len(conflicts),
        images=conflicts[: edit.MAX_LISTED],
    )


def bulk_set_class(
    store: ProjectStore,
    project_id: int,
    image_ids: list[str],
    name: str,
    mode: str,
    revisions: dict[str, str] | None = None,
    add_classes: bool = False,
    origin: str = "",
    dry_run: bool = False,
) -> BulkResult:
    """Give a class to many images, all or none.

    Args:
        store: the project store.
        project_id: id of the project.
        image_ids: the images (the caller checks that they are in the project), each used once.
        name: the class.
        mode: ``add`` (adds a label of the class: classification only, an image that already has a label is a
            ``multiple_classes`` conflict) or ``replace`` (see :func:`_new_labels`; an image of a shape type
            without labels has nothing to change and is left alone).
        revisions: the revision of each image as read; an image whose labels differ is a conflict (an image
            without an entry is not checked).
        add_classes: add the class to the project when it is not there.
        origin: where the images came from (``grid``, ``cluster``, ``selection``...), kept in the undo record.
        dry_run: only count the images that would change (nothing is written, no class is checked or added).

    Returns:
        A :class:`BulkResult` (for a dry run, only ``changed`` and ``unchanged``).

    Raises:
        CodedError: ``bulk_mode_invalid`` or ``bulk_add_needs_classification`` (400), ``classes_new`` (the
            class is not in the project and ``add_classes`` is False), ``bulk_conflicts`` (nothing was
            written: ``images`` lists ``{id, problem}``; ``labels_changed`` adds the current ``revision``).
    """
    return _apply(
        store, project_id, {i: name for i in image_ids}, (mode, origin), revisions or {}, add_classes, dry_run
    )


def bulk_set_classes(store: ProjectStore, project_id: int, names: dict[str, str], origin: str) -> BulkResult:
    """Give each image a class of its own, replacing its labels, all or none, with one undo (#2305).

    The suggestions of the label check are accepted this way: each image gets the class suggested for it, and
    one "Undo" takes them all back.

    Args:
        store: the project store.
        project_id: id of the project.
        names: image id to the class it gets (the caller checks that the images are in the project).
        origin: where the change came from, kept in the undo record.

    Returns:
        A :class:`BulkResult`.

    Raises:
        CodedError: ``classes_new`` (a class is not in the project) or ``bulk_conflicts`` (nothing
            was written).
    """
    return _apply(store, project_id, names, (REPLACE, origin), {}, False, False)


def _apply(
    store: ProjectStore,
    project_id: int,
    names: dict[str, str],
    how: tuple[str, str],
    revisions: dict[str, str],
    add_classes: bool,
    dry_run: bool,
) -> BulkResult:
    """Give each image its class (see :func:`bulk_set_class`), all or none.

    Args:
        store: the project store.
        project_id: id of the project.
        names: image id to its class.
        how: the mode (``add`` or ``replace``) and the origin of the images.
        revisions: the revision of each image as read (an image without an entry is not checked).
        add_classes: add the classes to the project when they are not there.
        dry_run: only count the images that would change.

    Returns:
        A :class:`BulkResult` (for a dry run, only ``changed`` and ``unchanged``).

    Raises:
        CodedError: as :func:`bulk_set_class`.
    """
    mode, origin = how
    if mode not in MODES:
        raise CodedError("bulk_mode_invalid", f"The mode must be one of: {', '.join(MODES)}.")
    project_dir = store.dir(project_id)
    with annotations_lock(project_dir):
        project = store.get(project_id)
        if mode == ADD and project.task is not Task.CLASSIFICATION:
            raise CodedError(
                "bulk_add_needs_classification", "Adding a class without a shape is only for classification."
            )
        found = load_annotations(project_dir)
        before = {i: list(found.images.get(i, [])) if found else [] for i in names}
        points = edit.expected_points(found.images, "", []) if found else {}
        plan = _plan(project.task, before, names, mode, revisions, points)
        if not plan or dry_run:
            return BulkResult(len(plan), len(before) - len(plan), {}, [], "", "")
        known = {c.lower() for c in project.classes}
        added = sorted({names[i] for i in plan if names[i].lower() not in known})
        if added and not add_classes:
            raise ConflictError(
                "classes_new",
                f"This class is not in the project: {', '.join(added)}. Add it, or pick another class.",
                classes=added,
                count=len(added),
            )
        if added:  # the store refuses a class list it cannot hold (CodedError) before writing anything
            store.update(project_id, classes=[*project.classes, *added])
        backup = make_backup(project_dir, "bulk")
        given = ", ".join(sorted({names[i] for i in plan}))
        return _write(store, project_id, plan, before, (backup, given, mode, origin), added)


def _plan(
    task: Task,
    before: dict[str, list[Label]],
    names: dict[str, str],
    mode: str,
    revisions: dict[str, str],
    points: Any,
) -> dict[str, list[Label]]:
    """The new labels of each image that changes, after checking them all.

    Args:
        task: the project type.
        before: the labels of each image now.
        names: image id to its class.
        mode: ``add`` or ``replace``.
        revisions: the revision of each image as read.
        points: the points each shape type expects (see :func:`edit.expected_points`).

    Returns:
        The new labels by image id (an image that does not change is left out).

    Raises:
        CodedError: ``bulk_conflicts`` listing every image refused (nothing is written).
    """
    plan: dict[str, list[Label]] = {}
    conflicts: list[dict[str, Any]] = []
    for image_id, current in before.items():
        now_rev = edit.revision(current)
        if image_id in revisions and revisions[image_id] != now_rev:
            conflicts.append(_conflict(image_id, LABELS_CHANGED, revision=now_rev))
            continue
        target = _new_labels(task, current, names[image_id], mode)
        if not target or edit.revision(target) == now_rev:
            continue
        problems = edit.check_labels(task, target, points)
        if problems:
            conflicts.append(_conflict(image_id, problems[0]["problem"]))
        else:
            plan[image_id] = target
    if conflicts:
        raise _refuse(conflicts)
    return plan


def _write(
    store: ProjectStore,
    project_id: int,
    plan: dict[str, list[Label]],
    before: dict[str, list[Label]],
    change: tuple[str, str, str, str],
    added: list[str],
) -> BulkResult:
    """Save the planned labels with one write and record how to undo them (under the lock).

    When the save fails half way (the labels written, the links not), the images get their labels back and the
    error goes on.

    Args:
        store: the project store.
        project_id: id of the project.
        plan: the new labels by image id (checked under the same lock).
        before: the labels of every image of the request before the change.
        change: the safety copy of this change, the class given, the mode (``add`` or ``replace``) and
            the origin of the images.
        added: the classes added to the project for this change.

    Returns:
        The result (all images of ``plan`` were written).

    Raises:
        CodedError: ``bulk_conflicts`` when an image was refused at the write (nothing stays written).
    """
    backup, name, mode, origin = change
    project_dir = store.dir(project_id)
    try:
        _, refused = edit.save_many_image_labels(
            store, project_id, {i: (labels, edit.revision(before[i])) for i, labels in plan.items()}
        )
    except Exception:
        _put_back(store, project_id, before, set(plan))
        raise
    if refused:  # checked under the same lock: only a project changed by hand meanwhile gets here
        _put_back(store, project_id, before, set(plan))
        raise _refuse([_conflict(r["id"], r["problem"]) for r in refused])
    about = {"backup": backup, "class": name, "mode": mode, "origin": origin}
    token, revisions = record_undo(project_dir, {i: before[i] for i in plan}, about)
    return BulkResult(len(plan), len(before) - len(plan), revisions, added, backup, token)


def record_undo(
    project_dir: Path, before: dict[str, list[Label]], about: dict[str, Any]
) -> tuple[str, dict[str, str]]:
    """Keep the labels some images had before a change just written, so :func:`undo_bulk` puts them back.

    Call it under :func:`activelabel.labels.model.annotations_lock`, right after the write. The record
    replaces the one of the change before (only the last change can be undone); filling a track between its
    keyframes keeps its record here too (#4362).

    Args:
        project_dir: the project folder.
        before: the labels of each image written, before the change.
        about: what the change was (its safety copy, its origin...), kept in the record.

    Returns:
        The token of the undo, and the revision of each image now.
    """
    found = load_annotations(project_dir)
    revisions = {i: edit.revision(found.images.get(i, []) if found else []) for i in before}
    token = secrets.token_hex(8)
    images = {i: {"before": [lb.as_dict() for lb in old], "after": revisions[i]} for i, old in before.items()}
    write_json(project_dir / UNDO_FILE, {"token": token, "created": now(), **about, "images": images})
    return token, revisions


def _put_back(store: ProjectStore, project_id: int, before: dict[str, list[Label]], ids: set[str]) -> None:
    """Give the images of a failed change the labels they had, with one write (those still as before stay).

    Args:
        store: the project store.
        project_id: id of the project.
        before: the labels of the images before the change.
        ids: the images the change was writing.
    """
    found = load_annotations(store.dir(project_id))
    now_labels = found.images if found else {}
    changed = {
        i: (before[i], edit.revision(now_labels.get(i, [])))
        for i in ids
        if edit.revision(now_labels.get(i, [])) != edit.revision(before[i])
    }
    if changed:
        edit.save_many_image_labels(store, project_id, changed)


def undo_bulk(store: ProjectStore, project_id: int, token: str) -> dict[str, Any]:
    """Put back the labels the last bulk change replaced, when no image was edited since.

    Args:
        store: the project store.
        project_id: id of the project.
        token: the ``undo`` token of the bulk change.

    Returns:
        ``{restored, revisions}``: images restored and their new revisions. The token is spent.

    Raises:
        CodedError: ``undo_not_found`` (no such token: it was spent or a newer bulk change replaced it) or
            ``bulk_conflicts`` (an image was edited since: nothing was written; the entries are
            ``labels_changed`` with the current ``revision``).
    """
    project_dir = store.dir(project_id)
    with annotations_lock(project_dir):
        record = read_json(project_dir / UNDO_FILE)
        if not isinstance(record, dict) or not secrets.compare_digest(str(record.get("token", "")), token):
            raise NotFoundError("undo_not_found", "There is no bulk change to undo with this token.")
        found = load_annotations(project_dir)
        items: dict[str, Any] = record["images"]
        conflicts = []
        for image_id, entry in items.items():
            current = edit.revision(found.images.get(image_id, []) if found else [])
            if current != entry["after"]:
                conflicts.append(_conflict(image_id, LABELS_CHANGED, revision=current))
        if conflicts:
            raise _refuse(conflicts)
        old = {
            i: ([Label.from_dict(d) for d in entry["before"]], entry["after"]) for i, entry in items.items()
        }
        _, refused = edit.save_many_image_labels(store, project_id, old, via="undo")
        if refused:  # the check above holds the same lock: only a class removed by hand meanwhile gets here
            raise _refuse([_conflict(r["id"], r["problem"]) for r in refused])
        found = load_annotations(project_dir)
        revisions = {i: edit.revision(found.images.get(i, []) if found else []) for i in items}
        (project_dir / UNDO_FILE).unlink(missing_ok=True)
    return {"restored": len(items), "revisions": revisions}
