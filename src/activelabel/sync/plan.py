"""Comparing both sides: the plan of what to pull, push, add, remove or resolve (kept as a file)."""

from __future__ import annotations

import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from activelabel.annotations import links
from activelabel.core.constants import ACTIVE
from activelabel.core.storage import now, write_json
from activelabel.images.manifest import ImageRecord, Manifest
from activelabel.jobs.jobs import Progress
from activelabel.labels.tasks import CVAT_NO_VALUES_MESSAGE
from activelabel.sync import diff as diffing
from activelabel.sync import pending_tasks
from activelabel.sync.compare import Compared, Sides, compare_images, local_labels, push_summary
from activelabel.sync.constants import (
    ACTIONS,
    ADD,
    BOTH,
    CHOICES,
    CONFLICT,
    DIRECTIONS,
    GONE,
    MAX_EXAMPLES,
    PULL,
    PULL_ONLY,
    PUSH,
    PUSH_ONLY,
    REMOVE_LOCAL,
    REMOVE_REMOTE,
    RESTORE_LOCAL,
    RESTORE_REMOTE,
    SAME,
    SyncError,
)
from activelabel.sync.contract import ToolSettings
from activelabel.sync.plan_files import plans_dir, prune
from activelabel.sync.plan_read import (
    Request,
    Seen,
    read_remote,
    remote_name,
    scope_tasks,
    scoped_known_tasks,
)
from activelabel.sync.remote import RemoteInfo, RemoteItem, RemoteProject, match_by_name
from activelabel.sync.remote_import import key_task, new_task_items
from activelabel.sync.renames import before_renames, plan_project_rename, plan_renames
from activelabel.workspace.projects import Project, ProjectStore
from activelabel.workspace.tasks_store import STALE_UPLOAD_SECONDS, ImageTask, TaskStore

#: The lists of the saved plan the summary shows as they are.
SUMMARY_LISTS = (
    "tasks_create",
    "skipped_tasks",
    "tasks_new",
    "tasks_delete",
    "tasks_half_made",
    "tasks_removed_remote",
    "tasks_rename",
    "tasks_rename_conflicts",
    "project_rename",
    "project_rename_conflict",
    "classes_new",
)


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
        """One more frame was downloaded: report ``done / total`` and stop here when canceled."""
        self.done += 1
        self.progress.update(self.done, self.total, "Downloading images")
        self.progress.check()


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


def info_obj(data: dict[str, Any]) -> RemoteInfo:
    """Remote project from its JSON-ready form (see :func:`_info_dict`).

    Args:
        data: ``{id, name, url, images?}`` as stored in a plan.

    Returns:
        The remote project.
    """
    return RemoteInfo(str(data["id"]), str(data["name"]), str(data["url"]), int(data.get("images", 0)))


@dataclass
class _Additions:
    """Tasks and images sent for the first time, and what is left alone or skipped."""

    tasks_create: list[dict[str, Any]] = field(default_factory=list)
    skipped_tasks: list[dict[str, Any]] = field(default_factory=list)  # never sent: empty or still open
    only_here_tasks: list[dict[str, Any]] = field(default_factory=list)  # pull: never sent, left alone
    added: list[str] = field(default_factory=list)  # images added to a task already there
    sent_new: list[str] = field(default_factory=list)  # images sent for the first time
    only_here: int = 0  # pull: images only here, left alone


def _sides(
    project: Project,
    project_dir: Path,
    seen: Seen,
    local_tasks: list[ImageTask],
    scope: str,
    scope_ids: list[str],
    known_tasks: set[str],
) -> tuple[Sides, list[str]]:
    """Both sides of the images to compare, and the candidates.

    The candidates are the images of the scope plus, for the project and task scopes, the linked images
    deleted here. Images never sent are paired with the tool's items by file name.

    Args:
        project: The project.
        project_dir: Folder of the project.
        seen: What was read.
        local_tasks: Every local task.
        scope: ``project``, ``task`` or ``job``.
        scope_ids: The images of the scope.
        known_tasks: The remote tasks whose images are compared.

    Returns:
        ``(sides, candidates)``.
    """
    records = Manifest(project_dir).load()
    link_items = seen.link_items
    in_tasks = {i for t in local_tasks for i in t.images}
    candidates = list(scope_ids)
    if scope != "job":
        for image_id, entry in link_items.items():
            key = entry.get("key", "")
            if image_id not in in_tasks and key and key_task(key) in known_tasks:
                candidates.append(image_id)
    linked = {i for i in candidates if (link_items.get(i) or {}).get("key")}
    used = {link_items[i]["key"] for i in linked}
    free_records = [records[i] for i in candidates if i not in linked and i in records]
    by_name = match_by_name(free_records, [it for it in seen.items if it.key not in used])
    by_key = {it.key: it for it in seen.items}
    return Sides(project, records, local_labels(project_dir), link_items, by_key, by_name), candidates


def _additions(
    scoped_tasks: list[ImageTask], seen: Seen, sides: Sides, compared: Compared, direction: str
) -> _Additions:
    """Tasks to create in the tool (never sent) and images to add to a task already there (older links).

    The images sent for the first time join ``compared.push_changes`` and ``compared.decisions``.

    Args:
        scoped_tasks: The local tasks of the scope.
        seen: What was read.
        sides: Both sides of the images.
        compared: What the comparison found (changed in place).
        direction: ``both``, ``pull`` or ``push``.

    Returns:
        The tasks and images sent for the first time, and what is skipped or left alone.
    """
    out, records, unsynced = _Additions(), sides.records, set(compared.unsynced)
    for t in scoped_tasks:
        sent = str(t.id) in seen.mapping or any((sides.link_items.get(i) or {}).get("key") for i in t.images)
        if sent or any(i in compared.decisions for i in t.images):
            continue
        if direction == PULL_ONLY:
            out.only_here_tasks.append({"task": t.id, "name": t.name, "images": len(t.images)})
        elif why := _skip_reason(t, records):
            out.skipped_tasks.append({"task": t.id, "name": t.name, "reason": why, "images": len(t.images)})
        else:
            out.tasks_create.append(
                {"task": t.id, "name": t.name, "job_size": t.job_size, "images": len(t.images)}
            )
            for image_id in t.images:
                if image_id in records and records[image_id].status == ACTIVE:
                    compared.push_changes[image_id] = ([], sides.local.get(image_id, []))
                    out.sent_new.append(image_id)
        unsynced.difference_update(t.images)  # not sent one by one either
    for image_id in compared.unsynced:
        if image_id not in unsynced or image_id not in records or records[image_id].status != ACTIVE:
            continue
        if direction == PULL_ONLY:  # the tool wins: images only here are left alone
            out.only_here += 1
            continue
        out.added.append(image_id)
        out.sent_new.append(image_id)
        mine = sides.local.get(image_id, [])
        compared.push_changes[image_id] = ([], mine)
        compared.decisions[image_id] = {
            "key": "",
            "action": ADD,
            "kind": "",
            "local_hash": links.label_hash(mine),
        }
    return out


def _task_changes(
    seen: Seen,
    local_tasks: list[ImageTask],
    scoped_tasks: list[ImageTask],
    decisions: dict[str, dict[str, Any]],
    gone_tasks: set[str],
    req: Request,
) -> dict[str, list[dict[str, Any]]]:
    """Tasks deleted in the tool, deleted here (still in the tool) and added in the tool.

    Args:
        seen: What was read.
        local_tasks: Every local task.
        scoped_tasks: The local tasks of the scope.
        decisions: The decision of every image compared.
        gone_tasks: The remote tasks the link knows and the tool no longer has.
        req: What the plan was asked for.

    Returns:
        ``{tasks_removed_remote, tasks_delete, tasks_new}``.
    """
    removed = [
        {
            "task": t.id,
            "name": t.name,
            "images": sum(1 for i in t.images if (decisions.get(i) or {}).get("action") == REMOVE_LOCAL),
        }
        for t in scoped_tasks
        if seen.mapping.get(str(t.id)) in gone_tasks
    ]
    local_ids, rtask_ids, read = {str(t.id) for t in local_tasks}, seen.rtask_ids, seen.read
    tasks_delete = [
        {"task": int(tid), "remote_task": str(m.get("remote_task")), "name": str(m.get("name", ""))}
        for tid, m in seen.tmap.items()
        if req.direction != PULL_ONLY  # the tool wins: its task stays
        and not m.get("kept_remote")
        and tid not in local_ids
        and str(m.get("remote_task")) in rtask_ids
        and (read is None or str(m.get("remote_task")) in read)
    ]
    mapped = set(seen.mapping.values()) | {key_task(d["key"]) for d in decisions.values() if d["key"]}
    mapped |= seen.kept_remote
    tasks_new: list[dict[str, Any]] = []
    if req.scope == "project" and req.direction != PUSH_ONLY:  # push: the tool's extra tasks stay
        tasks_new = [
            {"remote_task": rt.id, "name": rt.name, "job_size": rt.job_size, "images": rt.size}
            for rt in seen.rtasks
            if rt.id not in mapped and (read is None or rt.id in read)
        ]
    return {
        "tasks_removed_remote": [x for x in removed if x["images"]],
        "tasks_delete": tasks_delete,
        "tasks_new": tasks_new,
    }


def _renames(project: Project, seen: Seen, scoped_tasks: list[ImageTask], req: Request) -> dict[str, Any]:
    """The renames of tasks and of the project the plan carries out (see :mod:`activelabel.sync.renames`).

    Args:
        project: The project.
        seen: What was read.
        scoped_tasks: The local tasks of the scope.
        req: What the plan was asked for.

    Returns:
        ``{tasks_rename, tasks_names, tasks_rename_conflicts, project_rename, project_rename_conflict,
        project_name}``.
    """
    tasks_rename, tasks_names, conflicts = plan_renames(
        scoped_tasks, seen.mapping, seen.tmap, seen.rtasks, seen.read, req.direction
    )
    project_rename, project_conflict, project_name = (
        plan_project_rename(project, seen.link, seen.info, req.direction)
        if req.scope == "project"
        else (None, None, "")
    )
    return {
        "tasks_rename": tasks_rename,
        "tasks_names": tasks_names,
        "tasks_rename_conflicts": conflicts,
        "project_rename": project_rename,
        "project_rename_conflict": project_conflict,
        "project_name": project_name,
    }


def _remote_only(
    seen: Seen, decisions: dict[str, dict[str, Any]], new_remote: set[str], scope: str
) -> dict[str, Any]:
    """The items only in the tool that no task added there accounts for.

    Args:
        seen: What was read.
        decisions: The decision of every image compared.
        new_remote: The tasks added in the tool.
        scope: ``project``, ``task`` or ``job``.

    Returns:
        ``{count, examples}``.
    """
    if scope == "job":  # the other jobs of the task are outside the scope, not "only in the tool"
        return {"count": 0, "examples": []}
    keys = {d["key"] for d in decisions.values()}
    unmatched = [it for it in seen.items if it.key not in keys and key_task(it.key) not in new_remote]
    return {"count": len(unmatched), "examples": [it.file_name for it in unmatched[:MAX_EXAMPLES]]}


def _summary(
    plan: dict[str, Any],
    project: Project,
    project_dir: Path,
    sides: Sides,
    compared: Compared,
    adds: _Additions,
    items: list[RemoteItem],
) -> dict[str, Any]:
    """The summary of a saved plan that the review shows (docs/SYNC.md).

    Args:
        plan: The saved plan.
        project: The project.
        project_dir: Folder of the project.
        sides: Both sides of the images.
        compared: What the comparison found.
        adds: The tasks and images sent for the first time.
        items: The items read from the tool.

    Returns:
        The summary.
    """
    decisions = plan["decisions"]
    count = {a: sum(1 for d in decisions.values() if d["action"] == a) for a in ACTIONS}
    deleted_tasks = {str(t["remote_task"]) for t in plan["tasks_delete"]}
    names = {i: r.name for i, r in sides.records.items()}
    pull_new, renames = compared.pull_new, plan["renamed_classes"]
    return {
        **{k: plan[k] for k in ("plan_id", "tool", "remote", "create", "scope", "direction")},
        "only_here": {"images": adds.only_here, "tasks": adds.only_here_tasks},
        "pull": count[PULL],
        "push": count[PUSH],
        "add": len(adds.added),
        "images_new": len(adds.sent_new),
        "labels_new": sum(len(sides.local.get(i, [])) for i in adds.sent_new),
        "remove_remote": sum(  # images of tasks deleted here are counted in tasks_delete
            1
            for d in decisions.values()
            if d["action"] == REMOVE_REMOTE and key_task(d["key"]) not in deleted_tasks
        ),
        "remove_local": count[REMOVE_LOCAL],
        "restore_remote": count[RESTORE_REMOTE],
        "restore_local": count[RESTORE_LOCAL],
        **{k: plan[k] for k in SUMMARY_LISTS},
        "conflicts": compared.conflicts,
        "remote_only": plan["remote_only"],
        "unchanged": count[SAME] + count[GONE],
        "diff_pull": diffing.diff(project_dir, list(pull_new), before_renames(pull_new, renames), project),
        "diff_push": push_summary(project, names, compared.push_changes),
        "renamed_classes": renames,
        "not_converted": not_converted(items),
    }


def _sends(compared: Compared, adds: _Additions) -> bool:
    """Whether applying the plan may write to the tool (then the classes it lacks are created there first).

    Args:
        compared: What the comparison found (a conflict may be resolved by sending this side).
        adds: The tasks and images sent for the first time.

    Returns:
        True when there is a task to create, an image to add, or labels to push or restore there.
    """
    writes = (PUSH, ADD, RESTORE_REMOTE, CONFLICT)
    return bool(adds.tasks_create or adds.added) or any(
        d["action"] in writes for d in compared.decisions.values()
    )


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
        SyncError: nothing to synchronize with, unknown task/job.
        ToolError: the tool's own problems (readable message).
    """
    if direction not in DIRECTIONS:
        raise SyncError("The direction must be both, pull or push.", "direction_invalid")
    req = Request(scope, task_id, job, direction, create, remote_id, remote_tasks)
    project = store.get(project_id)
    if not project.task.capabilities.cvat:  # CVAT draws shapes and tags: it keeps no number per image (#619)
        raise SyncError(CVAT_NO_VALUES_MESSAGE, "cvat_not_for_regression")
    project_dir = store.dir(project_id)
    task_store = TaskStore(project_dir)
    task_store.close_stale(STALE_UPLOAD_SECONDS)  # a cut-off upload is no longer "open" (as the list shows)
    local_tasks = task_store.load()
    scoped_tasks, scope_ids = scope_tasks(local_tasks, scope, task_id, job)
    link = links.get_link(project_dir, tool)
    req.half_made = pending_tasks.orphans(project_dir, tool, link)  # deleted by the apply (#4521)
    progress.update(message=f"Reading {tool}")
    seen = read_remote(remote, settings, project, link, req, (local_tasks, scoped_tasks, scope_ids))
    progress.update(message="Comparing")
    known_tasks, gone_tasks = scoped_known_tasks(seen, scoped_tasks, scope_ids, scope)
    sides, candidates = _sides(project, project_dir, seen, local_tasks, scope, scope_ids, known_tasks)
    compared = compare_images(sides, candidates, known_tasks, seen.rtask_ids, direction, progress)
    adds = _additions(scoped_tasks, seen, sides, compared, direction)
    tasks = _task_changes(seen, local_tasks, scoped_tasks, compared.decisions, gone_tasks, req)
    new_remote = {t["remote_task"] for t in tasks["tasks_new"]}
    plan: dict[str, Any] = {
        "plan_id": uuid.uuid4().hex[:10],
        "tool": tool,
        "created": now(),
        "create": seen.info is None,
        "scope": {"scope": scope, "task": task_id, "job": job},
        "direction": direction,
        "remote": _info_dict(seen.info, remote_name(project)),
        "decisions": compared.decisions,
        "remote_labels": compared.remote_labels,
        "remote_only": _remote_only(seen, compared.decisions, new_remote, scope),
        "tasks_create": adds.tasks_create,
        "skipped_tasks": adds.skipped_tasks,
        "tasks_half_made": seen.half_made,  # deleted in the tool by the apply (#4521, #4609)
        **tasks,
        **_renames(project, seen, scoped_tasks, req),
        "link": link_token(link),
        "new_items": {rt: new_task_items(remote, settings, project, rt, seen.items) for rt in new_remote},
        "renamed_classes": seen.renames,
        "classes_new": seen.classes_new if _sends(compared, adds) else [],
    }
    write_json(plans_dir(project_dir) / f"{plan['plan_id']}.json", plan)
    prune(project_dir)
    return _summary(plan, project, project_dir, sides, compared, adds, seen.items)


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


def link_token(link: dict[str, Any] | None) -> list[Any] | None:
    """What identifies the state of a link (None: no link), kept in the plan to notice changes.

    Args:
        link: The link with the tool, or None.

    Returns:
        ``[revision, last_sync]`` of the link, or None when there is no link.
    """
    return None if not link else [int(link.get("revision", 0)), str(link.get("last_sync", ""))]


# -- apply ----------------------------------------------------------------------
def valid_side(value: Any, what: str) -> str | None:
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
