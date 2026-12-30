"""Applying a plan: pushes, pulls, removals and the checks that nothing changed since the comparison."""

from __future__ import annotations

from typing import Any

from activelabel.annotations import links
from activelabel.jobs.jobs import Progress
from activelabel.labels.model import Label
from activelabel.sync import diff as diffing
from activelabel.sync.apply_steps import (
    Run,
    action_counts,
    add_and_push,
    check_plan_holds,
    create_tasks,
    final_actions,
    follow_class_renames,
    ids_of,
    import_new_tasks,
    kept_link,
    new_base,
    pulled_labels,
    remove_and_restore,
    saved_plan,
    update_here,
    write_link,
)
from activelabel.sync.compare import their_labels
from activelabel.sync.constants import (
    ADD,
    GONE,
    PULL,
    PUSH,
    REMOVE_REMOTE,
    RESTORE_LOCAL,
    RESTORE_REMOTE,
    SAME,
    RemoteChanged,
)
from activelabel.sync.contract import ToolSettings
from activelabel.sync.cvat.http import RemoteNotFound
from activelabel.sync.plan import info_obj
from activelabel.sync.plan_files import discard_plan
from activelabel.sync.remote import RemoteProject
from activelabel.sync.remote_import import key_frame, key_task
from activelabel.sync.renames import apply_project_rename, apply_renames
from activelabel.workspace.projects import Project, ProjectStore
from activelabel.workspace.tasks_store import TaskStore


def apply_plan(
    store: ProjectStore,
    project_id: int,
    tool: str,
    settings: ToolSettings,
    remote: RemoteProject,
    plan_id: str,
    resolutions: dict[str, str],
    default: str | None,
    progress: Progress,
    delete_tasks: bool = False,
    rename_project: bool = True,
) -> dict[str, Any]:
    """Carry out a saved plan (job ``sync_apply``).

    Conflicts take ``resolutions[image_id]`` (``"local"`` keeps ActiveLabel's side, ``"remote"`` the
    tool's), else ``default``; a conflict with neither is left as it is. Tasks deleted in ActiveLabel
    are deleted in the tool only with ``delete_tasks``.

    Args:
        store: projects.
        project_id: the project.
        tool: ``cvat``.
        settings: login of the tool.
        remote: the tool's remote adapter.
        plan_id: the saved plan to carry out.
        resolutions: ``{image_id: "local" | "remote"}``, the side chosen for each conflict.
        default: side for the conflicts not in ``resolutions`` (None leaves them as they are).
        progress: progress handle of the job (also checked for cancellation).
        delete_tasks: whether tasks deleted here are also deleted in the tool.
        rename_project: whether the planned rename of the project is carried out (else not offered again).

    Returns:
        Counts: ``pulled``, ``pushed``, ``added``, ``images_new`` and ``labels_new`` (images and labels
        sent for the first time, in new tasks or added), ``removed_remote``, ``removed_local``,
        ``restored_remote``, ``restored_local``, ``tasks_created``, ``tasks_imported``,
        ``tasks_deleted``, ``tasks_kept_remote`` (tasks deleted here and left in the tool), ``tasks_renamed``,
        ``project_renamed`` (whether the project's name was sent or taken), ``conflicts_left``, ``unchanged``,
        ``new_classes``, ``renamed_classes`` (classes renamed in the tool, renamed here too:
        ``[{from, to}]``), ``backup``, ``skipped``, ``warnings``,
        ``videos_as_images`` (names of the imported tasks whose original video could not be used, so they
        stay as images), ``images_rejected`` (frames of imported tasks that are not readable images).

    Raises:
        RemoteChanged: the remote project or the project changed since the plan (nothing was written).
        SyncError: unknown plan or invalid choices.
    """
    project_dir = store.dir(project_id)
    plan = saved_plan(project_dir, plan_id, tool)
    final_action, conflicts_left = final_actions(plan, resolutions, default, delete_tasks)
    run = Run(store, project_id, tool, settings, remote, plan, final_action)
    rid = str(plan["remote"]["id"])
    to_create = bool(plan.get("create")) and not rid
    progress.tag(stage="reading")  # a failed job tells the screen how far it got
    progress.update(message=f"Reading {tool}")
    check_plan_holds(run, rid, to_create)
    dropping = _safe_drops(remote, settings, plan, run.decisions, final_action, delete_tasks, run.warnings)

    renames = [] if to_create else follow_class_renames(run, rid)
    pull_ids = ids_of(final_action, PULL, RESTORE_LOCAL)
    new_labels = pulled_labels(run, pull_ids)
    found = diffing.diff(project_dir, pull_ids, new_labels, run.project) if pull_ids else {}

    progress.tag(stage="writing")
    progress.update(message=f"Writing to {tool}")
    info = remote.create(settings, run.project) if to_create else info_obj(plan["remote"])
    rid = info.id if to_create else rid
    kept, items, tmap = kept_link(run, rid)
    push_ids = ids_of(final_action, PUSH, RESTORE_REMOTE)
    if push_ids or ids_of(final_action, ADD) or plan.get("tasks_create"):
        remote.ensure_classes(settings, rid, [*run.project.classes, *found.get("unknown_classes", [])])
    sent = create_tasks(run, rid, items, tmap, progress)
    sent.new_keys = add_and_push(run, rid, push_ids, sent)
    deleted_tasks = remove_and_restore(run, dropping, tmap)

    renamed_tasks, renamed_project, recorded_name, names_open = _apply_names(
        store, project_id, remote, settings, plan, rid, tmap, run.warnings, rename_project
    )

    # Writing tracked objects makes the tool re-interpolate their neighboring frames (and a tool may
    # give a track a new id): read the touched tasks again and take their tracked frames as they are now
    refreshed = _refresh_tracked(
        remote, settings, rid, run.project, run.decisions, push_ids, items, run.local, pull_ids, final_action
    )
    if refreshed:
        new_labels.update(refreshed)
        pull_ids = [*pull_ids, *[i for i in refreshed if i not in pull_ids]]

    progress.tag(stage="updating")
    progress.update(message="Updating the project")
    counts, removed_here, restored_here = update_here(run, pull_ids, new_labels)
    imported = import_new_tasks(run, rid, items, tmap, progress)

    items, dropping = new_base(run, items, tmap, sent.new_keys, refreshed, dropping, delete_tasks)
    if dropping:  # images of tasks gone on both sides, or left in the tool: nothing here to link
        items = {i: e for i, e in items.items() if key_task(str(e.get("key", ""))) not in dropping}
    write_link(run, info, rid, kept, items, tmap, recorded_name, names_open)
    discard_plan(project_dir, plan_id)
    return {
        **action_counts(final_action),
        "added": len(sent.new_keys),
        "images_new": sent.images,
        "labels_new": sent.labels,
        "removed_local": len(removed_here),
        "restored_local": len(restored_here),
        "tasks_created": sent.created,
        "tasks_imported": imported,
        "tasks_deleted": deleted_tasks,
        "tasks_kept_remote": max(0, len(plan.get("tasks_delete") or []) - deleted_tasks),
        "tasks_renamed": renamed_tasks,
        "project_renamed": renamed_project,
        "conflicts_left": conflicts_left,
        "new_classes": counts["new_classes"],
        "renamed_classes": renames,
        "backup": counts["backup"],
        "skipped": counts["skipped"],
        "warnings": run.warnings,
        "videos_as_images": run.videos_as_images,
        "images_rejected": len(run.rejected),
    }


def _apply_names(
    store: ProjectStore,
    project_id: int,
    remote: RemoteProject,
    settings: ToolSettings,
    plan: dict[str, Any],
    rid: str,
    tmap: dict[str, Any],
    warnings: list[str],
    rename_project: bool,
) -> tuple[int, bool, str, bool]:
    """Send or take the task names and the project name planned.

    Args:
        store: projects.
        project_id: the project.
        remote: the tool's remote adapter.
        settings: login of the tool.
        plan: the saved plan.
        rid: id of the remote project.
        tmap: remote task ids by task.
        warnings: receives the warnings of the renames.
        rename_project: whether the planned rename of the project is carried out (refused: names settled).

    Returns:
        The tasks renamed, whether the project was renamed, the name recorded for the link, and whether the
        names are still open (not compared, or still to settle: the old local name is kept).
    """
    renamed_tasks = apply_renames(TaskStore(store.dir(project_id)), remote, settings, plan, tmap, warnings)
    recorded_name, renamed_project = apply_project_rename(
        store, project_id, remote, settings, {**plan, "rename_project": rename_project}, rid, warnings
    )
    names_open = not recorded_name or bool(plan.get("project_rename_conflict"))
    names_open = names_open or bool(plan.get("project_rename") and not renamed_project and rename_project)
    return renamed_tasks, renamed_project, recorded_name, names_open


def _safe_drops(
    remote: RemoteProject,
    settings: ToolSettings,
    plan: dict[str, Any],
    decisions: dict[str, dict[str, Any]],
    final_action: dict[str, str],
    delete_tasks: bool,
    warnings: list[str],
) -> set[str]:
    """Remote tasks that can really be deleted now (``delete_tasks``, planned, nothing of them is kept).

    A task is kept (with a warning) when any of its images ends otherwise than removed or equal on both
    sides, e.g. a conflict resolved or left as "remote". A task that has frames the plan knows nothing
    about (added in the tool after the link) is never deleted: nothing is written at all.

    Args:
        remote: The tool's remote adapter.
        settings: Login of the tool.
        plan: The saved plan (its ``tasks_delete``).
        decisions: The decisions of the plan by image id.
        final_action: The action finally taken for each image id.
        delete_tasks: Whether deleting tasks was asked for at all.
        warnings: List that receives a note for each task that is kept.

    Returns:
        The ids of the remote tasks to delete.

    Raises:
        RemoteChanged: a task has frames added in the tool that the plan does not know.
    """
    if not delete_tasks:
        return set()
    drop: set[str] = set()
    for spec in plan.get("tasks_delete") or []:
        rt = str(spec["remote_task"])
        mine = [i for i, d in decisions.items() if d["key"] and key_task(d["key"]) == rt]
        if any(final_action.get(i) not in (REMOVE_REMOTE, SAME, GONE) for i in mine):
            name = spec.get("name") or rt
            warnings.append(
                f"The task '{name}' was not deleted in the tool: some of its images are kept there."
            )
            continue
        try:
            frames = remote.frames(settings, rt)
        except RemoteNotFound:
            drop.add(rt)  # already gone: nothing to check
            continue
        known = {key_frame(decisions[i]["key"]) for i in mine}
        extra = [f for f, (_, deleted) in enumerate(frames) if not deleted and f not in known]
        if extra:
            raise RemoteChanged(
                f"The task '{spec.get('name') or rt}' in the tool has {len(extra)} image(s) that were added "
                "after the last synchronization, so it is not deleted. Synchronize again.",
                "sync_task_has_new_images",
                name=str(spec.get("name") or rt),
                count=len(extra),
            )
        drop.add(rt)
    return drop


def _refresh_tracked(
    remote: RemoteProject,
    settings: ToolSettings,
    rid: str,
    project: Project,
    decisions: dict[str, dict[str, Any]],
    push_ids: list[str],
    items: dict[str, dict[str, Any]],
    local: dict[str, list[Label]],
    pull_ids: list[str],
    final_action: dict[str, str],
) -> dict[str, list[Label]]:
    """Tracked frames of the tasks a push touched, as the tool has them now: ``{image_id: labels}``.

    Only frames with a tracked object (here or there) are taken, and only when they had no pending
    change here (pushed now, or equal to their labels at the last synchronization), so nothing made
    here is lost.

    Args:
        remote: The tool's remote adapter.
        settings: Login of the tool.
        rid: Id of the remote project.
        project: The project.
        decisions: The decisions of the plan by image id.
        push_ids: Ids of the images pushed.
        items: The ``items`` of the link (image id -> entry with the remote key).
        local: The labels of the project, by image id.
        pull_ids: Ids of the images being pulled.
        final_action: The action finally taken for each image id.

    Returns:
        ``{image_id: labels}`` for the frames to take from the tool; empty when nothing was pushed.
    """
    if not push_ids:
        return {}
    touched = sorted({key_task(decisions[i]["key"]) for i in push_ids if decisions[i].get("key")})
    if not touched:
        return {}
    fresh = {it.key: it for it in remote.items(settings, rid, project.task, touched)}
    pushed = set(push_ids)
    out: dict[str, list[Label]] = {}
    for image_id, entry in items.items():
        key = str((entry or {}).get("key", ""))
        if key_task(key) not in touched or image_id in pull_ids or entry.get("removed"):
            continue
        if final_action.get(image_id) not in (None, PUSH, SAME, RESTORE_REMOTE):
            continue
        item = fresh.get(key)
        if item is None:
            continue
        mine = local.get(image_id, [])
        theirs = their_labels(project, item, mine, links.base_labels(entry))
        if not any(lb.track is not None for lb in [*mine, *theirs]):
            continue
        unchanged_here = image_id in pushed or links.same_labels(mine, links.base_labels(entry) or [])
        if unchanged_here and not links.same_labels(mine, theirs):
            out[image_id] = links.carry_predictions(mine, theirs)
    return out
