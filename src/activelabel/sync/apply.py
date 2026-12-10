"""Applying a plan: pushes, pulls, removals and the checks that nothing changed since the comparison."""

from __future__ import annotations

from typing import Any

from activelabel.annotate import diff as diffing
from activelabel.annotate.base import ToolSettings
from activelabel.images.manifest import ACTIVE, EXCLUDED, ImageRecord, Manifest
from activelabel.importing.common import RemoteNotFound
from activelabel.jobs.jobs import Progress
from activelabel.labels.model import Label
from activelabel.sync import links
from activelabel.sync.compare import _local_labels, _theirs
from activelabel.sync.constants import (
    ADD,
    CHANGED_LINK,
    CHANGED_LOCAL,
    CHANGED_REMOTE,
    CONFLICT,
    GONE,
    PULL,
    PUSH,
    REMOVE_LOCAL,
    REMOVE_REMOTE,
    RESOLVE,
    RESTORE_LOCAL,
    RESTORE_REMOTE,
    SAME,
    RemoteChanged,
    SyncError,
)
from activelabel.sync.plan import FrameCounter, _choice, _info_obj, _link_token
from activelabel.sync.plan_files import load_plan, plan_file
from activelabel.sync.plan_read import remote_name
from activelabel.sync.remote import RemoteItem, RemoteProject
from activelabel.sync.remote_import import _import_remote_task, _key_frame, _key_task, _video_of
from activelabel.sync.renames import _apply_project_rename, _apply_renames, _rename_classes, renamed_classes
from activelabel.workspace.projects import Project, ProjectStore
from activelabel.workspace.tasks_store import TaskStore


def _check_unchanged(
    decisions: dict[str, dict[str, Any]],
    current: dict[str, RemoteItem],
    project: Project,
    local: dict[str, list[Label]],
    records: dict[str, ImageRecord],
    ids: list[str],
    link_items: dict[str, dict[str, Any]],
) -> None:
    """Check that the images to carry out still match the plan (nothing changed on either side).

    Args:
        decisions: The decisions of the plan by image id (with the hashes seen then).
        current: The remote items as they are now, by key.
        project: The project.
        local: The labels of the project now, by image id.
        records: Every image of the project by id.
        ids: Ids of the images to check.
        link_items: The ``items`` of the link (labels at the last sync), as when the plan was made.

    Raises:
        RemoteChanged: the item or the image changed or appeared / disappeared since the plan.
    """
    for image_id in ids:
        d = decisions[image_id]
        item = current.get(d["key"])
        if (item is not None) != d.get("there", item is not None):
            raise RemoteChanged(CHANGED_REMOTE, "sync_remote_changed")
        rec = records.get(image_id)
        mine = local.get(image_id, []) if rec is not None else []
        entry = link_items.get(image_id)
        theirs = (
            _theirs(project, item.labels, mine, links.base_labels(entry) if entry else None)
            if item is not None
            else []
        )
        if item is not None and links.label_hash(theirs) != d["remote_hash"]:
            raise RemoteChanged(CHANGED_REMOTE, "sync_remote_changed")
        here = rec is not None and rec.status == ACTIVE
        if here != d.get("here", here):
            raise RemoteChanged(CHANGED_LOCAL, "sync_local_changed")
        if rec is not None and links.label_hash(local.get(image_id, [])) != d["local_hash"]:
            raise RemoteChanged(CHANGED_LOCAL, "sync_local_changed")


def _ids_of(final_action: dict[str, str], *actions: str) -> list[str]:
    """Images whose final action is one of ``actions``.

    Args:
        final_action: The action carried out, by image id.
        *actions: The actions to look for.

    Returns:
        The ids of the images with one of those actions.
    """
    return [i for i, a in final_action.items() if a in actions]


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

    Returns:
        Counts: ``pulled``, ``pushed``, ``added``, ``images_new`` and ``labels_new`` (images and labels
        sent for the first time, in new tasks or added), ``removed_remote``, ``removed_local``,
        ``restored_remote``, ``restored_local``, ``tasks_created``, ``tasks_imported``,
        ``tasks_deleted``, ``tasks_renamed``, ``project_renamed`` (whether the project's name was sent or
        taken), ``conflicts_left``, ``unchanged``, ``new_classes``, ``renamed_classes`` (classes renamed in
        the tool, renamed here too: ``[{from, to}]``), ``backup``, ``skipped``, ``warnings``,
        ``videos_as_images`` (names of the imported tasks whose original video could not be used, so they
        stay as images), ``images_rejected`` (frames of imported tasks that are not readable images).

    Raises:
        RemoteChanged: the remote project or the project changed since the plan (nothing was written).
        SyncError: unknown plan or invalid choices.
    """
    project_dir = store.dir(project_id)
    plan = load_plan(project_dir, plan_id)
    if plan is None or plan.get("tool") != tool:
        raise SyncError("This comparison no longer exists. Synchronise again.", "plan_not_found")
    if "link" in plan and plan["link"] != _link_token(links.get_link(project_dir, tool)):
        # another synchronisation (or a send) ran after this comparison
        raise RemoteChanged(CHANGED_LINK, "sync_link_changed")
    fallback = _choice(default, "The default")
    decisions: dict[str, dict[str, Any]] = plan["decisions"]
    final_action: dict[str, str] = {}
    conflicts_left = 0
    for image_id, d in decisions.items():
        action = d["action"]
        if action == CONFLICT:
            choice = _choice(resolutions.get(image_id), "A resolution") or fallback
            if choice is None:
                conflicts_left += 1
                continue
            action = RESOLVE[d.get("kind") or "labels"][choice]
        final_action[image_id] = action

    # tasks deleted here: without delete_tasks their remote task is left exactly as it is
    planned_drop = {str(t["remote_task"]) for t in plan.get("tasks_delete") or []}
    if not delete_tasks:
        for image_id in [
            i
            for i, a in final_action.items()
            if a == REMOVE_REMOTE and _key_task(decisions[i]["key"]) in planned_drop
        ]:
            del final_action[image_id]

    project = store.get(project_id)
    manifest = Manifest(project_dir)
    tstore = TaskStore(project_dir)
    records = manifest.load()
    local = _local_labels(project_dir)
    rid = str(plan["remote"]["id"])
    to_create = bool(plan.get("create")) and not rid
    warnings: list[str] = []
    progress.update(message=f"Reading {tool}")
    current: dict[str, RemoteItem] = {}
    if to_create:
        if remote.find(settings, remote_name(project)) is not None:
            raise RemoteChanged(CHANGED_REMOTE, "sync_remote_changed")
    else:
        wanted = sorted({_key_task(d["key"]) for d in decisions.values() if d["key"]})
        if wanted:
            current = {it.key: it for it in remote.items(settings, rid, project.task, wanted)}
    checked = [i for i, a in final_action.items() if a not in (SAME, GONE, ADD)]
    link_now = links.get_link(project_dir, tool) or {}
    _check_unchanged(decisions, current, project, local, records, checked, link_now.get("items", {}))
    dropping = _safe_drops(remote, settings, plan, decisions, final_action, delete_tasks, warnings)
    for image_id in _ids_of(final_action, ADD):
        if (
            image_id not in records
            or links.label_hash(local.get(image_id, [])) != decisions[image_id]["local_hash"]
        ):
            raise RemoteChanged(CHANGED_LOCAL, "sync_local_changed")

    # classes renamed in the tool (checked again now): renamed here too, so they are not created again
    old_link = links.get_link(project_dir, tool) or {}
    renames: list[dict[str, str]] = []
    if not to_create and old_link.get("classes"):
        renames = renamed_classes(project, old_link["classes"], remote.classes(settings, rid))
    if renames:
        _rename_classes(store, project_id, renames)
        project = store.get(project_id)
        local = _local_labels(project_dir)

    pull_ids = _ids_of(final_action, PULL, RESTORE_LOCAL)
    new_labels = {
        i: links.carry_predictions(
            local.get(i, []), [Label.from_dict(x) for x in plan["remote_labels"].get(decisions[i]["key"], [])]
        )
        for i in pull_ids
    }
    found = diffing.diff(project_dir, pull_ids, new_labels, project) if pull_ids else {}
    classes_after = [*project.classes, *found.get("unknown_classes", [])]

    progress.update(message=f"Writing to {tool}")
    info = _info_obj(plan["remote"])
    if to_create:
        info = remote.create(settings, project)
        rid = info.id
    old = links.get_link(project_dir, tool)
    keep = old is not None and str(old["remote_id"]) == rid
    items: dict[str, dict[str, Any]] = dict(old["items"]) if old and keep else {}
    tmap: dict[str, Any] = dict(old.get("tasks", {})) if old and keep else {}
    push_ids = _ids_of(final_action, PUSH, RESTORE_REMOTE)
    if push_ids or _ids_of(final_action, ADD) or plan.get("tasks_create"):
        remote.ensure_classes(settings, rid, classes_after)

    # tasks never sent: created whole, in order, with jobs of job_size; excluded images -> deleted frames
    created = 0
    sent_images = 0
    sent_labels = 0
    for spec in plan.get("tasks_create") or []:
        progress.check()
        task = next((t for t in tstore.load() if t.id == spec["task"]), None)
        if task is None:
            continue
        ordered = [i for i in task.images if i in records]
        uploads = [(records[i], manifest.file_path(records[i]), local.get(i, [])) for i in ordered]
        rtask, keys = remote.add_task(
            settings, rid, project, task.name, task.job_size, uploads, _video_of(project_dir, task)
        )
        hidden = [_key_frame(keys[i]) for i in ordered if i in keys and records[i].status != ACTIVE]
        if hidden:
            remote.set_frames(settings, rtask.id, hidden, [])
        tmap[str(task.id)] = {
            "remote_task": rtask.id,
            "name": task.name,
            "jobs": {str(j.n): j.id for j in rtask.jobs},
        }
        for image_id in ordered:
            if image_id in keys:
                removed = records[image_id].status != ACTIVE
                if not removed:
                    sent_images += 1
                    sent_labels += len(local.get(image_id, []))
                items[image_id] = links.base_entry(keys[image_id], local.get(image_id, []), removed)
        created += 1
    new_keys: dict[str, str] = {}
    if _ids_of(final_action, ADD):
        uploads = [
            (records[i], manifest.file_path(records[i]), local.get(i, [])) for i in _ids_of(final_action, ADD)
        ]
        new_keys = remote.add(settings, rid, project, uploads)
        sent_images += len(new_keys)
        sent_labels += sum(len(local.get(i, [])) for i in new_keys)
    if push_ids:
        remote.write(settings, rid, project, {decisions[i]["key"]: local.get(i, []) for i in push_ids})

    # frames removed / restored in the tool (not for tasks that are deleted whole)
    frames: dict[str, tuple[list[int], list[int]]] = {}
    for image_id in _ids_of(final_action, REMOVE_REMOTE):
        key = decisions[image_id]["key"]
        if _key_task(key) not in dropping:
            frames.setdefault(_key_task(key), ([], []))[0].append(_key_frame(key))
    for image_id in _ids_of(final_action, RESTORE_REMOTE):
        key = decisions[image_id]["key"]
        frames.setdefault(_key_task(key), ([], []))[1].append(_key_frame(key))
    for rtask_id, (delete, restore) in frames.items():
        remote.set_frames(settings, rtask_id, delete, restore)
    deleted_tasks = 0
    for spec in plan.get("tasks_delete") or []:
        if str(spec["remote_task"]) in dropping:
            remote.delete_task(settings, str(spec["remote_task"]))
            deleted_tasks += 1
            tmap.pop(str(spec["task"]), None)

    renamed_tasks = _apply_renames(tstore, remote, settings, plan, tmap, warnings)
    recorded_name, renamed_project = _apply_project_rename(
        store, project_id, remote, settings, plan, rid, warnings
    )
    names_compared = bool(recorded_name)
    name_pending = bool(plan.get("project_rename_conflict")) or bool(
        plan.get("project_rename") and not renamed_project
    )

    # Writing tracked objects makes the tool re-interpolate their neighbouring frames (and a tool may
    # give a track a new id): read the touched tasks again and take their tracked frames as they are now
    refreshed = _refresh_tracked(
        remote, settings, rid, project, decisions, push_ids, items, local, pull_ids, final_action
    )
    if refreshed:
        new_labels.update(refreshed)
        pull_ids = [*pull_ids, *[i for i in refreshed if i not in pull_ids]]

    progress.update(message="Updating the project")
    counts: dict[str, Any] = {"new_classes": [], "backup": "", "skipped": 0}
    if pull_ids:
        counts = diffing.apply(store, project_id, manifest, pull_ids, new_labels, "sync")
    removed_here = _ids_of(final_action, REMOVE_LOCAL)
    if removed_here:
        manifest.set_status(removed_here, EXCLUDED, f"deleted in {tool}")
    restored_here = [i for i in _ids_of(final_action, RESTORE_LOCAL) if i in records]
    if restored_here:
        manifest.set_status(restored_here, ACTIVE)

    imported = 0
    videos_as_images: list[str] = []
    rejected: list[dict[str, str]] = []
    remote_jobs: dict[str, dict[str, str]] = {}
    if plan.get("tasks_new"):
        remote_jobs = {rt.id: {str(j.n): j.id for j in rt.jobs} for rt in remote.tasks(settings, rid)}
    new_tasks = plan.get("tasks_new") or []
    counter = (
        FrameCounter(progress, sum(len(plan["new_items"].get(spec["remote_task"], [])) for spec in new_tasks))
        if new_tasks
        else None
    )
    for spec in plan.get("tasks_new") or []:
        progress.check()
        imported += _import_remote_task(
            store,
            project_id,
            tool,
            settings,
            remote,
            spec,
            plan["new_items"].get(spec["remote_task"], []),
            items,
            tmap,
            remote_jobs.get(str(spec["remote_task"]), {}),
            warnings,
            counter,
            videos_as_images,
            rejected,
        )

    final = _local_labels(project_dir)
    records = manifest.load()
    for image_id, action in final_action.items():
        key = new_keys.get(image_id, "") if action == ADD else str(decisions[image_id]["key"])
        if not key:
            continue
        rec = records.get(image_id)
        if (
            action == SAME
            and rec is not None
            and links.label_hash(final.get(image_id, [])) != decisions[image_id]["local_hash"]
        ):
            continue  # edited here after the comparison: the old base stays, so the next plan sends it
        removed = action in (REMOVE_LOCAL, REMOVE_REMOTE, GONE) or (
            action == SAME and bool((items.get(image_id) or {}).get("removed"))
        )
        labels = (
            final.get(image_id, []) if rec is not None else links.base_labels(items.get(image_id, {})) or []
        )
        items[image_id] = links.base_entry(key, labels, removed)
    for image_id in refreshed:  # tracked frames re-read after the push: their new base
        if image_id not in final_action and (items.get(image_id) or {}).get("key"):
            items[image_id] = links.base_entry(str(items[image_id]["key"]), final.get(image_id, []))
    for image_id, d in decisions.items():  # conflicts left as they are keep their old base
        if image_id not in final_action and d["key"]:
            items.setdefault(image_id, {"key": d["key"]})
    if not delete_tasks:  # tasks deleted here and kept in the tool: remembered, so the next plan leaves them
        for spec in plan.get("tasks_delete") or []:
            tid = str(spec["task"])
            if tid in tmap:
                tmap[tid] = {**tmap[tid], "kept_remote": True}
                dropping = {*dropping, str(spec["remote_task"])}
    if dropping:  # images of tasks gone on both sides, or left in the tool: nothing here to link
        items = {i: e for i, e in items.items() if _key_task(str(e.get("key", ""))) not in dropping}
    if not recorded_name:  # a comparison of one task or job leaves the recorded name as it was
        recorded_name = str((old or {}).get("remote_name") or "") if old and keep else ""
    record = links.new_link(info.url, rid, recorded_name or info.name, items)
    if old and keep and (not names_compared or name_pending):  # names not compared, or still to settle
        if old.get("local_name") is not None:
            record["local_name"] = old["local_name"]
    else:
        record["local_name"] = store.get(project_id).name
    record["tasks"] = tmap
    record["classes"] = remote.classes(settings, rid)  # to notice a class renamed there next time
    if old and keep:
        record["created"] = old.get("created", record["created"])
    links.save_link(project_dir, tool, record)
    path = plan_file(project_dir, plan_id)
    if path is not None:
        path.unlink(missing_ok=True)
    return {
        "pulled": len(_ids_of(final_action, PULL)),
        "pushed": len(_ids_of(final_action, PUSH)),
        "added": len(new_keys),
        "images_new": sent_images,
        "labels_new": sent_labels,
        "removed_remote": len(_ids_of(final_action, REMOVE_REMOTE)),
        "removed_local": len(removed_here),
        "restored_remote": len(_ids_of(final_action, RESTORE_REMOTE)),
        "restored_local": len(restored_here),
        "tasks_created": created,
        "tasks_imported": imported,
        "tasks_deleted": deleted_tasks,
        "tasks_renamed": renamed_tasks,
        "project_renamed": renamed_project,
        "conflicts_left": conflicts_left,
        "unchanged": len(_ids_of(final_action, SAME, GONE)),
        "new_classes": counts["new_classes"],
        "renamed_classes": renames,
        "backup": counts["backup"],
        "skipped": counts["skipped"],
        "warnings": warnings,
        "videos_as_images": videos_as_images,
        "images_rejected": len(rejected),
    }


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
        mine = [i for i, d in decisions.items() if d["key"] and _key_task(d["key"]) == rt]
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
        known = {_key_frame(decisions[i]["key"]) for i in mine}
        extra = [f for f, (_, deleted) in enumerate(frames) if not deleted and f not in known]
        if extra:
            raise RemoteChanged(
                f"The task '{spec.get('name') or rt}' in the tool has {len(extra)} image(s) that were added "
                "after the last synchronisation, so it is not deleted. Synchronise again.",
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
    change here (pushed now, or equal to their labels at the last synchronisation), so nothing made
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
    touched = sorted({_key_task(decisions[i]["key"]) for i in push_ids if decisions[i].get("key")})
    if not touched:
        return {}
    fresh = {it.key: it for it in remote.items(settings, rid, project.task, touched)}
    pushed = set(push_ids)
    out: dict[str, list[Label]] = {}
    for image_id, entry in items.items():
        key = str((entry or {}).get("key", ""))
        if _key_task(key) not in touched or image_id in pull_ids or entry.get("removed"):
            continue
        if final_action.get(image_id) not in (None, PUSH, SAME, RESTORE_REMOTE):
            continue
        item = fresh.get(key)
        if item is None:
            continue
        mine = local.get(image_id, [])
        theirs = _theirs(project, item.labels, mine, links.base_labels(entry))
        if not any(lb.track is not None for lb in [*mine, *theirs]):
            continue
        unchanged_here = image_id in pushed or links.same_labels(mine, links.base_labels(entry) or [])
        if unchanged_here and not links.same_labels(mine, theirs):
            out[image_id] = links.carry_predictions(mine, theirs)
    return out
