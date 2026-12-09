"""Comparing both sides: the plan of what to pull, push, add, remove or resolve (kept as a file)."""

from __future__ import annotations

import uuid
from pathlib import Path
from typing import Any

from activelabel.annotate import diff as diffing
from activelabel.annotate.base import ToolSettings
from activelabel.core.storage import now, read_json, write_json
from activelabel.images.manifest import ACTIVE, ImageRecord, Manifest
from activelabel.importing.common import RemoteNotFound
from activelabel.jobs.jobs import Progress
from activelabel.labels.model import Label, load_annotations
from activelabel.labels.tasks import CVAT_NO_VALUES_MESSAGE, Task
from activelabel.sync import links
from activelabel.sync.constants import (
    _PLAN_ID,
    ACTIONS,
    ADD,
    BOTH,
    CHOICES,
    CONFLICT,
    DIRECTIONS,
    GONE,
    KEEP_PLANS,
    MAX_EXAMPLES,
    PULL,
    PULL_ONLY,
    PUSH,
    PUSH_ONLY,
    REMOVE_LOCAL,
    REMOVE_REMOTE,
    RESOLVE,
    RESTORE_LOCAL,
    RESTORE_REMOTE,
    SAME,
    SCOPES,
    SyncError,
)
from activelabel.sync.remote import RemoteInfo, RemoteItem, RemoteProject
from activelabel.sync.remote_import import _clean, _key_task, _new_task_items
from activelabel.sync.renames import _before_renames, _plan_project_rename, _plan_renames, renamed_classes
from activelabel.workspace.projects import Project, ProjectStore
from activelabel.workspace.tasks_store import STALE_UPLOAD_SECONDS, ImageTask, TaskStore
from activelabel.workspace.tasks_store import jobs as task_jobs


# -- helpers --------------------------------------------------------------------
class FrameCounter:
    """Counts the frames downloaded for new tasks and reports them as the job's progress."""

    def __init__(self, progress: Progress, total: int) -> None:
        """Start at zero of ``total`` frames.

        Args:
            progress: The job's progress handle (also checked for cancellation at every frame).
            total: How many frames will be downloaded.
        """
        self.progress = progress
        self.total = total
        self.done = 0
        progress.update(0, total, "Downloading images")

    def __call__(self) -> None:
        """One more frame was downloaded: report ``done / total`` and stop here when cancelled."""
        self.done += 1
        self.progress.update(self.done, self.total, "Downloading images")
        self.progress.check()


def remote_name(project: Project) -> str:
    """Name the annotation tools give the remote project of a project.

    Args:
        project: The project.

    Returns:
        ``ActiveLabel <id> - <name>``.
    """
    return f"ActiveLabel {project.id} - {project.name}"


def plans_dir(project_dir: Path) -> Path:
    """Folder with the saved plans.

    Args:
        project_dir: Folder of the project.

    Returns:
        ``<project_dir>/sync``.
    """
    return project_dir / "sync"


def plan_file(project_dir: Path, plan_id: str) -> Path | None:
    """File of a saved plan (None when the id is malformed).

    Args:
        project_dir: Folder of the project.
        plan_id: Id of the plan (6 to 32 hex characters).

    Returns:
        The plan file, or None when the id is malformed.
    """
    return plans_dir(project_dir) / f"{plan_id}.json" if _PLAN_ID.match(plan_id) else None


def load_plan(project_dir: Path, plan_id: str) -> dict[str, Any] | None:
    """A saved plan, or None.

    Args:
        project_dir: Folder of the project.
        plan_id: Id of the plan.

    Returns:
        The plan, or None when it is missing, malformed or the id is invalid.
    """
    path = plan_file(project_dir, plan_id)
    data = read_json(path) if path is not None else None
    return data if isinstance(data, dict) else None


def discard_plan(project_dir: Path, plan_id: str) -> bool:
    """Delete a saved plan, so that it can no longer be applied (from any tab).

    Args:
        project_dir: Folder of the project.
        plan_id: Id of the plan.

    Returns:
        True when the plan existed and was deleted; False when it was missing or the id is invalid.
    """
    path = plan_file(project_dir, plan_id)
    if path is None or not path.is_file():
        return False
    path.unlink(missing_ok=True)
    return True


def _prune(project_dir: Path) -> None:
    """Delete the oldest saved plans, keeping the last ``KEEP_PLANS``.

    Args:
        project_dir: Folder of the project.
    """
    files = sorted(plans_dir(project_dir).glob("*.json"), key=lambda p: p.stat().st_mtime, reverse=True)
    for old in files[KEEP_PLANS:]:
        old.unlink(missing_ok=True)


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


def _theirs(
    project: Project, labels: list[Label], mine: list[Label], base: list[Label] | None
) -> list[Label]:
    """The labels read from the tool, cleaned, as this project compares them.

    Pose objects whose points did not change take the box this side has for them (the tool may have no
    box for a pose, see :func:`links.carry_pose_boxes`): the project's box first, then the last sync's.
    Parts of an object the tool has as separate objects (sent before objects of several parts were
    grouped) are joined like the project's object (:func:`links.rejoin_parts`).

    Args:
        project: The project whose classes and task apply.
        labels: The labels of the item in the tool.
        mine: The labels of the image in the project.
        base: The labels at the last synchronisation, or None when unknown.

    Returns:
        The cleaned labels, with the boxes of unchanged poses carried over.
    """
    cleaned = links.rejoin_parts(mine, _clean(project, labels))
    return links.carry_pose_boxes([*mine, *(base or [])], cleaned)


def not_converted(items: list[RemoteItem]) -> dict[str, int]:
    """What the tool has but the comparison cannot see, summed over the items read (by kind, sorted).

    Args:
        items: The remote items read for the plan.

    Returns:
        ``{kind: count}`` (for example ``{"ellipse": 2, "tracks": 1}``); empty when everything was read.
    """
    out: dict[str, int] = {}
    for it in items:
        for kind, n in it.not_converted.items():
            out[kind] = out.get(kind, 0) + int(n)
    return dict(sorted(out.items()))


def _local_labels(project_dir: Path) -> dict[str, list[Label]]:
    """Labels of the project by image id.

    Args:
        project_dir: Folder of the project.

    Returns:
        ``{image_id: labels}``; empty when there are no annotations.
    """
    annotations = load_annotations(project_dir)
    return annotations.images if annotations else {}


def _info_dict(info: RemoteInfo | None, name: str) -> dict[str, Any]:
    """JSON-ready form of a remote project (an empty one when it does not exist yet).

    Args:
        info: The remote project, or None when it will be created.
        name: Name shown when there is no remote project.

    Returns:
        ``{id, name, url, images}``.
    """
    if info is None:
        return {"id": "", "name": name, "url": "", "images": 0}
    return {"id": info.id, "name": info.name, "url": info.url, "images": info.images}


def _info_obj(data: dict[str, Any]) -> RemoteInfo:
    """Remote project from its JSON-ready form (see :func:`_info_dict`).

    Args:
        data: ``{id, name, url, images?}`` as stored in a plan.

    Returns:
        The remote project.
    """
    return RemoteInfo(str(data["id"]), str(data["name"]), str(data["url"]), int(data.get("images", 0)))


def _decide(entry: dict[str, Any] | None, local: list[Label], remote: list[Label]) -> str:
    """Pull / push / same / conflict from the labels at the last sync, here and there (geometry tolerant).

    An image edited inside ActiveLabel since (:func:`activelabel.sync.links.mark_edited`) counts as changed
    here even when the edit is within the tolerance.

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


def _push_summary(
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


# -- plan -----------------------------------------------------------------------
def _find_remote(
    remote: RemoteProject,
    settings: ToolSettings,
    project: Project,
    link: dict[str, Any] | None,
    remote_id: str | None,
    create: bool,
) -> RemoteInfo | None:
    """The remote project to synchronise with: the linked one, the given one, or the one found by name.

    Args:
        remote: The tool's remote adapter.
        settings: Login of the tool.
        project: The project.
        link: The existing link, or None.
        remote_id: Id of the remote project to use when there is no link.
        create: Whether a missing remote project is acceptable (it will be created).

    Returns:
        The remote project, or None when it does not exist and ``create`` is set.

    Raises:
        SyncError: there is no remote project and ``create`` is not set.
        RemoteNotFound: the linked remote project was deleted in the tool (code ``remote_gone``).
    """
    if link:
        try:
            return remote.get(settings, str(link["remote_id"]))
        except RemoteNotFound:
            raise RemoteNotFound(
                "The remote project linked to this project no longer exists.", "remote_gone"
            ) from None
    if remote_id:
        return remote.get(settings, str(remote_id))
    info = remote.find(settings, remote_name(project))
    if info is None and not create:
        raise SyncError(
            "There is no remote project to synchronise with. Send the images first.", "sync_no_remote"
        )
    return info


def _scope(
    tasks: list[ImageTask], scope: str, task_id: int | None, job: int | None
) -> tuple[list[ImageTask], list[str]]:
    """Tasks touched by the scope and the image ids it covers (task order).

    Args:
        tasks: Every task of the project.
        scope: ``project``, ``task`` or ``job``.
        task_id: The task, for the ``task`` and ``job`` scopes.
        job: Number of the job, for the ``job`` scope.

    Returns:
        The tasks in scope and the ids of their images.

    Raises:
        SyncError: the scope is unknown, or the task or job does not exist.
    """
    if scope not in SCOPES:
        raise SyncError("The scope must be project, task or job.", "scope_unknown", scope=str(scope))
    if scope == "project":
        return tasks, [i for t in tasks for i in t.images]
    found = next((t for t in tasks if t.id == task_id), None)
    if found is None:
        raise SyncError("This task does not exist (it may have been deleted).", "task_not_found")
    if scope == "task":
        return [found], list(found.images)
    chosen = next((j for j in task_jobs(found) if j.n == job), None)
    if chosen is None:
        raise SyncError("This job does not exist in the task.", "job_not_found")
    return [found], list(chosen.image_ids)


def _task_mapping(tasks: list[ImageTask], tmap: dict[str, Any], link_items: dict[str, Any]) -> dict[str, str]:
    """Local task id -> remote task id, from the link (or inferred from the keys of an older link).

    Args:
        tasks: The local tasks.
        tmap: The ``tasks`` of the link (``{local task id: {remote_task, ...}}``).
        link_items: The ``items`` of the link (image id -> entry with the remote key).

    Returns:
        ``{local task id: remote task id}`` for the tasks whose remote task is known.
    """
    out: dict[str, str] = {}
    for t in tasks:
        known = (tmap.get(str(t.id)) or {}).get("remote_task")
        if known:
            out[str(t.id)] = str(known)
        else:
            found = {
                _key_task(link_items[i]["key"]) for i in t.images if (link_items.get(i) or {}).get("key")
            }
            if len(found) == 1:
                out[str(t.id)] = found.pop()
    return out


def make_plan(
    store: ProjectStore,
    project_id: int,
    tool: str,
    settings: ToolSettings,
    remote: RemoteProject,
    progress: Progress,
    create: bool = False,
    remote_id: str | None = None,
    scope: str = "project",
    task_id: int | None = None,
    job: int | None = None,
    remote_tasks: list[str] | None = None,
    direction: str = BOTH,
) -> dict[str, Any]:
    """Compare the project (or one task / one job) with its remote project and save the plan.

    Images and annotations are compared, in both directions: tasks and images added, removed or
    restored, labels added / modified / removed (docs/TASKS.md, docs/SYNC.md).

    Args:
        store: projects.
        project_id: the project.
        tool: ``cvat``.
        settings: login of the tool.
        remote: the tool's remote adapter.
        progress: job progress.
        create: when there is no link and no remote project with the project's name, plan to create
            it (it is created on apply, never while planning).
        remote_id: remote project to link when there is no link yet.
        scope: ``project``, ``task`` or ``job``.
        task_id: the task (scopes task and job).
        job: the job number in the task (scope job).
        remote_tasks: project scope only: limit ``tasks_new`` (tasks added in the tool) to these remote
            task ids, and read only those. Used by the import of one CVAT task of a project.
        direction: ``both`` (each change goes the way it was made; conflicts are asked), ``pull``
            (the tool wins: this project becomes like it; what exists only here is left alone and
            listed) or ``push`` (this project wins: the tool becomes like it; what exists only there
            is left alone and listed).

    Returns:
        The plan summary (docs/SYNC.md).

    Raises:
        SyncError: nothing to synchronise with, unknown task/job.
        ToolError: the tool's own problems (readable message).
    """
    if direction not in DIRECTIONS:
        raise SyncError("The direction must be both, pull or push.", "direction_invalid")
    project = store.get(project_id)
    if project.task is Task.REGRESSION:  # CVAT draws shapes and tags: it keeps no number per image (#619)
        raise SyncError(CVAT_NO_VALUES_MESSAGE, "cvat_not_for_regression")
    project_dir = store.dir(project_id)
    manifest = Manifest(project_dir)
    task_store = TaskStore(project_dir)
    task_store.close_stale(STALE_UPLOAD_SECONDS)  # a cut-off upload is no longer "open" (as the list shows)
    local_tasks = task_store.load()
    scoped_tasks, scope_ids = _scope(local_tasks, scope, task_id, job)
    link = links.get_link(project_dir, tool)
    link_items: dict[str, dict[str, Any]] = (link or {}).get("items", {})
    tmap: dict[str, Any] = (link or {}).get("tasks", {})
    progress.update(message=f"Reading {tool}")
    info = _find_remote(remote, settings, project, link, remote_id, create)
    rtasks = remote.tasks(settings, info.id) if info else []
    renames = (
        renamed_classes(project, link.get("classes"), remote.classes(settings, info.id))
        if link and info
        else []
    )
    rtask_ids = {rt.id for rt in rtasks}
    mapping = _task_mapping(local_tasks, tmap, link_items)

    # which remote tasks are read: all of them for the project, else the ones of the scope
    read: set[str] | None = None  # None: everything
    if scope != "project":
        read = {mapping[str(t.id)] for t in scoped_tasks if str(t.id) in mapping}
        read |= {_key_task(link_items[i]["key"]) for i in scope_ids if (link_items.get(i) or {}).get("key")}
        read &= rtask_ids
    elif remote_tasks is not None:
        read = {str(t) for t in remote_tasks} & rtask_ids
    if info is None or (read is not None and not read):
        items: list[RemoteItem] = []
    else:
        items = remote.items(settings, info.id, project.task, sorted(read) if read is not None else None)
    # tasks deleted here that the person chose to keep in the tool: left alone, not offered again (#684)
    kept_remote = {str(m.get("remote_task")) for m in tmap.values() if m.get("kept_remote")}
    items = [it for it in items if _key_task(it.key) not in kept_remote]
    progress.update(message="Comparing")

    records = manifest.load()
    local = _local_labels(project_dir)
    by_key = {it.key: it for it in items}
    known_tasks = rtask_ids if read is None else read
    gone_tasks: set[str] = set()  # remote tasks the link knows and the tool no longer has
    if info is not None:
        # remote tasks the link knows but the tool no longer has: deleted there, so their images
        # count as removed (for the tasks of the scope)
        scoped = {str(t.id) for t in scoped_tasks}
        linked_tasks = {
            str((m or {}).get("remote_task"))
            for tid, m in tmap.items()
            if scope == "project" or tid in scoped
        }
        linked_tasks |= {
            _key_task(link_items[i]["key"]) for i in scope_ids if (link_items.get(i) or {}).get("key")
        }
        if scope == "project":
            linked_tasks |= {_key_task(e["key"]) for e in link_items.values() if e.get("key")}
        gone_tasks = linked_tasks - rtask_ids - {"None", ""}
        known_tasks = set(known_tasks) | gone_tasks

    # candidates: images of the scope, plus (project/task scope) linked images deleted locally
    in_tasks = {i for t in local_tasks for i in t.images}
    candidates = list(scope_ids)
    if scope != "job":
        for image_id, link_entry in link_items.items():
            key = link_entry.get("key", "")
            if image_id not in in_tasks and key and _key_task(key) in known_tasks:
                candidates.append(image_id)
    linked = {i for i in candidates if (link_items.get(i) or {}).get("key")}
    used = {link_items[i]["key"] for i in linked}
    free_records = [records[i] for i in candidates if i not in linked and i in records]
    by_name = links.match_by_name(free_records, [it for it in items if it.key not in used])

    decisions: dict[str, dict[str, Any]] = {}
    remote_labels: dict[str, list[dict[str, Any]]] = {}
    pull_new: dict[str, list[Label]] = {}
    push_changes: dict[str, tuple[list[Label], list[Label]]] = {}
    conflicts: list[dict[str, Any]] = []
    names = {i: r.name for i, r in records.items()}
    unsynced: list[str] = []
    for image_id in candidates:
        progress.check()
        rec = records.get(image_id)
        entry = link_items.get(image_id)
        key = (entry or {}).get("key", "")
        if key and _key_task(key) not in known_tasks:
            continue
        item = by_key.get(key) if key else by_name.get(image_id)
        if not key and item is None:
            unsynced.append(image_id)
            continue
        key = key or item.key  # type: ignore[union-attr]
        here = rec is not None and rec.status == ACTIVE
        there = item is not None
        base_removed = bool((entry or {}).get("removed"))
        mine = local.get(image_id, []) if rec is not None else []
        base = links.base_labels(entry) if entry else None
        theirs = _theirs(project, item.labels, mine, base) if item is not None else []
        kind = ""
        if here and there:
            action = _decide(None if base_removed else entry, mine, theirs)
            kind = "labels" if action == CONFLICT else ""
            if action == SAME and item is not None and len(theirs) < len(_clean(project, item.labels)):
                action = PUSH  # parts the tool has loose are sent again to be grouped there (#649)
        elif not here and not there:
            action = SAME if base_removed else GONE
        elif here:  # missing in the tool
            if base_removed:
                action = RESTORE_REMOTE
            elif base is not None and not links.same_labels(mine, base):
                action, kind = CONFLICT, "removed_remote"
            else:
                action = REMOVE_LOCAL
        else:  # removed here, present in the tool
            if base_removed and rec is None:
                action = SAME  # deleted for good here
            elif base_removed:
                action = RESTORE_LOCAL
            elif base is not None and not links.same_labels(theirs, base):
                action, kind = CONFLICT, "removed_local"
            else:
                action = REMOVE_REMOTE
        if direction != BOTH:  # one side wins: no conflicts, every difference goes one way
            action, kind = _directed(action, kind, direction, rec is not None, there), ""
            if action == RESTORE_REMOTE and _key_task(key) not in rtask_ids:
                action = SAME  # its task no longer exists in the tool: nothing to restore there
        decisions[image_id] = {
            "key": key,
            "action": action,
            "kind": kind,
            "here": here,
            "there": there,
            "local_hash": links.label_hash(mine),
            "remote_hash": links.label_hash(theirs),
        }
        if action in (PULL, CONFLICT, RESTORE_LOCAL) and item is not None:
            remote_labels[key] = [lb.as_dict() for lb in theirs]
        if action in (PULL, RESTORE_LOCAL):
            pull_new[image_id] = theirs
        elif action in (PUSH, RESTORE_REMOTE):
            push_changes[image_id] = (theirs, mine)
        elif action == CONFLICT:
            conflicts.append(
                {
                    "image_id": image_id,
                    "name": names.get(image_id, image_id),
                    "kind": kind,
                    "local": {**_side(mine), "removed": not here},
                    "remote": {**_side(theirs), "removed": not there},
                }
            )

    # tasks to create in the tool (never sent), images to add to a task already there (older links)
    unsynced_set = set(unsynced)
    tasks_create: list[dict[str, Any]] = []
    skipped_tasks: list[dict[str, Any]] = []  # never sent: empty, or still receiving images
    only_here_tasks: list[dict[str, Any]] = []  # pull: never sent, left alone
    added: list[str] = []
    sent_new: list[str] = []  # images sent for the first time (new tasks and added images)
    for t in scoped_tasks:
        sent = str(t.id) in mapping or any((link_items.get(i) or {}).get("key") for i in t.images)
        sent = sent or any(i in decisions for i in t.images)
        if not sent and direction == PULL_ONLY:
            only_here_tasks.append({"task": t.id, "name": t.name, "images": len(t.images)})
            unsynced_set.difference_update(t.images)
        elif not sent and (why := _skip_reason(t, records)):
            skipped_tasks.append({"task": t.id, "name": t.name, "reason": why, "images": len(t.images)})
            unsynced_set.difference_update(t.images)  # not sent one by one either
        elif not sent:
            tasks_create.append(
                {"task": t.id, "name": t.name, "job_size": t.job_size, "images": len(t.images)}
            )
            for image_id in t.images:
                unsynced_set.discard(image_id)
                if image_id in records and records[image_id].status == ACTIVE:
                    push_changes[image_id] = ([], local.get(image_id, []))
                    sent_new.append(image_id)
    only_here = 0
    for image_id in unsynced:
        if image_id in unsynced_set and image_id in records and records[image_id].status == ACTIVE:
            if direction == PULL_ONLY:  # the tool wins: images only here are left alone
                only_here += 1
                continue
            added.append(image_id)
            sent_new.append(image_id)
            mine = local.get(image_id, [])
            push_changes[image_id] = ([], mine)
            decisions[image_id] = {"key": "", "action": ADD, "kind": "", "local_hash": links.label_hash(mine)}

    # tasks deleted in the tool, with the images that go with them (the review names them)
    tasks_removed_remote = [
        {
            "task": t.id,
            "name": t.name,
            "images": sum(1 for i in t.images if (decisions.get(i) or {}).get("action") == REMOVE_LOCAL),
        }
        for t in scoped_tasks
        if mapping.get(str(t.id)) in gone_tasks
    ]
    tasks_removed_remote = [x for x in tasks_removed_remote if x["images"]]

    # tasks deleted here (still in the tool) and tasks added in the tool (project scope)
    local_ids = {str(t.id) for t in local_tasks}
    tasks_delete = [
        {"task": int(tid), "remote_task": str(m.get("remote_task")), "name": str(m.get("name", ""))}
        for tid, m in tmap.items()
        if direction != PULL_ONLY  # the tool wins: its task stays
        and not m.get("kept_remote")
        and tid not in local_ids
        and str(m.get("remote_task")) in rtask_ids
        and (read is None or str(m.get("remote_task")) in read)
    ]
    mapped_remote = (
        set(mapping.values()) | {_key_task(d["key"]) for d in decisions.values() if d["key"]} | kept_remote
    )
    tasks_new: list[dict[str, Any]] = []
    if scope == "project" and direction != PUSH_ONLY:  # push: the tool's extra tasks stay
        tasks_new = [
            {"remote_task": rt.id, "name": rt.name, "job_size": rt.job_size, "images": rt.size}
            for rt in rtasks
            if rt.id not in mapped_remote and (read is None or rt.id in read)
        ]
    tasks_rename, tasks_names, tasks_rename_conflicts = _plan_renames(
        scoped_tasks, mapping, tmap, rtasks, read, direction
    )
    project_rename, project_conflict, project_name = (
        _plan_project_rename(project, link, info, direction) if scope == "project" else (None, None, "")
    )
    new_remote = {t["remote_task"] for t in tasks_new}
    leftovers = [it for it in items if it.key not in {d["key"] for d in decisions.values()}]
    unmatched = [it for it in leftovers if _key_task(it.key) not in new_remote]
    if scope == "job":  # the other jobs of the task are outside the scope, not "only in the tool"
        unmatched = []

    plan_id = uuid.uuid4().hex[:10]
    remote_only = {"count": len(unmatched), "examples": [it.file_name for it in unmatched[:MAX_EXAMPLES]]}
    count = {a: sum(1 for d in decisions.values() if d["action"] == a) for a in ACTIONS}
    plan: dict[str, Any] = {
        "plan_id": plan_id,
        "tool": tool,
        "created": now(),
        "create": info is None,
        "scope": {"scope": scope, "task": task_id, "job": job},
        "direction": direction,
        "remote": _info_dict(info, remote_name(project)),
        "decisions": decisions,
        "remote_labels": remote_labels,
        "remote_only": remote_only,
        "tasks_create": tasks_create,
        "skipped_tasks": skipped_tasks,
        "tasks_new": tasks_new,
        "tasks_delete": tasks_delete,
        "tasks_removed_remote": tasks_removed_remote,
        "tasks_rename": tasks_rename,
        "tasks_names": tasks_names,
        "tasks_rename_conflicts": tasks_rename_conflicts,
        "project_rename": project_rename,
        "project_rename_conflict": project_conflict,
        "project_name": project_name,
        "link": _link_token(link),
        "new_items": {rt: _new_task_items(remote, settings, project, rt, items) for rt in new_remote},
        "renamed_classes": renames,
    }
    write_json(plans_dir(project_dir) / f"{plan_id}.json", plan)
    _prune(project_dir)
    return {
        "plan_id": plan_id,
        "tool": tool,
        "remote": plan["remote"],
        "create": plan["create"],
        "scope": plan["scope"],
        "direction": direction,
        "only_here": {"images": only_here, "tasks": only_here_tasks},
        "pull": count[PULL],
        "push": count[PUSH],
        "add": len(added),
        "images_new": len(sent_new),
        "labels_new": sum(len(local.get(i, [])) for i in sent_new),
        "remove_remote": sum(  # images of tasks deleted here are counted in tasks_delete
            1
            for d in decisions.values()
            if d["action"] == REMOVE_REMOTE
            and _key_task(d["key"]) not in {str(t["remote_task"]) for t in tasks_delete}
        ),
        "remove_local": count[REMOVE_LOCAL],
        "restore_remote": count[RESTORE_REMOTE],
        "restore_local": count[RESTORE_LOCAL],
        "tasks_create": tasks_create,
        "skipped_tasks": skipped_tasks,
        "tasks_new": tasks_new,
        "tasks_delete": tasks_delete,
        "tasks_removed_remote": tasks_removed_remote,
        "tasks_rename": tasks_rename,
        "tasks_rename_conflicts": tasks_rename_conflicts,
        "project_rename": project_rename,
        "project_rename_conflict": project_conflict,
        "conflicts": conflicts,
        "remote_only": remote_only,
        "unchanged": count[SAME] + count[GONE],
        "diff_pull": diffing.diff(project_dir, list(pull_new), _before_renames(pull_new, renames), project),
        "diff_push": _push_summary(project, names, push_changes),
        "renamed_classes": renames,
        "not_converted": not_converted(items),
    }


def _skip_reason(task: ImageTask, records: dict[str, ImageRecord]) -> str:
    """Why a task is not created in the tool: ``open`` (still receiving images), ``no_images``, or ``""``.

    Args:
        task: The local task.
        records: Every image of the project by id.

    Returns:
        The reason, or an empty text when the task can be created.
    """
    if task.open:
        return "open"
    if not any(i in records for i in task.images):
        return "no_images"
    return ""


def _link_token(link: dict[str, Any] | None) -> list[Any] | None:
    """What identifies the state of a link (None: no link), kept in the plan to notice changes.

    Args:
        link: The link with the tool, or None.

    Returns:
        ``[revision, last_sync]`` of the link, or None when there is no link.
    """
    return None if not link else [int(link.get("revision", 0)), str(link.get("last_sync", ""))]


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


# -- apply ----------------------------------------------------------------------
def _choice(value: Any, what: str) -> str | None:
    """Validate a side chosen to resolve conflicts.

    Args:
        value: ``local``, ``remote``, or None / empty for no choice.
        what: Name of the value, used in the error message.

    Returns:
        ``local`` or ``remote``, or None when there is no choice.

    Raises:
        SyncError: the value is something else.
    """
    if value in (None, ""):
        return None
    if value not in CHOICES:
        raise SyncError(f"{what} must be 'local' or 'remote'.", "resolution_invalid")
    return str(value)
