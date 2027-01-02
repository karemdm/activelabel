"""Remote tasks being created and not linked yet (``<project>/sync_pending.json``).

A task is created in the tool first and filled after (its images can take minutes to upload). Its id is
written here as soon as the tool gives it, and taken out once the link knows the task. When the process
stops in between (the app is closed, the computer goes off), the id stays: the next comparison leaves
that task out (it is not a task added in the tool) and the next apply deletes it there, so the task of
the project is sent again whole and the tool never keeps a half-made copy (#4521).
"""

from __future__ import annotations

import logging
import threading
from collections.abc import Iterable
from pathlib import Path
from typing import Any

from activelabel.core.storage import read_json, write_json
from activelabel.sync.contract import ToolError, ToolSettings
from activelabel.sync.remote import RemoteProject

PENDING_FILE = "sync_pending.json"

_lock = threading.Lock()
log = logging.getLogger(__name__)


def _file(project_dir: Path) -> Path:
    """The file of the tasks being created.

    Args:
        project_dir: Folder of the project.

    Returns:
        ``<project_dir>/sync_pending.json``.
    """
    return project_dir / PENDING_FILE


def _load(project_dir: Path) -> dict[str, list[dict[str, str]]]:
    """Every pending task by tool.

    Args:
        project_dir: Folder of the project.

    Returns:
        ``{tool: [{"remote": remote project id, "task": remote task id}]}``.
    """
    data = read_json(_file(project_dir), {})
    if not isinstance(data, dict):
        return {}
    return {k: [e for e in v if isinstance(e, dict)] for k, v in data.items() if isinstance(v, list)}


def pending(project_dir: Path, tool: str, remote_id: str | None = None) -> list[str]:
    """The remote tasks created and not linked yet.

    Args:
        project_dir: Folder of the project.
        tool: ``cvat``.
        remote_id: Only the tasks of this remote project; None for all of them.

    Returns:
        The remote task ids, oldest first.
    """
    return [
        str(e.get("task"))
        for e in _load(project_dir).get(tool, [])
        if remote_id is None or str(e.get("remote")) == str(remote_id)
    ]


def mark(project_dir: Path, tool: str, remote_id: str, task_id: str) -> None:
    """Write down a remote task just created, before its images are sent.

    Args:
        project_dir: Folder of the project.
        tool: ``cvat``.
        remote_id: The remote project id.
        task_id: The remote task id.
    """
    with _lock:
        data = _load(project_dir)
        entries = data.setdefault(tool, [])
        if not any(str(e.get("task")) == str(task_id) for e in entries):
            entries.append({"remote": str(remote_id), "task": str(task_id)})
        write_json(_file(project_dir), data)


def settle(project_dir: Path, tool: str, task_ids: Iterable[str]) -> None:
    """Take out the remote tasks the link now knows (or that are gone from the tool).

    Args:
        project_dir: Folder of the project.
        tool: ``cvat``.
        task_ids: The remote task ids.
    """
    done = {str(t) for t in task_ids}
    with _lock:
        data = _load(project_dir)
        entries = data.get(tool, [])
        kept = [e for e in entries if str(e.get("task")) not in done]
        if len(kept) == len(entries):
            return
        if kept:
            data[tool] = kept
        else:
            data.pop(tool, None)
        if data:
            write_json(_file(project_dir), data)
        else:
            _file(project_dir).unlink(missing_ok=True)


def linked_tasks(link: dict[str, Any] | None) -> set[str]:
    """The remote tasks a link knows: its tasks and the tasks of its items' keys.

    Args:
        link: The link with the tool, or None.

    Returns:
        The remote task ids.
    """
    tasks = {str((m or {}).get("remote_task")) for m in ((link or {}).get("tasks") or {}).values()}
    keys = {str(e.get("key")) for e in ((link or {}).get("items") or {}).values() if isinstance(e, dict)}
    return tasks | {k.partition(":")[0] for k in keys if k}


def orphans(project_dir: Path, tool: str, link: dict[str, Any] | None) -> set[str]:
    """The remote tasks created by a run that stopped before linking them.

    Args:
        project_dir: Folder of the project.
        tool: ``cvat``.
        link: The link with the tool, or None.

    Returns:
        The remote task ids pending and unknown to the link.
    """
    return set(pending(project_dir, tool)) - linked_tasks(link)


def discard_orphans(
    project_dir: Path,
    tool: str,
    remote: RemoteProject,
    settings: ToolSettings,
    remote_id: str,
    link: dict[str, Any] | None,
    warnings: list[str],
) -> int:
    """Delete in the tool the half-made tasks of a run that stopped, and forget them.

    Only a task of this remote project that the link does not know is deleted; a pending task the link
    knows (the run stopped just after linking it) or that the tool no longer has is only forgotten. A task
    the tool refuses to delete stays pending (the next apply tries again) and is told in ``warnings`` (#4609).

    Args:
        project_dir: Folder of the project.
        tool: ``cvat``.
        remote: The tool's remote adapter.
        settings: Login of the tool.
        remote_id: The remote project id.
        link: The link with the tool, or None.
        warnings: What went wrong, for the person (appended to).

    Returns:
        How many tasks were deleted in the tool.
    """
    mine = pending(project_dir, tool, remote_id)
    if not mine:
        return 0
    linked = linked_tasks(link)
    there = {rt.id: rt.name for rt in remote.tasks(settings, remote_id)}
    deleted = 0
    for task_id in mine:
        if task_id in there and task_id not in linked:
            try:
                remote.delete_task(settings, task_id)
            except ToolError as err:
                log.warning("the half-made task %s could not be deleted: %s", task_id, err)
                warnings.append(
                    f"The half-made task '{there[task_id] or task_id}' was not deleted in the tool: {err}"
                )
                continue
            log.info("deleted the half-made task %s of an interrupted synchronization", task_id)
            deleted += 1
        settle(project_dir, tool, [task_id])
    return deleted
