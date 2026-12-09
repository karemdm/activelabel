"""Renaming: a project or class renamed on one side is renamed on the other, as part of a plan."""

from __future__ import annotations

from dataclasses import replace
from typing import Any

from activelabel.annotate.base import ToolError, ToolSettings
from activelabel.labels.model import Label, annotations_lock, load_annotations, save_annotations
from activelabel.sync.constants import BOTH, PULL_ONLY, PUSH_ONLY
from activelabel.sync.remote import RemoteInfo, RemoteProject, RemoteTask
from activelabel.workspace.backups import make_backup
from activelabel.workspace.projects import Project, ProjectStore
from activelabel.workspace.renames import rename_classes
from activelabel.workspace.tasks_store import ImageTask, TaskStore


def _plan_project_rename(
    project: Project, link: dict[str, Any] | None, info: RemoteInfo | None, direction: str
) -> tuple[dict[str, str] | None, dict[str, str] | None, str]:
    """Compare the name of the project with its remote project (docs/SYNC.md, *Synchronise*).

    Three-way against the remote name recorded in the link at the last synchronisation: only here changed
    -> sent; only there changed -> taken; both changed to different names -> kept and reported. ``push``
    always sends the local name, ``pull`` always takes the remote one. A project made here is called
    ``ActiveLabel <id> - <name>`` in the tool; a project imported from it keeps the plain name there (the
    style is the one of the recorded remote name). A link also records the local name (``local_name``): a
    name typed in the import form differs from the remote one but is not a change made here, so it is
    not offered to the tool.

    Args:
        project: The project.
        link: The existing link, or None (nothing to compare before the first synchronisation).
        info: The remote project, or None when it does not exist yet.
        direction: ``both``, ``pull`` or ``push``.

    Returns:
        ``(rename, conflict, recorded)``: ``rename`` is ``{old, new, direction}`` (``push``: the remote name
        ``old`` becomes ``new``; ``pull``: the local name does) or None; ``conflict`` is ``{local, remote}``
        when both sides were renamed to different names, else None; ``recorded`` is the remote name to keep
        in the link after the apply (the one both sides agree on, or the old one on a conflict).
    """
    if not link or info is None:
        return None, None, info.name if info else ""
    base = link.get("remote_name") or None
    prefix = f"ActiveLabel {project.id} - "
    styled = (base if base is not None else info.name).startswith(prefix)
    mine = prefix + project.name if styled else project.name
    if info.name == mine:
        return None, None, info.name
    local_base = link.get("local_name")  # the name here when the link was made or last compared (#695)
    here = project.name != local_base if local_base is not None else base is not None and mine != base
    there = base is not None and info.name != base
    if local_base is not None and not here and not there and direction == BOTH:
        return None, None, str(base)  # a name typed at the import stays here: nothing to offer
    if direction == PULL_ONLY or (direction == BOTH and there and not here):
        new = info.name.removeprefix(prefix) if info.name.startswith(prefix) else info.name
        if new == project.name:
            return None, None, info.name
        return {"old": project.name, "new": new, "direction": PULL_ONLY}, None, info.name
    if direction == PUSH_ONLY or not there:
        return {"old": info.name, "new": mine, "direction": PUSH_ONLY}, None, mine
    return None, {"local": mine, "remote": info.name}, str(base)


def _before_renames(labels: dict[str, list[Label]], renames: list[dict[str, str]]) -> dict[str, list[Label]]:
    """The labels read from the tool with the classes renamed there given their names here again.

    The review lists the renamed classes on their own line, so the labels of a renamed class are neither
    a new class nor an edited label in the comparison of the annotations (#519).

    Args:
        labels: The labels read from the tool, by image id.
        renames: ``[{"from": class here, "to": name there}]`` (:func:`renamed_classes`).

    Returns:
        ``labels`` itself when nothing was renamed, else a copy with the old names.
    """
    if not renames:
        return labels
    back = {r["to"].casefold(): r["from"] for r in renames}
    return {
        image_id: [replace(lb, label=back.get(lb.label.casefold(), lb.label)) for lb in items]
        for image_id, items in labels.items()
    }


def renamed_classes(
    project: Project, before: dict[str, str] | None, now: dict[str, str]
) -> list[dict[str, str]]:
    """Classes renamed in the tool since the last synchronisation, found by their id there.

    A class counts as renamed when the tool still has its id under another name (not only another case),
    the old name is a class of this project and the new one is not (else it would be two classes merged,
    which is left to the person).

    Args:
        project: The project (its classes).
        before: ``{class id: name}`` stored in the link at the last synchronisation, or None when unknown.
        now: ``{class id: name}`` as the tool has them now.

    Returns:
        ``[{"from": class here, "to": name there}]``, in the order of the project's classes.
    """
    mine = {c.casefold(): c for c in project.classes}
    out: list[dict[str, str]] = []
    for cid, old in (before or {}).items():
        new = now.get(cid)
        if new is None or new.casefold() == old.casefold():
            continue
        if old.casefold() in mine and new.casefold() not in mine:
            out.append({"from": mine[old.casefold()], "to": new})
    order = {c: n for n, c in enumerate(project.classes)}
    return sorted(out, key=lambda r: order[r["from"]])


def _rename_classes(store: ProjectStore, project_id: int, renames: list[dict[str, str]]) -> str:
    """Rename classes of the project, of every label of its ground truth (after a backup) and of its models.

    The saved models, training runs and pre-annotation runs follow the new name (see
    :mod:`activelabel.workspace.renames`).

    Args:
        store: The projects.
        project_id: The project.
        renames: ``[{"from": old name, "to": new name}]``.

    Returns:
        The name of the backup of ``annotations.json`` ("" when there was nothing to back up).
    """
    names = {r["from"]: r["to"] for r in renames}
    project_dir = store.dir(project_id)
    backup = ""
    with annotations_lock(project_dir):
        found = load_annotations(project_dir)
        if found is not None:
            backup = make_backup(project_dir, "rename")
            for labels in found.images.values():
                for lb in labels:
                    lb.label = names.get(lb.label, lb.label)
            found.classes = [names.get(c, c) for c in found.classes]
            save_annotations(project_dir, found)
        project = store.get(project_id)
        store.update(project_id, classes=[names.get(c, c) for c in project.classes])
        rename_classes(project_dir, names)  # models and runs keep class lists of their own
    return backup


def _plan_renames(
    scoped_tasks: list[ImageTask],
    mapping: dict[str, str],
    tmap: dict[str, Any],
    rtasks: list[RemoteTask],
    read: set[str] | None,
    direction: str,
) -> tuple[list[dict[str, Any]], dict[str, str], list[dict[str, Any]]]:
    """Compare the name of each linked task with its remote task (docs/TASKS.md).

    Like the rest of the synchronisation it is three-way, against the name recorded in the link at the
    last synchronisation: only here changed -> sent; only there changed -> pulled; both changed to
    different names -> kept as they are and reported. ``push`` always sends the local name, ``pull`` always
    takes the remote one.

    Args:
        scoped_tasks: The local tasks in scope.
        mapping: Local task id -> remote task id.
        tmap: The ``tasks`` of the link (the recorded ``name``).
        rtasks: The remote tasks.
        read: The remote tasks that are read (None: all).
        direction: ``both``, ``pull`` or ``push``.

    Returns:
        ``(renames, names, conflicts)``: ``renames`` is ``[{task, remote_task, old, new, direction}]``
        (``direction`` is ``push`` or ``pull``); ``names`` is ``{local task id: name to record in the
        link}`` for the tasks whose names agree after the apply; ``conflicts`` is ``[{task, remote_task,
        local, remote}]`` for the tasks renamed on both sides.
    """
    by_id = {rt.id: rt for rt in rtasks}
    renames: list[dict[str, Any]] = []
    names: dict[str, str] = {}
    conflicts: list[dict[str, Any]] = []
    for t in scoped_tasks:
        rid = mapping.get(str(t.id))
        rt = by_id.get(rid) if rid else None
        if rt is None or (read is not None and rt.id not in read):
            continue
        if rt.name == t.name:
            names[str(t.id)] = t.name
            continue
        base = (tmap.get(str(t.id)) or {}).get("name")
        here, there = t.name != base and base is not None, rt.name != base and base is not None
        if direction == PULL_ONLY or (direction == BOTH and there and not here):
            way, old, new = PULL_ONLY, t.name, rt.name
        elif direction == PUSH_ONLY or not there:
            way, old, new = PUSH_ONLY, rt.name, t.name
        else:
            conflicts.append({"task": t.id, "remote_task": rt.id, "local": t.name, "remote": rt.name})
            continue
        renames.append({"task": t.id, "remote_task": rt.id, "old": old, "new": new, "direction": way})
        names[str(t.id)] = new
    return renames, names, conflicts


def _apply_renames(
    tstore: TaskStore,
    remote: RemoteProject,
    settings: ToolSettings,
    plan: dict[str, Any],
    tmap: dict[str, Any],
    warnings: list[str],
) -> int:
    """Carry out the planned task renames; one that fails is a warning and keeps its old recorded name.

    Args:
        tstore: The tasks of the project.
        remote: The tool's remote adapter.
        settings: Login of the tool.
        plan: The saved plan (``tasks_rename``, ``tasks_names``, ``tasks_rename_conflicts``).
        tmap: The ``tasks`` of the new link; receives the recorded names.
        warnings: Receives the readable warnings.

    Returns:
        The number of tasks renamed (here or in the tool).
    """
    failed: set[str] = set()
    done = 0
    for spec in plan.get("tasks_rename") or []:
        try:
            if spec["direction"] == PUSH_ONLY:
                remote.rename_task(settings, str(spec["remote_task"]), str(spec["new"]))
            else:
                tstore.rename(int(spec["task"]), str(spec["new"]))
            done += 1
        except (ToolError, ValueError, KeyError) as err:  # CodedError and TaskNotFound are among these
            failed.add(str(spec["task"]))
            warnings.append(f"The task '{spec['old']}' could not be renamed to '{spec['new']}': {err}")
    for conflict in plan.get("tasks_rename_conflicts") or []:
        warnings.append(
            f"The task '{conflict['local']}' was renamed here and in the tool ('{conflict['remote']}'): "
            "both names are kept."
        )
    for tid, name in (plan.get("tasks_names") or {}).items():
        if tid in tmap and tid not in failed:
            tmap[tid] = {**tmap[tid], "name": name}
    return done


def _apply_project_rename(
    store: ProjectStore,
    project_id: int,
    remote: RemoteProject,
    settings: ToolSettings,
    plan: dict[str, Any],
    rid: str,
    warnings: list[str],
) -> tuple[str, bool]:
    """Carry out the planned rename of the project, in the tool or here; a failure is a warning.

    Args:
        store: The projects.
        project_id: The project.
        remote: The tool's remote adapter.
        settings: Login of the tool.
        plan: The saved plan (``project_rename``, ``project_rename_conflict``, ``project_name``).
        rid: Id of the remote project.
        warnings: Receives the readable warnings.

    Returns:
        ``(recorded, renamed)``: the remote name to record in the link (empty when the plan does not
        compare names: a task or job scope, or a project created now) and whether a rename was done.
    """
    recorded = str(plan.get("project_name") or "")
    spec = plan.get("project_rename")
    renamed = False
    if spec:
        try:
            if spec["direction"] == PUSH_ONLY:
                remote.rename_project(settings, rid, str(spec["new"]))
            else:
                store.update(project_id, name=str(spec["new"]))
            renamed = True
        except (ToolError, ValueError, KeyError) as err:  # CodedError and ProjectNotFound are among these
            warnings.append(f"The project could not be renamed to '{spec['new']}': {err}")
            recorded = str(spec["old"] if spec["direction"] == PUSH_ONLY else plan["remote"]["name"])
    conflict = plan.get("project_rename_conflict")
    if conflict:
        warnings.append(
            f"The project was renamed here ('{conflict['local']}') and in the tool ('{conflict['remote']}'): "
            "both names are kept."
        )
    return recorded, renamed
