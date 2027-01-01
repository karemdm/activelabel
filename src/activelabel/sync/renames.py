"""Renaming: a project or class renamed on one side is renamed on the other, as part of a plan."""

from __future__ import annotations

from dataclasses import replace
from typing import Any

from activelabel.labels.model import Label
from activelabel.sync.constants import BOTH, PULL_ONLY, PUSH_ONLY
from activelabel.sync.contract import ToolError, ToolSettings
from activelabel.sync.remote import RemoteInfo, RemoteProject, RemoteTask
from activelabel.workspace.projects import Project, ProjectStore
from activelabel.workspace.tasks_store import ImageTask, TaskStore


def plan_project_rename(
    project: Project, link: dict[str, Any] | None, info: RemoteInfo | None, direction: str
) -> tuple[dict[str, str] | None, dict[str, str] | None, str]:
    """Compare the name of the project with its remote project (docs/SYNC.md, *Synchronize*).

    Three-way against the remote name recorded in the link at the last synchronization: only here changed
    -> sent; only there changed -> taken; both changed to different names -> kept and reported. ``push``
    sends the local name only when it was renamed here since the link (names that differ from the start
    are left as they are), ``pull`` always takes the remote one. A project made here is called
    ``ActiveLabel <id> - <name>`` in the tool; a project imported from it keeps the plain name there (the
    style is the one of the recorded remote name). A link also records the local name (``local_name``): a
    name typed in the import form differs from the remote one but is not a change made here, so it is
    not offered to the tool.

    Args:
        project: The project.
        link: The existing link, or None (nothing to compare before the first synchronization).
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
    if direction == PUSH_ONLY and not here:  # names that differ since the link are not a rename (#3941)
        return None, None, str(base) if base is not None else info.name
    if direction == PUSH_ONLY or not there:
        return {"old": info.name, "new": mine, "direction": PUSH_ONLY}, None, mine
    return None, {"local": mine, "remote": info.name}, str(base)


def before_renames(labels: dict[str, list[Label]], renames: list[dict[str, str]]) -> dict[str, list[Label]]:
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
    """Classes renamed in the tool since the last synchronization, found by their id there.

    A class counts as renamed when the tool still has its id under another name (not only another case),
    the old name is a class of this project and the new one is not (else it would be two classes merged,
    which is left to the person).

    Args:
        project: The project (its classes).
        before: ``{class id: name}`` stored in the link at the last synchronization, or None when unknown.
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


def plan_renames(
    scoped_tasks: list[ImageTask],
    mapping: dict[str, str],
    tmap: dict[str, Any],
    rtasks: list[RemoteTask],
    read: set[str] | None,
    direction: str,
) -> tuple[list[dict[str, Any]], dict[str, str], list[dict[str, Any]]]:
    """Compare the name of each linked task with its remote task (docs/TASKS.md).

    Like the rest of the synchronization it is three-way, against the name recorded in the link at the
    last synchronization: only here changed -> sent; only there changed -> pulled; both changed to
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


def still_planned(spec: dict[str, Any], here: str | None, there: str | None) -> bool:
    """Whether a planned rename still holds: both names are still the ones the comparison saw.

    A name renamed again on either side after the comparison is not overwritten by the plan's (#4323).

    Args:
        spec: The planned rename (``old``, ``new``, ``direction``).
        here: The local name now (None when it is gone: the rename fails on its own).
        there: The remote name now (None when it is gone or unknown).

    Returns:
        True when the rename can be carried out.
    """
    mine, theirs = (
        (spec["new"], spec["old"]) if spec["direction"] == PUSH_ONLY else (spec["old"], spec["new"])
    )
    return (here is None or here == mine) and (there is None or there == theirs)


def project_rename_holds(
    spec: dict[str, Any], seen_there: str, project_id: int, here: str, there: str
) -> bool:
    """Whether the planned rename of the project still holds: both names are still the ones compared.

    The remote name of a project made here carries the ``ActiveLabel <id> - `` prefix; the local one never
    does (see :func:`plan_project_rename`).

    Args:
        spec: The planned rename (``old``, ``new``, ``direction``).
        seen_there: The remote name when the plan was made.
        project_id: The project.
        here: The local name now.
        there: The remote name now.

    Returns:
        True when the rename can be carried out.
    """
    if there != seen_there:
        return False
    if spec["direction"] == PUSH_ONLY:
        return spec["new"] in (here, f"ActiveLabel {project_id} - {here}")
    return here == spec["old"]


def apply_renames(
    tstore: TaskStore,
    remote: RemoteProject,
    settings: ToolSettings,
    plan: dict[str, Any],
    rid: str,
    tmap: dict[str, Any],
    warnings: list[str],
) -> int:
    """Carry out the planned task renames; one that fails or no longer holds is a warning, its name kept.

    Args:
        tstore: The tasks of the project.
        remote: The tool's remote adapter.
        settings: Login of the tool.
        plan: The saved plan (``tasks_rename``, ``tasks_names``, ``tasks_rename_conflicts``).
        rid: Id of the remote project.
        tmap: The ``tasks`` of the new link; receives the recorded names.
        warnings: Receives the readable warnings.

    Returns:
        The number of tasks renamed (here or in the tool).
    """
    failed: set[str] = set()
    done = 0
    planned = plan.get("tasks_rename") or []
    here = {str(t.id): t.name for t in tstore.load()} if planned else {}
    there = {str(rt.id): rt.name for rt in remote.tasks(settings, rid)} if planned else {}
    for spec in planned:
        if not still_planned(spec, here.get(str(spec["task"])), there.get(str(spec["remote_task"]))):
            failed.add(str(spec["task"]))
            warnings.append(
                f"The task '{spec['old']}' was not renamed to '{spec['new']}': it was renamed again after "
                "the comparison. Synchronize again."
            )
            continue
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


def apply_project_rename(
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
        plan: The saved plan (``project_rename``, ``project_rename_conflict``, ``project_name``), with
            ``rename_project`` False when the rename was refused in the review.
        rid: Id of the remote project.
        warnings: Receives the readable warnings.

    Returns:
        ``(recorded, renamed)``: the remote name to record in the link (empty when the plan does not
        compare names: a task or job scope, or a project created now) and whether a rename was done.
    """
    recorded = str(plan.get("project_name") or "")
    spec = plan.get("project_rename")
    renamed = False
    if spec and plan.get("rename_project") is False:  # refused in the review: both names stay (#3941)
        return str(spec["old"] if spec["direction"] == PUSH_ONLY else plan["remote"]["name"]), False
    if spec and not project_rename_holds(
        spec,
        str(plan["remote"]["name"]),
        project_id,
        store.get(project_id).name,
        remote.get(settings, rid).name,
    ):
        warnings.append(
            f"The project was not renamed to '{spec['new']}': it was renamed again after the comparison. "
            "Synchronize again."
        )
        return str(spec["old"] if spec["direction"] == PUSH_ONLY else plan["remote"]["name"]), False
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
