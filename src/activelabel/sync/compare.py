"""The comparison of one image on both sides: the action it needs, and the summaries of what changes."""

from __future__ import annotations

from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any

from activelabel.annotations import links
from activelabel.core.constants import ACTIVE
from activelabel.exporting.masks import cvat_mask_points
from activelabel.images.manifest import ImageRecord
from activelabel.jobs.jobs import Progress
from activelabel.labels.model import Label, load_annotations
from activelabel.sync import diff as diffing
from activelabel.sync.constants import (
    BOTH,
    CONFLICT,
    GONE,
    PULL,
    PULL_ONLY,
    PUSH,
    REMOVE_LOCAL,
    REMOVE_REMOTE,
    RESOLVE,
    RESTORE_LOCAL,
    RESTORE_REMOTE,
    SAME,
)
from activelabel.sync.remote import RemoteItem
from activelabel.sync.remote_import import clean_project_labels, key_task
from activelabel.workspace.projects import Project


def _side(labels: list[Label]) -> dict[str, Any]:
    """Count the labels of one side of a comparison.

    Args:
        labels: The labels of one side.

    Returns:
        ``{labels, per_class}``: the total and the count by class.
    """
    per_class: dict[str, int] = {}
    for lb in labels:
        per_class[lb.label] = per_class.get(lb.label, 0) + 1
    return {"labels": len(labels), "per_class": per_class}


def their_labels(
    project: Project, item: RemoteItem, mine: list[Label], base: list[Label] | None
) -> list[Label]:
    """The labels read from the tool, cleaned, as this project compares them.

    Pose objects whose points did not change take the box this side has for them (the tool may have no
    box for a pose, see :func:`links.carry_pose_boxes`): the project's box first, then the last sync's.
    Parts of an object the tool has as separate objects (sent before objects of several parts were
    grouped) are joined like the project's object (:func:`links.rejoin_parts`). A polygon with holes the
    tool keeps as a mask (CVAT, #1663) comes back traced along its pixels: when it has the pixels of a
    polygon this side has, it takes that polygon (:func:`_carry_traced`).

    Args:
        project: The project whose classes and task apply.
        item: The image in the tool, with its labels and size.
        mine: The labels of the image in the project.
        base: The labels at the last synchronisation, or None when unknown.

    Returns:
        The cleaned labels, with the boxes of unchanged poses and the polygons of unchanged masks carried
        over.
    """
    cleaned = links.rejoin_parts(mine, clean_project_labels(project, item.labels))
    cleaned = _carry_traced([*mine, *(base or [])], cleaned, item.width, item.height)
    return links.carry_pose_boxes([*mine, *(base or [])], cleaned)


def _carry_traced(reference: list[Label], labels: list[Label], width: int, height: int) -> list[Label]:
    """The labels, each polygon with holes replaced by a reference polygon that covers the same pixels.

    Args:
        reference: The labels this side has (the project's first, then the last sync's).
        labels: The labels read from the tool.
        width: Width of the image in pixels.
        height: Height of the image in pixels.

    Returns:
        The labels; one with holes whose mask (:func:`cvat_mask_points`) is the mask of a reference label
        of the same class with holes gets that label's polygons, holes and box.
    """
    if width <= 0 or height <= 0 or not any(lb.holes for lb in labels):
        return labels
    masks = [(ref, cvat_mask_points(ref, width, height)) for ref in reference if ref.polygons and ref.holes]
    out = []
    for label in labels:
        mask = cvat_mask_points(label, width, height) if label.polygons and label.holes else None
        ref = next((r for r, m in masks if mask is not None and r.label == label.label and m == mask), None)
        if ref is not None:
            label = replace(label, polygons=ref.copy().polygons, holes=ref.copy().holes, bbox=ref.bbox)
        out.append(label)
    return out


def local_labels(project_dir: Path) -> dict[str, list[Label]]:
    """Labels of the project by image id.

    Args:
        project_dir: Folder of the project.

    Returns:
        ``{image_id: labels}``; empty when there are no annotations.
    """
    annotations = load_annotations(project_dir)
    return annotations.images if annotations else {}


def _decide(entry: dict[str, Any] | None, local: list[Label], remote: list[Label]) -> str:
    """Pull / push / same / conflict from the labels at the last sync, here and there (geometry tolerant).

    An image edited inside ActiveLabel since (:func:`activelabel.annotations.links.mark_edited`) counts as
    changed here even when the edit is within the tolerance.

    Args:
        entry: Link entry of the image (its base labels or hash), or None when never synchronised.
        local: The labels of the image in the project.
        remote: The cleaned labels of the item in the tool.

    Returns:
        One of ``SAME``, ``PULL``, ``PUSH`` or ``CONFLICT``.
    """
    same = links.same_labels
    base = links.base_labels(entry) if entry else None
    if base is None and entry and entry.get("base"):
        # older links keep only the hash: compare exactly
        bh, lh, rh = entry["base"], links.label_hash(local), links.label_hash(remote)
        local_changed, remote_changed = lh != bh, rh != bh
    elif base is None:
        if same(local, remote):
            return SAME
        if not local:
            return PULL
        if not remote:
            return PUSH
        return CONFLICT
    else:
        local_changed, remote_changed = not same(local, base), not same(remote, base)
    local_changed = local_changed or links.edited_here(entry, local)  # an edit in ActiveLabel, however small
    if not local_changed and not remote_changed:
        return SAME
    if not local_changed:
        return PULL
    if not remote_changed:
        return PUSH
    return SAME if same(local, remote) else CONFLICT


def push_summary(
    project: Project, names: dict[str, str], changes: dict[str, tuple[list[Label], list[Label]]]
) -> dict[str, Any]:
    """Diff of what a push does: ``{image_id: (remote labels now, labels after the push)}``.

    Args:
        project: The project (its task decides how labels are compared).
        names: File name of every image, by image id.
        changes: ``(remote labels now, labels after the push)`` of every image the push touches.

    Returns:
        The number of images changed, the added / removed / edited labels (total and by class)
        and a few examples.
    """
    per_class: dict[str, dict[str, int]] = {}
    totals = {"added": 0, "removed": 0, "edited": 0}
    examples: list[dict[str, Any]] = []
    changed = 0
    for image_id, (old, new) in changes.items():
        found = diffing.compare_image(project.task, old, new)
        if not found:
            continue
        changed += 1
        for kind in totals:
            items: list[Label] = getattr(found, kind)
            totals[kind] += len(items)
            for lb in items:
                per_class.setdefault(lb.label, {"added": 0, "removed": 0, "edited": 0})[kind] += 1
        if len(examples) < diffing.MAX_EXAMPLES:
            examples.append(
                {
                    "image_id": image_id,
                    "name": names.get(image_id, image_id),
                    "added": len(found.added),
                    "removed": len(found.removed),
                    "edited": len(found.edited),
                }
            )
    return {
        "images_changed": changed,
        **totals,
        "per_class": per_class,
        "unknown_classes": [],
        "problems": [],
        "examples": examples,
    }


def _directed(action: str, kind: str, direction: str, here_exists: bool, there: bool) -> str:
    """What a per-image action becomes when one side wins (``pull``: the tool, ``push``: this project).

    Args:
        action: The action decided by the comparison.
        kind: Kind of conflict (``labels``, ``removed_local``, ``removed_remote``), used for a conflict.
        direction: ``pull`` (the tool wins) or ``push`` (this project wins).
        here_exists: Whether the image is still in the project.
        there: Whether the item exists in the tool (not used by the decision).

    Returns:
        The action to carry out.
    """
    if action == CONFLICT:
        side = "remote" if direction == PULL_ONLY else "local"
        action = RESOLVE[kind or "labels"][side]
    if direction == PULL_ONLY:
        action = {PUSH: PULL, REMOVE_REMOTE: RESTORE_LOCAL, RESTORE_REMOTE: REMOVE_LOCAL}.get(action, action)
        if action == RESTORE_LOCAL and not here_exists:
            action = SAME  # deleted here for good: cannot be brought back from the record
    else:
        action = {PULL: PUSH, REMOVE_LOCAL: RESTORE_REMOTE, RESTORE_LOCAL: REMOVE_REMOTE}.get(action, action)
    return action


@dataclass
class Sides:
    """The two sides of the images compared: the project's records and labels, and the items of the tool."""

    project: Project
    records: dict[str, ImageRecord]
    local: dict[str, list[Label]]
    link_items: dict[str, dict[str, Any]]
    by_key: dict[str, RemoteItem]
    by_name: dict[str, RemoteItem]


@dataclass
class Compared:
    """What the comparison found, image by image."""

    decisions: dict[str, dict[str, Any]] = field(default_factory=dict)
    remote_labels: dict[str, list[dict[str, Any]]] = field(default_factory=dict)
    pull_new: dict[str, list[Label]] = field(default_factory=dict)
    push_changes: dict[str, tuple[list[Label], list[Label]]] = field(default_factory=dict)
    conflicts: list[dict[str, Any]] = field(default_factory=list)
    unsynced: list[str] = field(default_factory=list)  # images never sent and not found in the tool


def _image_action(
    project: Project,
    item: RemoteItem | None,
    entry: dict[str, Any] | None,
    base: list[Label] | None,
    mine: list[Label],
    theirs: list[Label],
    here: bool,
    recorded: bool,
) -> tuple[str, str]:
    """The action an image needs when each change goes the way it was made, and the kind of a conflict.

    Args:
        project: The project.
        item: The image's item in the tool, or None when it is not there.
        entry: The link entry of the image, or None when never synchronised.
        base: The labels at the last synchronisation, or None when unknown.
        mine: The labels of the image here.
        theirs: The cleaned labels of the item in the tool.
        here: Whether the image is active in the project.
        recorded: Whether the project still has a record of the image.

    Returns:
        ``(action, kind)``; ``kind`` is ``labels``, ``removed_remote`` or ``removed_local`` for a conflict,
        else empty.
    """
    base_removed = bool((entry or {}).get("removed"))
    if here and item is not None:
        action = _decide(None if base_removed else entry, mine, theirs)
        if action == SAME and len(theirs) < len(clean_project_labels(project, item.labels)):
            action = PUSH  # parts the tool has loose are sent again to be grouped there (#649)
        return action, "labels" if action == CONFLICT else ""
    if not here and item is None:
        return (SAME if base_removed else GONE), ""
    if here:  # missing in the tool
        if base_removed:
            return RESTORE_REMOTE, ""
        if base is not None and not links.same_labels(mine, base):
            return CONFLICT, "removed_remote"
        return REMOVE_LOCAL, ""
    # removed here, present in the tool
    if base_removed:
        return (RESTORE_LOCAL if recorded else SAME), ""  # without a record it was deleted for good here
    if base is not None and not links.same_labels(theirs, base):
        return CONFLICT, "removed_local"
    return REMOVE_REMOTE, ""


def _compare_one(
    out: Compared,
    sides: Sides,
    image_id: str,
    key: str,
    item: RemoteItem | None,
    rtask_ids: set[str],
    direction: str,
) -> None:
    """Compare one image with its item in the tool and record the decision in ``out``.

    Args:
        out: What the comparison found so far (changed in place).
        sides: Both sides of the images.
        image_id: The image.
        key: The key of its item in the tool.
        item: The item, or None when the tool no longer has it.
        rtask_ids: The ids of the tasks the tool has.
        direction: ``both``, ``pull`` or ``push`` (see :func:`activelabel.sync.plan.make_plan`).
    """
    rec = sides.records.get(image_id)
    entry = sides.link_items.get(image_id)
    here = rec is not None and rec.status == ACTIVE
    there = item is not None
    mine = sides.local.get(image_id, []) if rec is not None else []
    base = links.base_labels(entry) if entry else None
    theirs = their_labels(sides.project, item, mine, base) if item is not None else []
    action, kind = _image_action(sides.project, item, entry, base, mine, theirs, here, rec is not None)
    if direction != BOTH:  # one side wins: no conflicts, every difference goes one way
        action, kind = _directed(action, kind, direction, rec is not None, there), ""
        if action == RESTORE_REMOTE and key_task(key) not in rtask_ids:
            action = SAME  # its task no longer exists in the tool: nothing to restore there
    out.decisions[image_id] = {
        "key": key,
        "action": action,
        "kind": kind,
        "here": here,
        "there": there,
        "local_hash": links.label_hash(mine),
        "remote_hash": links.label_hash(theirs),
    }
    if action in (PULL, CONFLICT, RESTORE_LOCAL) and item is not None:
        out.remote_labels[key] = [lb.as_dict() for lb in theirs]
    if action in (PULL, RESTORE_LOCAL):
        out.pull_new[image_id] = theirs
    elif action in (PUSH, RESTORE_REMOTE):
        out.push_changes[image_id] = (theirs, mine)
    elif action == CONFLICT:
        out.conflicts.append(
            {
                "image_id": image_id,
                "name": rec.name if rec is not None else image_id,
                "kind": kind,
                "local": {**_side(mine), "removed": not here},
                "remote": {**_side(theirs), "removed": not there},
            }
        )


def compare_images(
    sides: Sides,
    candidates: list[str],
    known_tasks: set[str],
    rtask_ids: set[str],
    direction: str,
    progress: Progress,
) -> Compared:
    """Compare every candidate image with its item in the tool (by its link key, else by its name).

    Args:
        sides: Both sides of the images.
        candidates: The images to compare.
        known_tasks: The remote tasks read or known to be gone; an image of another task is skipped.
        rtask_ids: The ids of the tasks the tool has.
        direction: ``both``, ``pull`` or ``push``.
        progress: Job progress, checked for cancellation at every image.

    Returns:
        The decisions, the labels to pull or push, the conflicts and the images never sent.
    """
    out = Compared()
    for image_id in candidates:
        progress.check()
        key = (sides.link_items.get(image_id) or {}).get("key", "")
        if key and key_task(key) not in known_tasks:
            continue
        item = sides.by_key.get(key) if key else sides.by_name.get(image_id)
        if not key:
            if item is None:
                out.unsynced.append(image_id)
                continue
            key = item.key
        _compare_one(out, sides, image_id, key, item, rtask_ids, direction)
    return out
