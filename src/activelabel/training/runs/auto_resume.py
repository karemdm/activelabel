"""Automatic resume after a restart (#3436): work a stop of the server cut goes on at the next start.

A single training goes on from its last checkpoint and a pre-annotation from the images it had not written.
The setting is kept in the ``settings.json`` of the workspace, under ``auto_resume``; it is on by default. A
run that a restart already resumed by itself is resumed again only when it moved on since then, so work that
stops the server each time it runs (a crash of the machine, of the driver) is left interrupted after one
attempt and can still be resumed by hand.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from activelabel.core.constants import DONE, QUEUED
from activelabel.core.storage import now, read_json, set_enabled_setting
from activelabel.training.runs.listing import duration_ms
from activelabel.training.runs.store import RunStore

SETTINGS_FILE = "settings.json"
KEY = "auto_resume"


def enabled(workspace: Path) -> bool:
    """Whether the work a restart cut goes on by itself.

    Args:
        workspace: The workspace folder.

    Returns:
        False only when the settings of the workspace turned it off (it is on by default).
    """
    data = read_json(workspace / SETTINGS_FILE, {})
    entry = data.get(KEY) if isinstance(data, dict) else None
    return not (isinstance(entry, dict) and entry.get("enabled") is False)


def set_enabled(workspace: Path, on: bool) -> None:
    """Turn the automatic resume on or off.

    Args:
        workspace: The workspace folder.
        on: The new setting.
    """
    set_enabled_setting(workspace, SETTINGS_FILE, KEY, on)


def moved_on(record: dict[str, Any], key: str, reached: int) -> bool:
    """Whether a run may be resumed by itself again: never was, or went further since the last time.

    Args:
        record: The run (training or pre-annotation) with its ``resumes``.
        key: The field of a resume that says where it went on from (``from_epoch`` or ``from``).
        reached: Where the run is now (its checkpoint epoch, or the images it wrote).

    Returns:
        True when the last automatic resume, if any, started before ``reached``.
    """
    autos = [r for r in record.get("resumes") or [] if isinstance(r, dict) and r.get("auto")]
    return not autos or int(autos[-1].get(key) or 0) < reached


def restart_note(record: dict[str, Any]) -> dict[str, str]:
    """The note a job carries when a restart resumed its run by itself, so the Activity says so (#3436).

    Args:
        record: The run (training or pre-annotation) with its ``resumes``.

    Returns:
        ``{"resumed": "restart"}`` when its last resume was automatic, otherwise an empty dict.
    """
    resumes = record.get("resumes") or []
    last = resumes[-1] if resumes else None
    return {"resumed": "restart"} if isinstance(last, dict) and last.get("auto") else {}


def composite_reached(run: dict[str, Any]) -> int:
    """How far a grid, all-folds or replica run went: the epochs its children trained and kept (#3436).

    Args:
        run: The run with its ``children``.

    Returns:
        The epochs of its finished children plus those the checkpoints of the others hold.
    """
    total = 0
    for child in run.get("children") or []:
        field = "epoch" if child.get("status") == DONE else "checkpoint_epoch"
        total += int(child.get(field) or 0)
    return total


def queue_resume(
    store: RunStore, number: int, kept: bool, auto: bool = False, reached: int | None = None
) -> None:
    """Put a stopped training back in the queue, to go on in the same run.

    Args:
        store: The runs of the project.
        number: The number of the run.
        kept: Whether it goes on from its checkpoint (False: it starts again, paused before its first epoch).
        auto: Whether a restart of the server resumed it by itself (said in its ``resumes``).
        reached: Where it goes on from, kept in its ``resumes`` (by default its checkpoint epoch; a run with
            children gives :func:`composite_reached`).
    """
    run = store.get(number)
    start = run.get("checkpoint_epoch") if reached is None else reached
    entry: dict[str, Any] = {"at": now(), "from_epoch": start}
    if auto:
        entry["auto"] = True
    store.update(
        number,
        status=QUEUED,
        resume=kept,
        paused=False,
        resumes=[*(run.get("resumes") or []), entry],
        trained_before_ms=duration_ms(run) or 0,  # the part trained so far stays in its duration (#3643)
        first_started=run.get("first_started") or run.get("started"),  # when the training began (#4616)
        error="",
        error_code="",
        error_params={},
        started=None,  # set again when it trains: a wait in the queue or an install is not training (#4525)
        finished=None,
        phase="",
        current=None,
        queue_position=None,
    )
