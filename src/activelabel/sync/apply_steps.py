"""The steps of applying a plan: checks, tasks created, images sent, removed and pulled, the link saved."""

from __future__ import annotations

from collections.abc import Callable
from functools import partial
from pathlib import Path
from typing import Any

from activelabel.annotations import links
from activelabel.core.constants import ACTIVE, EXCLUDED
from activelabel.images.manifest import ImageRecord, Manifest
from activelabel.jobs.jobs import Progress
from activelabel.labels.model import Label
from activelabel.sync import diff as diffing
from activelabel.sync import pending_tasks
from activelabel.sync.compare import local_labels, their_labels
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
from activelabel.sync.contract import ToolSettings
from activelabel.sync.plan import FrameCounter, link_token, valid_side
from activelabel.sync.plan_files import load_plan
from activelabel.sync.plan_read import remote_name
from activelabel.sync.remote import RemoteItem, RemoteProject
from activelabel.sync.remote_import import import_remote_task, key_frame, key_task, video_of
from activelabel.sync.renames import renamed_classes
from activelabel.workspace.projects import Project, ProjectStore
from activelabel.workspace.renames import rename_project_classes
from activelabel.workspace.tasks_store import TaskStore, jobs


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
            their_labels(project, item, mine, links.base_labels(entry) if entry else None)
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


def ids_of(final_action: dict[str, str], *actions: str) -> list[str]:
    """Images whose final action is one of ``actions``.

    Args:
        final_action: The action carried out, by image id.
        *actions: The actions to look for.

    Returns:
        The ids of the images with one of those actions.
    """
    return [i for i, a in final_action.items() if a in actions]


class Run:
    """What the steps of :func:`apply_plan` share: the plan, the project and the tool.

    Attributes:
        store: projects.
        project_id: the project.
        project_dir: its folder.
        tool: ``cvat``.
        settings: login of the tool.
        remote: the tool's remote adapter.
        plan: the saved plan.
        decisions: the decisions of the plan by image id.
        final_action: the action carried out, by image id.
        project: the project (read again after classes are renamed).
        manifest: images of the project.
        records: every image of the project by id, as when the run started.
        local: the labels of the project by image id (read again after classes are renamed).
        warnings: the warnings of the run.
        videos_as_images: names of imported tasks kept as images.
        rejected: frames of imported tasks that are not readable images.
    """

    def __init__(
        self,
        store: ProjectStore,
        project_id: int,
        tool: str,
        settings: ToolSettings,
        remote: RemoteProject,
        plan: dict[str, Any],
        final_action: dict[str, str],
    ) -> None:
        """Read the project, its images and its labels.

        Args:
            store: projects.
            project_id: the project.
            tool: ``cvat``.
            settings: login of the tool.
            remote: the tool's remote adapter.
            plan: the saved plan.
            final_action: the action carried out, by image id.
        """
        self.store, self.project_id, self.project_dir = store, project_id, store.dir(project_id)
        self.tool, self.settings, self.remote = tool, settings, remote
        self.plan, self.final_action = plan, final_action
        self.decisions: dict[str, dict[str, Any]] = plan["decisions"]
        self.project = store.get(project_id)
        self.manifest = Manifest(self.project_dir)
        self.records = self.manifest.load()
        self.local = local_labels(self.project_dir)
        self.warnings: list[str] = []
        self.videos_as_images: list[str] = []
        self.rejected: list[dict[str, str]] = []


class _Sent:
    """What was sent to the tool for the first time.

    Attributes:
        created: tasks created whole.
        images: images sent (in new tasks or added).
        labels: labels sent with them.
        new_keys: remote key of each image added to existing tasks.
    """

    def __init__(self) -> None:
        """Nothing sent yet."""
        self.created = 0
        self.images = 0
        self.labels = 0
        self.new_keys: dict[str, str] = {}


def final_actions(
    plan: dict[str, Any], resolutions: dict[str, str], default: str | None, delete_tasks: bool
) -> tuple[dict[str, str], int]:
    """The action carried out for each image: the plan's, a conflict resolved, or none.

    Args:
        plan: the saved plan.
        resolutions: ``{image_id: "local" | "remote"}``, the side chosen for each conflict.
        default: side for the conflicts not in ``resolutions`` (None leaves them as they are).
        delete_tasks: whether tasks deleted here are also deleted in the tool (without it their remote frames
            are left exactly as they are).

    Returns:
        The action by image id, and how many conflicts are left as they are.

    Raises:
        SyncError: an invalid choice.
    """
    fallback = valid_side(default, "The default")
    decisions: dict[str, dict[str, Any]] = plan["decisions"]
    final_action: dict[str, str] = {}
    conflicts_left = 0
    for image_id, d in decisions.items():
        action = d["action"]
        if action == CONFLICT:
            choice = valid_side(resolutions.get(image_id), "A resolution") or fallback
            if choice is None:
                conflicts_left += 1
                continue
            action = RESOLVE[d.get("kind") or "labels"][choice]
        final_action[image_id] = action
    planned_drop = {str(t["remote_task"]) for t in plan.get("tasks_delete") or []}
    if not delete_tasks:
        for image_id in [
            i
            for i, a in final_action.items()
            if a == REMOVE_REMOTE and key_task(decisions[i]["key"]) in planned_drop
        ]:
            del final_action[image_id]
    return final_action, conflicts_left


def check_plan_holds(run: Run, rid: str, to_create: bool) -> None:
    """Check, before anything is written, that neither side changed since the plan was made.

    Args:
        run: the run.
        rid: id of the remote project ("" when it is to be created).
        to_create: the remote project is created by this run.

    Raises:
        RemoteChanged: the remote project now exists, or an item or image changed since the plan.
    """
    current: dict[str, RemoteItem] = {}
    if to_create:
        if run.remote.find(run.settings, remote_name(run.project)) is not None:
            raise RemoteChanged(CHANGED_REMOTE, "sync_remote_changed")
    else:
        wanted = sorted({key_task(d["key"]) for d in run.decisions.values() if d["key"]})
        if wanted:
            current = {it.key: it for it in run.remote.items(run.settings, rid, run.project.task, wanted)}
    checked = [i for i, a in run.final_action.items() if a not in (SAME, GONE, ADD)]
    link_now = links.get_link(run.project_dir, run.tool) or {}
    _check_unchanged(
        run.decisions, current, run.project, run.local, run.records, checked, link_now.get("items", {})
    )
    for image_id in ids_of(run.final_action, ADD):
        if (
            image_id not in run.records
            or links.label_hash(run.local.get(image_id, [])) != run.decisions[image_id]["local_hash"]
        ):
            raise RemoteChanged(CHANGED_LOCAL, "sync_local_changed")


def create_tasks(
    run: Run,
    rid: str,
    items: dict[str, dict[str, Any]],
    tmap: dict[str, Any],
    progress: Progress,
    checkpoint: Callable[[], None],
) -> _Sent:
    """Create the tasks never sent: whole, in order, with their jobs; excluded images as deleted frames.

    A task whose jobs kept their images after a deletion goes with those jobs; when the tool makes
    other jobs, the jobs here follow them (#4317).

    Each task is saved in the link as soon as it exists in the tool, so a later failure leaves no task
    there that the project does not know (#4320). Its id is written down as pending before its images are
    sent, so a process stopped while they are sent leaves a task the next apply deletes (#4521).

    Args:
        run: the run.
        rid: id of the remote project.
        items: the ``items`` of the link, completed here.
        tmap: the tasks of the link, completed here.
        progress: progress handle of the job (checked for cancellation).
        checkpoint: saves the link as it is now.

    Returns:
        What was sent.
    """
    sent = _Sent()
    tasks = TaskStore(run.project_dir)
    records, local = run.records, run.local
    mark = partial(pending_tasks.mark, run.project_dir, run.tool, rid)
    for spec in run.plan.get("tasks_create") or []:
        progress.check()
        task = next((t for t in tasks.load() if t.id == spec["task"]), None)
        if task is None:
            continue
        ordered = [i for i in task.images if i in records]
        uploads = [(records[i], run.manifest.file_path(records[i]), local.get(i, [])) for i in ordered]
        sizes = [len(j.image_ids) for j in jobs(task)] if task.job_sizes is not None else None
        rtask, keys = run.remote.add_task(
            run.settings,
            rid,
            run.project,
            task.name,
            task.job_size,
            uploads,
            video_of(run.project_dir, task),
            sizes,
            on_created=mark,
        )
        if sizes is not None:  # the jobs here are the jobs the tool made (#4317)
            tasks.follow_jobs(task.id, [j.stop - j.start + 1 for j in rtask.jobs])
        tmap[str(task.id)] = {  # recorded at once: a later failure no longer counts it as not sent (#4321)
            "remote_task": rtask.id,
            "name": task.name,
            "jobs": {str(j.n): j.id for j in rtask.jobs},
        }
        for image_id in ordered:  # all there for now: an excluded image is deleted there by the next sync
            if image_id in keys:
                items[image_id] = links.base_entry(keys[image_id], local.get(image_id, []))
        checkpoint()
        pending_tasks.settle(run.project_dir, run.tool, [rtask.id])
        hidden = [key_frame(keys[i]) for i in ordered if i in keys and records[i].status != ACTIVE]
        if hidden:
            run.remote.set_frames(run.settings, rtask.id, hidden, [])
        for image_id in ordered:
            if image_id in keys:
                removed = records[image_id].status != ACTIVE
                if not removed:
                    sent.images += 1
                    sent.labels += len(local.get(image_id, []))
                items[image_id] = links.base_entry(keys[image_id], local.get(image_id, []), removed)
        sent.created += 1
    return sent


def send(
    run: Run,
    rid: str,
    items: dict[str, dict[str, Any]],
    tmap: dict[str, Any],
    push_ids: list[str],
    unknown: list[str],
    progress: Progress,
    checkpoint: Callable[[], None],
) -> _Sent:
    """Create in the tool the classes it lacks, then the new tasks, then add and push the images.

    The classes are created only when something is written there. When the apply fails before the first
    task is created, the classes created now are removed again: the tool stays as it was (#3937).

    Args:
        run: the run.
        rid: id of the remote project.
        items: the ``items`` of the link, completed here.
        tmap: the tasks of the link, completed here.
        push_ids: images whose labels are pushed.
        unknown: classes found in the labels pulled that the project does not have yet.
        progress: progress handle of the job (checked for cancellation).
        checkpoint: saves the link as it is now (called after each task created).

    Returns:
        What was sent.
    """
    created: dict[str, str] = {}
    if push_ids or ids_of(run.final_action, ADD) or run.plan.get("tasks_create"):
        classes = [*run.project.classes, *unknown]
        created = run.remote.ensure_classes(run.settings, rid, classes, run.project) or {}
    before = len(tmap)
    try:
        sent = create_tasks(run, rid, items, tmap, progress, checkpoint)
    except Exception:
        if created and len(tmap) == before:  # nothing was sent with them
            run.remote.drop_classes(run.settings, rid, created)
        raise
    sent.new_keys = add_and_push(run, rid, push_ids, sent, items, checkpoint)
    return sent


def record_added(
    run: Run,
    items: dict[str, dict[str, Any]],
    checkpoint: Callable[[], None],
    task_id: str,
    keys: dict[str, str],
) -> None:
    """Save in the link the images of one task added to the tool, as soon as that task is complete.

    A later task that fails no longer loses them: the next sync knows these images are there (#4521).

    Args:
        run: the run.
        items: the ``items`` of the link, completed here.
        checkpoint: saves the link as it is now.
        task_id: the remote task.
        keys: the remote key of each image of that task.
    """
    for image_id, key in keys.items():
        items[image_id] = links.base_entry(key, run.local.get(image_id, []))
    checkpoint()
    pending_tasks.settle(run.project_dir, run.tool, [task_id])


def add_and_push(
    run: Run,
    rid: str,
    push_ids: list[str],
    sent: _Sent,
    items: dict[str, dict[str, Any]],
    checkpoint: Callable[[], None],
) -> dict[str, str]:
    """Add the new images to the tool's tasks and push the labels changed here.

    Args:
        run: the run.
        rid: id of the remote project.
        push_ids: images whose labels are pushed.
        sent: what was sent, completed here.
        items: the ``items`` of the link, completed here with each task added once it is complete.
        checkpoint: saves the link as it is now.

    Returns:
        The remote key of each image added.
    """
    new_keys: dict[str, str] = {}
    add_ids = ids_of(run.final_action, ADD)
    if add_ids:
        uploads = [
            (run.records[i], run.manifest.file_path(run.records[i]), run.local.get(i, [])) for i in add_ids
        ]
        new_keys = run.remote.add(
            run.settings,
            rid,
            run.project,
            uploads,
            on_created=partial(pending_tasks.mark, run.project_dir, run.tool, rid),
            on_sent=partial(record_added, run, items, checkpoint),
        )
        sent.images += len(new_keys)
        sent.labels += sum(len(run.local.get(i, [])) for i in new_keys)
    if push_ids:
        changed = {run.decisions[i]["key"]: run.local.get(i, []) for i in push_ids}
        run.remote.write(run.settings, rid, run.project, changed)
    return new_keys


def remove_and_restore(run: Run, dropping: set[str], tmap: dict[str, Any]) -> int:
    """Remove and restore frames in the tool (not for tasks deleted whole), then delete those tasks.

    Args:
        run: the run.
        dropping: remote tasks deleted whole.
        tmap: the tasks of the link (the deleted ones leave it).

    Returns:
        How many tasks were deleted in the tool.
    """
    frames: dict[str, tuple[list[int], list[int]]] = {}
    for image_id in ids_of(run.final_action, REMOVE_REMOTE):
        key = run.decisions[image_id]["key"]
        if key_task(key) not in dropping:
            frames.setdefault(key_task(key), ([], []))[0].append(key_frame(key))
    for image_id in ids_of(run.final_action, RESTORE_REMOTE):
        key = run.decisions[image_id]["key"]
        frames.setdefault(key_task(key), ([], []))[1].append(key_frame(key))
    for rtask_id, (delete, restore) in frames.items():
        run.remote.set_frames(run.settings, rtask_id, delete, restore)
    deleted_tasks = 0
    for spec in run.plan.get("tasks_delete") or []:
        if str(spec["remote_task"]) in dropping:
            run.remote.delete_task(run.settings, str(spec["remote_task"]))
            deleted_tasks += 1
            tmap.pop(str(spec["task"]), None)
    return deleted_tasks


def import_new_tasks(
    run: Run, rid: str, items: dict[str, dict[str, Any]], tmap: dict[str, Any], progress: Progress
) -> int:
    """Import the tasks of the tool that the project does not have yet.

    Args:
        run: the run (its ``warnings``, ``videos_as_images`` and ``rejected`` are completed).
        rid: id of the remote project.
        items: the ``items`` of the link, completed here.
        tmap: the tasks of the link, completed here.
        progress: progress handle of the job (checked for cancellation).

    Returns:
        How many tasks were imported.
    """
    new_tasks = run.plan.get("tasks_new") or []
    if not new_tasks:
        return 0
    remote_jobs = {rt.id: {str(j.n): j.id for j in rt.jobs} for rt in run.remote.tasks(run.settings, rid)}
    new_items = run.plan["new_items"]
    counter = FrameCounter(progress, sum(len(new_items.get(spec["remote_task"], [])) for spec in new_tasks))
    imported = 0
    for spec in new_tasks:
        progress.check()
        imported += import_remote_task(
            run.store,
            run.project_id,
            run.tool,
            run.settings,
            run.remote,
            spec,
            new_items.get(spec["remote_task"], []),
            items,
            tmap,
            remote_jobs.get(str(spec["remote_task"]), {}),
            run.warnings,
            counter,
            run.videos_as_images,
            run.rejected,
        )
    return imported


def new_base(
    run: Run,
    items: dict[str, dict[str, Any]],
    tmap: dict[str, Any],
    new_keys: dict[str, str],
    refreshed: dict[str, list[Label]],
    dropping: set[str],
    delete_tasks: bool,
) -> tuple[dict[str, dict[str, Any]], set[str]]:
    """The labels each linked image has on both sides now: the base of the next comparison.

    Args:
        run: the run.
        items: the ``items`` of the link.
        tmap: the tasks of the link (the tasks deleted here and kept in the tool are marked ``kept_remote``).
        new_keys: remote key of each image added.
        refreshed: tracked frames read again after the push.
        dropping: remote tasks deleted whole.
        delete_tasks: whether tasks deleted here were also deleted in the tool.

    Returns:
        The new ``items`` and the remote tasks whose images leave the link.
    """
    final = local_labels(run.project_dir)
    records = run.manifest.load()
    decisions = run.decisions
    for image_id, action in run.final_action.items():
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
        both_there = bool(decisions[image_id].get("here")) and bool(decisions[image_id].get("there"))
        removed = action in (REMOVE_LOCAL, REMOVE_REMOTE, GONE) or (
            action == SAME and bool((items.get(image_id) or {}).get("removed")) and not both_there
        )  # back on both sides: the mark goes, so a later deletion is sent, not undone (#4322)
        labels = (
            final.get(image_id, []) if rec is not None else links.base_labels(items.get(image_id, {})) or []
        )
        items[image_id] = links.base_entry(key, labels, removed)
    for image_id in refreshed:  # tracked frames re-read after the push: their new base
        if image_id not in run.final_action and (items.get(image_id) or {}).get("key"):
            items[image_id] = links.base_entry(str(items[image_id]["key"]), final.get(image_id, []))
    for image_id, d in decisions.items():  # conflicts left as they are keep their old base
        if image_id not in run.final_action and d["key"]:
            items.setdefault(image_id, {"key": d["key"]})
    if not delete_tasks:  # tasks deleted here and kept in the tool: remembered, so the next plan leaves them
        for spec in run.plan.get("tasks_delete") or []:
            tid = str(spec["task"])
            if tid in tmap:
                tmap[tid] = {**tmap[tid], "kept_remote": True}
                dropping = {*dropping, str(spec["remote_task"])}
    return items, dropping


def follow_class_renames(run: Run, rid: str) -> list[dict[str, str]]:
    """Rename here the classes renamed in the tool (checked again now), so they are not created again.

    Args:
        run: the run (its ``project`` and ``local`` are read again after a rename).
        rid: id of the remote project.

    Returns:
        The renames, ``[{from, to}]``.
    """
    old_link = links.get_link(run.project_dir, run.tool) or {}
    if not old_link.get("classes"):
        return []
    renames = renamed_classes(run.project, old_link["classes"], run.remote.classes(run.settings, rid))
    if renames:
        rename_project_classes(run.store, run.project_id, renames)
        run.project = run.store.get(run.project_id)
        run.local = local_labels(run.project_dir)
    return renames


def pulled_labels(run: Run, pull_ids: list[str]) -> dict[str, list[Label]]:
    """The labels pulled from the tool for each image, with the predictions kept here carried over.

    Args:
        run: the run.
        pull_ids: images whose labels are pulled.

    Returns:
        The new labels by image id.
    """
    remote_labels = run.plan["remote_labels"]
    return {
        i: links.carry_predictions(
            run.local.get(i, []),
            [Label.from_dict(x) for x in remote_labels.get(run.decisions[i]["key"], [])],
        )
        for i in pull_ids
    }


def update_here(
    run: Run, pull_ids: list[str], new_labels: dict[str, list[Label]]
) -> tuple[dict[str, Any], list[str], list[str]]:
    """Write the pulled labels, exclude the images deleted in the tool and restore those restored there.

    Args:
        run: the run.
        pull_ids: images whose labels are pulled.
        new_labels: their new labels.

    Returns:
        The counts of the label update (``new_classes``, ``backup``, ``skipped``), the images excluded and
        the images restored.
    """
    counts: dict[str, Any] = {"new_classes": [], "backup": "", "skipped": 0}
    if pull_ids:
        counts = diffing.apply(run.store, run.project_id, run.manifest, pull_ids, new_labels, "sync")
    removed_here = ids_of(run.final_action, REMOVE_LOCAL)
    if removed_here:
        run.manifest.set_status(removed_here, EXCLUDED, f"deleted in {run.tool}")
    restored_here = [i for i in ids_of(run.final_action, RESTORE_LOCAL) if i in run.records]
    if restored_here:
        run.manifest.set_status(restored_here, ACTIVE)
    return counts, removed_here, restored_here


def write_link(
    run: Run,
    info: Any,
    rid: str,
    kept: dict[str, Any] | None,
    items: dict[str, dict[str, Any]],
    tmap: dict[str, Any],
    recorded_name: str,
    names_open: bool,
) -> None:
    """Save the link of the project to the remote project, the base of the next comparison.

    Args:
        run: the run.
        info: the remote project (``url``, ``name``).
        rid: id of the remote project.
        kept: the link before the run, when it was to the same remote project (else None).
        items: the ``items`` of the link.
        tmap: the tasks of the link.
        recorded_name: the remote name the names were compared with ("" when they were not).
        names_open: the names were not compared, or are still to settle: the old local name is kept.
    """
    if not recorded_name:  # a comparison of one task or job leaves the recorded name as it was
        recorded_name = str(kept.get("remote_name") or "") if kept else ""
    record = links.new_link(info.url, rid, recorded_name or info.name, items)
    if kept and names_open:
        if kept.get("local_name") is not None:
            record["local_name"] = kept["local_name"]
    else:
        record["local_name"] = run.store.get(run.project_id).name
    record["tasks"] = tmap
    record["classes"] = run.remote.classes(run.settings, rid)  # to notice a class renamed there next time
    if kept:
        record["created"] = kept.get("created", record["created"])
    links.save_link(run.project_dir, run.tool, record)


def saved_plan(project_dir: Path, plan_id: str, tool: str) -> dict[str, Any]:
    """The saved plan, when it is still the comparison of the current link.

    Args:
        project_dir: folder of the project.
        plan_id: the saved plan.
        tool: ``cvat``.

    Returns:
        The plan.

    Raises:
        SyncError: ``plan_not_found``.
        RemoteChanged: another synchronization (or a send) ran after this comparison.
    """
    plan = load_plan(project_dir, plan_id)
    if plan is None or plan.get("tool") != tool:
        raise SyncError("This comparison no longer exists. Synchronize again.", "plan_not_found")
    if "link" in plan and plan["link"] != link_token(links.get_link(project_dir, tool)):
        raise RemoteChanged(CHANGED_LINK, "sync_link_changed")
    return plan


def action_counts(final_action: dict[str, str]) -> dict[str, int]:
    """How many images each kind of action touched.

    Args:
        final_action: the action carried out, by image id.

    Returns:
        ``pulled``, ``pushed``, ``removed_remote``, ``restored_remote`` and ``unchanged``.
    """
    return {
        "pulled": len(ids_of(final_action, PULL)),
        "pushed": len(ids_of(final_action, PUSH)),
        "removed_remote": len(ids_of(final_action, REMOVE_REMOTE)),
        "restored_remote": len(ids_of(final_action, RESTORE_REMOTE)),
        "unchanged": len(ids_of(final_action, SAME, GONE)),
    }


def kept_link(run: Run, rid: str) -> tuple[dict[str, Any] | None, dict[str, dict[str, Any]], dict[str, Any]]:
    """The link before the run, when it is to the same remote project, and copies of its items and tasks.

    Args:
        run: the run.
        rid: id of the remote project.

    Returns:
        The old link (None when there is none or it was to another remote project), its ``items`` and its
        ``tasks`` (empty without it).
    """
    old = links.get_link(run.project_dir, run.tool)
    if old is None or str(old["remote_id"]) != rid:
        return None, {}, {}
    return old, dict(old["items"]), dict(old.get("tasks", {}))
