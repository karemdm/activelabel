"""What a plan reads before comparing: the scope, the remote project, its tasks and the items of the scope."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from activelabel.annotations import links
from activelabel.sync.constants import SCOPES, SyncError
from activelabel.sync.contract import ToolSettings
from activelabel.sync.cvat.http import RemoteNotFound
from activelabel.sync.remote import RemoteInfo, RemoteItem, RemoteProject
from activelabel.sync.remote_import import key_task
from activelabel.sync.renames import renamed_classes
from activelabel.workspace.projects import Project
from activelabel.workspace.tasks_store import ImageTask
from activelabel.workspace.tasks_store import jobs as task_jobs


def remote_name(project: Project) -> str:
    """Name the annotation tools give the remote project of a project.

    Args:
        project: The project.

    Returns:
        ``ActiveLabel <id> - <name>``.
    """
    return f"ActiveLabel {project.id} - {project.name}"


# -- plan -----------------------------------------------------------------------
def _find_remote(
    remote: RemoteProject,
    settings: ToolSettings,
    project: Project,
    link: dict[str, Any] | None,
    remote_id: str | None,
    create: bool,
) -> RemoteInfo | None:
    """The remote project to synchronize with: the linked one, the given one, or the one found by name.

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
        SyncError: there is no remote project and ``create`` is not set, or the link names a project of
            another server than the one set up (``link_other_server``).
        RemoteNotFound: the linked remote project was deleted in the tool (code ``remote_gone``).
    """
    if link:
        if not links.on_server(link, settings.url):
            raise SyncError(
                "This project is linked to a project of another CVAT server: use Unlink, then compare again.",
                "link_other_server",
            )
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
            "There is no remote project to synchronize with. Send the images first.", "sync_no_remote"
        )
    return info


def scope_tasks(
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
            found = {key_task(link_items[i]["key"]) for i in t.images if (link_items.get(i) or {}).get("key")}
            if len(found) == 1:
                out[str(t.id)] = found.pop()
    return out


@dataclass
class Request:
    """What a plan was asked for (see :func:`make_plan`)."""

    scope: str
    task_id: int | None
    job: int | None
    direction: str
    create: bool = False
    remote_id: str | None = None
    remote_tasks: list[str] | None = None
    #: remote tasks half made by a run that stopped: not tasks added in the tool (#4521)
    half_made: set[str] = field(default_factory=set)


@dataclass
class Seen:
    """What was read for a plan: the link, the remote project with its tasks, and the items of the scope."""

    link: dict[str, Any] | None
    info: RemoteInfo | None
    rtasks: list[Any]
    renames: list[dict[str, str]]
    mapping: dict[str, str]  # local task id -> remote task id
    read: set[str] | None  # the remote tasks read (None: all of them)
    items: list[RemoteItem]
    kept_remote: set[str]  # tasks deleted here that the person chose to keep in the tool
    classes_new: list[str]  # classes of the project the remote project has no label for (#3937)
    #: tasks half made by a run that stopped, which the apply deletes: ``[{remote_task, name}]`` (#4609)
    half_made: list[dict[str, str]] = field(default_factory=list)

    @property
    def link_items(self) -> dict[str, dict[str, Any]]:
        """The ``items`` of the link (image id -> entry).

        Returns:
            The entries of the link by image id (empty without a link).
        """
        return (self.link or {}).get("items", {})

    @property
    def tmap(self) -> dict[str, Any]:
        """The ``tasks`` of the link (local task id -> entry).

        Returns:
            The entries of the link by local task id (empty without a link).
        """
        return (self.link or {}).get("tasks", {})

    @property
    def rtask_ids(self) -> set[str]:
        """The ids of the tasks the tool has.

        Returns:
            The ids of the tasks the tool has.
        """
        return {rt.id for rt in self.rtasks}


def _tasks_to_read(
    req: Request,
    scoped_tasks: list[ImageTask],
    scope_ids: list[str],
    mapping: dict[str, str],
    link_items: dict[str, dict[str, Any]],
    rtask_ids: set[str],
) -> set[str] | None:
    """The remote tasks to read: all of them for the project, else the ones of the scope.

    Args:
        req: What the plan was asked for.
        scoped_tasks: The local tasks of the scope.
        scope_ids: The images of the scope.
        mapping: Local task id -> remote task id.
        link_items: The ``items`` of the link.
        rtask_ids: The ids of the tasks the tool has.

    Returns:
        The remote task ids, or None for every task.
    """
    if req.scope != "project":
        read = {mapping[str(t.id)] for t in scoped_tasks if str(t.id) in mapping}
        read |= {key_task(link_items[i]["key"]) for i in scope_ids if (link_items.get(i) or {}).get("key")}
        return read & rtask_ids
    if req.remote_tasks is not None:
        return {str(t) for t in req.remote_tasks} & rtask_ids
    return None


def read_remote(
    remote: RemoteProject,
    settings: ToolSettings,
    project: Project,
    link: dict[str, Any] | None,
    req: Request,
    tasks: tuple[list[ImageTask], list[ImageTask], list[str]],
) -> Seen:
    """Read the remote project, its tasks and the items of the scope.

    Args:
        remote: The tool's remote adapter.
        settings: Login of the tool.
        project: The project.
        link: The link with the tool, or None.
        req: What the plan was asked for.
        tasks: Every local task, the tasks of the scope and the images of the scope.

    Returns:
        What was read.
    """
    local_tasks, scoped_tasks, scope_ids = tasks
    link_items: dict[str, dict[str, Any]] = (link or {}).get("items", {})
    tmap: dict[str, Any] = (link or {}).get("tasks", {})
    info = _find_remote(remote, settings, project, link, req.remote_id, req.create)
    every = remote.tasks(settings, info.id) if info else []
    rtasks = [rt for rt in every if rt.id not in req.half_made]
    half_made = [{"remote_task": rt.id, "name": rt.name} for rt in every if rt.id in req.half_made]
    have = remote.classes(settings, info.id) if info else {}
    renames = renamed_classes(project, link.get("classes"), have) if link and info else []
    rtask_ids = {rt.id for rt in rtasks}
    mapping = _task_mapping(local_tasks, tmap, link_items)
    read = _tasks_to_read(req, scoped_tasks, scope_ids, mapping, link_items, rtask_ids)
    if read is None and req.half_made:  # a half-made task has no data to read
        read = set(rtask_ids)
    items: list[RemoteItem] = []
    if info is not None and (read is None or read):
        items = remote.items(settings, info.id, project.task, sorted(read) if read is not None else None)
    # tasks deleted here that the person chose to keep in the tool: left alone, not offered again (#684)
    kept_remote = {str((m or {}).get("remote_task")) for m in tmap.values() if (m or {}).get("kept_remote")}
    items = [it for it in items if key_task(it.key) not in kept_remote]
    new_classes = missing_classes(project, have, renames) if info else []
    return Seen(link, info, rtasks, renames, mapping, read, items, kept_remote, new_classes, half_made)


def missing_classes(project: Project, have: dict[str, str], renames: list[dict[str, str]]) -> list[str]:
    """The classes of the project the remote project has no label for (compared ignoring case).

    Sending anything to the tool creates them there first (``ensure_classes``), so the review lists them.
    A class renamed in the tool is renamed here first, so it is not among them.

    Args:
        project: The project (its classes).
        have: ``{class id: name}`` of the remote project.
        renames: The classes renamed in the tool (``[{from, to}]``).

    Returns:
        The missing classes, in the order of the project.
    """
    names = {n.casefold() for n in have.values()} | {r["from"].casefold() for r in renames}
    return [c for c in project.classes if c.casefold() not in names]


def scoped_known_tasks(
    seen: Seen, scoped_tasks: list[ImageTask], scope_ids: list[str], scope: str
) -> tuple[set[str], set[str]]:
    """The remote tasks whose images are compared, and those the link knows but the tool no longer has.

    The images of a task deleted in the tool count as removed there (for the tasks of the scope).

    Args:
        seen: What was read.
        scoped_tasks: The local tasks of the scope.
        scope_ids: The images of the scope.
        scope: ``project``, ``task`` or ``job``.

    Returns:
        ``(known, gone)``.
    """
    known = set(seen.rtask_ids if seen.read is None else seen.read)
    if seen.info is None:
        return known, set()
    link_items, scoped = seen.link_items, {str(t.id) for t in scoped_tasks}
    linked = {
        str((m or {}).get("remote_task"))
        for tid, m in seen.tmap.items()
        if scope == "project" or tid in scoped
    }
    linked |= {key_task(link_items[i]["key"]) for i in scope_ids if (link_items.get(i) or {}).get("key")}
    if scope == "project":
        linked |= {key_task(e["key"]) for e in link_items.values() if e.get("key")}
    gone = linked - seen.rtask_ids - {"None", ""}
    return known | gone, gone
