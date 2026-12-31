"""Put images back as a dataset version froze them, and take that back in one step (#4134).

A version keeps a copy of the labels of its images. An image whose labels changed since gets the labels of
the version again (the suggestions of a model waiting for review stay); an image of the version excluded since
is restored; an image that was excluded when the version was made and restored since is excluded again. An
image new to the project since the version has nothing to go back to and is left as it is.

Only the images asked are touched, and only those that still differ from the version. Every image whose labels
change is checked first against the revision the person read: when one was edited meanwhile, nothing is
written. Before the labels are written one safety copy of ``annotations.json`` is made (reason ``version``),
and what each image had is kept in ``version_revert_undo.json`` with a token, so :func:`undo_revert` puts it
back; an image changed since the revert is left as it is and counted as kept, as the undo of the Continuous
Learning app does.
"""

from __future__ import annotations

import secrets
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from activelabel.annotations import edit
from activelabel.core.constants import ACTIVE, EXCLUDED
from activelabel.core.errors import ConflictError, NotFoundError
from activelabel.core.storage import now, read_json, write_json
from activelabel.datasets.store import DatasetStore
from activelabel.images.manifest import Manifest
from activelabel.labels.model import (
    Label,
    annotations_lock,
    is_preannotation,
    load_annotations,
    revision,
)
from activelabel.workspace.backups import make_backup
from activelabel.workspace.projects import ProjectStore

UNDO_FILE = "version_revert_undo.json"
#: The kinds of change (see :data:`activelabel.datasets.stale.FRESH`) undone by writing the version's labels.
LABEL_KINDS = frozenset({"changed_images", "added", "removed"})
#: Why an image restored since the version is excluded again.
EXCLUDED_AGAIN = "manual"
LABELS_CHANGED = "labels_changed"


@dataclass
class RevertResult:
    """What :func:`revert_images` did.

    Attributes:
        labels: images that got the labels of the version again.
        restored: images of the version that were excluded and are active again.
        excluded: images restored since the version that are excluded again.
        unchanged: images asked that were left as they are (new to the project, or no longer different).
        backup: file name of the safety copy ("" when no label was written).
        undo: token for :func:`undo_revert` ("" when nothing changed).
    """

    labels: int
    restored: int
    excluded: int
    unchanged: int
    backup: str
    undo: str


def _target(frozen: list[dict[str, Any]], current: list[Label]) -> list[Label]:
    """The labels an image gets back: those of the version, plus the suggestions still waiting for review.

    Args:
        frozen: the labels the version kept for the image, as dicts.
        current: the labels of the image now.

    Returns:
        The labels to write.
    """
    return [Label.from_dict(d) for d in frozen] + [lb for lb in current if is_preannotation(lb)]


def _plan_labels(
    asked: dict[str, str],
    frozen: dict[str, list[dict[str, Any]]],
    current: dict[str, list[Label]],
    revisions: dict[str, str],
) -> dict[str, list[Label]]:
    """The new labels of each image whose labels go back, after checking that none was edited meanwhile.

    Args:
        asked: the images asked that still differ, with their kind of change.
        frozen: image id -> the labels the version kept.
        current: image id -> the labels now.
        revisions: the revision of each image as the person read it (an image without one is not checked).

    Returns:
        Image id -> labels to write (an image whose labels are already the version's is left out).

    Raises:
        ConflictError: ``revert_conflicts`` listing the images edited since they were read (nothing written).
    """
    plan: dict[str, list[Label]] = {}
    conflicts: list[dict[str, Any]] = []
    for image_id, kind in asked.items():
        if kind not in LABEL_KINDS and kind != "excluded":
            continue
        now_labels = current.get(image_id, [])
        now_rev = revision(now_labels)
        if image_id in revisions and revisions[image_id] != now_rev:
            conflicts.append({"id": image_id, "problem": LABELS_CHANGED, "revision": now_rev})
            continue
        target = _target(frozen.get(image_id, []), now_labels)
        if revision(target) != now_rev:
            plan[image_id] = target
    if conflicts:
        raise _refuse(conflicts)
    return plan


def _refuse(conflicts: list[dict[str, Any]]) -> ConflictError:
    """The error of a revert that cannot be applied as a whole.

    Args:
        conflicts: one ``{id, problem}`` entry per image.

    Returns:
        ``revert_conflicts`` with ``count`` and the first :data:`edit.MAX_LISTED` entries as ``images``.
    """
    return ConflictError(
        "revert_conflicts",
        f"{len(conflicts)} images changed since they were listed; nothing was written.",
        count=len(conflicts),
        images=conflicts[: edit.MAX_LISTED],
    )


def _write_labels(
    store: ProjectStore, project_id: int, plan: dict[str, list[Label]], before: dict[str, list[Label]]
) -> None:
    """Write the planned labels with one write; when an image is refused, put every image back and stop.

    Args:
        store: the project store.
        project_id: id of the project.
        plan: image id -> labels to write.
        before: image id -> labels before the revert.

    Raises:
        ConflictError: ``revert_conflicts`` when an image was refused at the write (nothing stays written).
    """
    old = {i: before.get(i, []) for i in plan}
    try:
        saved, refused = edit.save_many_image_labels(
            store, project_id, {i: (labels, revision(old[i])) for i, labels in plan.items()}
        )
    except Exception:
        _put_back(store, project_id, old)
        raise
    if refused:
        _put_back(store, project_id, {i: old[i] for i in saved})
        raise _refuse(refused)


def _put_back(store: ProjectStore, project_id: int, old: dict[str, list[Label]]) -> None:
    """Give images the labels they had, with one write (those still as before are left alone).

    Args:
        store: the project store.
        project_id: id of the project.
        old: image id -> the labels it had.
    """
    found = load_annotations(store.dir(project_id))
    current = found.images if found else {}
    changed = {
        i: (labels, revision(current.get(i, [])))
        for i, labels in old.items()
        if revision(current.get(i, [])) != revision(labels)
    }
    if changed:
        edit.save_many_image_labels(store, project_id, changed)


def revert_images(
    store: ProjectStore, project_id: int, number: int, ids: list[str], revisions: dict[str, str]
) -> RevertResult:
    """Put the images asked back as a version froze them, all or none.

    Args:
        store: the project store.
        project_id: id of the project.
        number: the dataset version.
        ids: the images to put back (those that no longer differ, or are new, are left alone).
        revisions: the revision of each image as the person read it (see :func:`_plan_labels`).

    Returns:
        A :class:`RevertResult`.

    Raises:
        DatasetNotFound: unknown version.
        ConflictError: ``revert_conflicts`` (nothing written).
    """
    project_dir = store.dir(project_id)
    versions = DatasetStore(project_dir)
    manifest = Manifest(project_dir)
    with annotations_lock(project_dir):
        changes = versions.changes(number)
        asked = {i: changes[i] for i in dict.fromkeys(ids) if i in changes}
        found = load_annotations(project_dir)
        current = found.images if found else {}
        needs_labels = any(k in LABEL_KINDS or k == "excluded" for k in asked.values())
        frozen = (versions.read(number).get("labels") or {}) if needs_labels else {}
        plan = _plan_labels(asked, frozen, current, revisions)
        records = {r.id: r for r in manifest.all_readonly() if r.id in asked}
        restore = {
            i: records[i].excluded_reason for i, k in asked.items() if k == "excluded" and i in records
        }
        exclude = [i for i, k in asked.items() if k == "restored"]
        backup = make_backup(project_dir, "version") if plan else ""
        if plan:
            _write_labels(store, project_id, plan, current)
        manifest.set_status(list(restore), ACTIVE)
        manifest.set_status(exclude, EXCLUDED, EXCLUDED_AGAIN)
        token = _keep_undo(project_dir, (number, backup), plan, current, (restore, exclude))
    touched = set(plan) | set(restore) | set(exclude)
    return RevertResult(
        len(plan), len(restore), len(exclude), len(dict.fromkeys(ids)) - len(touched), backup, token
    )


def _keep_undo(
    project_dir: Path,
    made: tuple[int, str],
    plan: dict[str, list[Label]],
    before: dict[str, list[Label]],
    statuses: tuple[dict[str, str], list[str]],
) -> str:
    """Record what a revert changed, so :func:`undo_revert` can take it back.

    Args:
        project_dir: the project's folder.
        made: the version and the file name of the safety copy.
        plan: the labels written, by image id.
        before: image id -> labels before the revert.
        statuses: the images restored (with the reason they were excluded for) and the images excluded again.

    Returns:
        The token of the undo ("" when nothing changed, and no record is kept).
    """
    restore, exclude = statuses
    if not plan and not restore and not exclude:
        return ""
    found = load_annotations(project_dir)
    written = found.images if found else {}
    token = secrets.token_hex(8)
    write_json(
        project_dir / UNDO_FILE,
        {
            "token": token,
            "created": now(),
            "version": made[0],
            "backup": made[1],
            "images": {
                i: {
                    "before": [lb.as_dict() for lb in before.get(i, [])],
                    "after": revision(written.get(i, [])),
                }
                for i in plan
            },
            "restored": restore,
            "excluded": exclude,
        },
    )
    return token


def undo_revert(store: ProjectStore, project_id: int, token: str) -> dict[str, int]:
    """Take back the last revert: each image gets what it had, unless it changed since.

    Args:
        store: the project store.
        project_id: id of the project.
        token: the ``undo`` token of the revert.

    Returns:
        ``{undone, kept}``: images put back, and images left as they are because they changed since.
        The token is spent.

    Raises:
        NotFoundError: ``undo_not_found`` (no such token: it was spent or a newer revert replaced it).
    """
    project_dir = store.dir(project_id)
    manifest = Manifest(project_dir)
    with annotations_lock(project_dir):
        record = read_json(project_dir / UNDO_FILE)
        if not isinstance(record, dict) or not secrets.compare_digest(str(record.get("token", "")), token):
            raise NotFoundError("undo_not_found", "There is no revert to undo with this token.")
        found = load_annotations(project_dir)
        current = found.images if found else {}
        items: dict[str, Any] = record.get("images") or {}
        back = {
            i: ([Label.from_dict(d) for d in entry["before"]], entry["after"])
            for i, entry in items.items()
            if revision(current.get(i, [])) == entry["after"]
        }
        saved: list[str] = []
        if back:
            saved, _ = edit.save_many_image_labels(store, project_id, back)
        status = {r.id: r.status for r in manifest.all_readonly()}
        restored: dict[str, str] = record.get("restored") or {}
        again = [i for i in restored if status.get(i) == ACTIVE]
        for reason in sorted(set(restored.values())):
            manifest.set_status([i for i in again if restored[i] == reason], EXCLUDED, reason)
        excluded = [i for i in record.get("excluded") or [] if status.get(i) == EXCLUDED]
        manifest.set_status(excluded, ACTIVE)
        (project_dir / UNDO_FILE).unlink(missing_ok=True)
    asked = len(items) + len(restored) + len(record.get("excluded") or [])
    undone = len(saved) + len(again) + len(excluded)
    return {"undone": undone, "kept": asked - undone}
