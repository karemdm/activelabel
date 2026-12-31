"""The longest a model process may run before it is stopped (#4057), as in Continuous Learning.

The limit, in minutes (0 for none, the default), is kept in the settings of the workspace (``settings.json``,
under ``job_limit``). It applies to the jobs of the device lanes (trainings, pre-annotations, curation
analyses, exports...), never to the light ones (import, sync...): :class:`~activelabel.jobs.jobs.Progress`
raises :class:`TimeLimitReached` at its next check past the limit, and the job ends failed with the reason.
"""

from __future__ import annotations

from pathlib import Path

from activelabel.core.errors import CodedError
from activelabel.core.storage import DamagedFile, read_json_object, update_json_object

SETTINGS_FILE = "settings.json"
KEY = "job_limit"
#: The highest limit that can be set: one week.
MAX_MINUTES = 10080
#: The code of the failure of a job stopped by the limit (``error.job_time_limit`` in the interface).
CODE = "job_time_limit"


class TimeLimitReached(CodedError):
    """A job ran longer than the limit of the settings and was stopped."""

    def __init__(self, minutes: int) -> None:
        """Build the failure.

        Args:
            minutes: the limit the job passed.
        """
        super().__init__(
            CODE, f"The process ran longer than the limit of {minutes} min and was stopped.", minutes=minutes
        )


def no_limit() -> int:
    """The limit of a queue that has no settings: none.

    Returns:
        0.
    """
    return 0


def minutes(workspace: Path) -> int:
    """The limit set in the settings of the workspace.

    Args:
        workspace: the workspace folder.

    Returns:
        The minutes, from 0 (no limit) to :data:`MAX_MINUTES`; 0 when the file is missing or damaged.
    """
    try:
        entry = read_json_object(workspace / SETTINGS_FILE).get(KEY)
    except DamagedFile:
        return 0
    value = entry.get("minutes") if isinstance(entry, dict) else None
    if isinstance(value, bool) or not isinstance(value, int):
        return 0
    return min(max(value, 0), MAX_MINUTES)


def set_minutes(workspace: Path, value: int) -> int:
    """Keep a new limit in the settings of the workspace, leaving the other settings as they are.

    Args:
        workspace: the workspace folder.
        value: the minutes, from 0 (no limit) to :data:`MAX_MINUTES`.

    Returns:
        The limit kept.

    Raises:
        ValueError: when ``value`` is out of range; nothing is written.
    """
    if not 0 <= value <= MAX_MINUTES:
        raise ValueError(f"job limit: {value}")
    update_json_object(workspace / SETTINGS_FILE, lambda data: {**data, KEY: {"minutes": value}})
    return value
