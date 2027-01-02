"""The confidence summary of each image of a pre-annotation run (read by the active learning ranking).

Kept in ``<project>/preannotations/p<number>.signals.json``, next to the run's log, with each chunk of
labels the run writes (:mod:`activelabel.preannotate.chunks`), so a run that dies keeps those of the chunks it
wrote (#4523)::

    {"kind": "classification", "threshold": 0.5,
     "images": {"<image id>": {"p1": 0.61, "p2": 0.3, "entropy": 0.7}}}

A run made before the summaries existed has no file: it has to run again to rank its images. A stopped run
that is continued (#3560) adds the summaries of the images it reaches to those it kept before.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from activelabel.core.storage import DamagedFile, read_json, write_json

FOLDER = "preannotations"


def path(project_dir: Path, number: int) -> Path:
    """The file of the summaries of one run.

    Args:
        project_dir: Folder of the project.
        number: Number of the pre-annotation run.

    Returns:
        Its path (it may not exist).
    """
    return project_dir / FOLDER / f"p{number}.signals.json"


def save(project_dir: Path, number: int, kind: str, threshold: float | None, images: dict[str, Any]) -> None:
    """Keep the summaries of a run, added to those an earlier attempt of the same run kept.

    Nothing is written when no image has one.

    Args:
        project_dir: Folder of the project.
        number: Number of the pre-annotation run.
        kind: Kind of the model (``classification``, ``detection``...).
        threshold: Minimum confidence of the run (None for a model without one).
        images: Image id -> its summary.
    """
    if not images:
        return
    target = path(project_dir, number)
    before = load(project_dir, number) if target.exists() else None
    kept = before["images"] if before and before.get("kind") == kind else {}
    target.parent.mkdir(parents=True, exist_ok=True)
    write_json(target, {"kind": kind, "threshold": threshold, "images": {**kept, **images}}, indent=None)


def load(project_dir: Path, number: int) -> dict[str, Any] | None:
    """The summaries of a run.

    Args:
        project_dir: Folder of the project.
        number: Number of the pre-annotation run.

    Returns:
        ``{"kind", "threshold", "images"}``, or None when the run kept none (or its file is damaged: the run
        then has to run again, like one made before the summaries existed).
    """
    try:
        data = read_json(path(project_dir, number))
    except DamagedFile:
        return None
    return data if isinstance(data, dict) and isinstance(data.get("images"), dict) else None
