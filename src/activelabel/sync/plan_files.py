"""The saved plans of a project: their folder and files, read, discarded and pruned."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from activelabel.core.storage import read_json
from activelabel.sync.constants import _PLAN_ID, KEEP_PLANS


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
