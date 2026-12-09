"""The words of a sync plan (actions, scopes, directions, choices), its errors and how a choice resolves."""

from __future__ import annotations

import logging
import re

from activelabel.annotate.base import ToolError

log = logging.getLogger(__name__)
PULL, PUSH, CONFLICT, SAME, ADD = "pull", "push", "conflict", "same", "add"
REMOVE_REMOTE, REMOVE_LOCAL = "remove_remote", "remove_local"  # image removed on the other side
RESTORE_REMOTE, RESTORE_LOCAL = "restore_remote", "restore_local"  # image restored on the other side
GONE = "gone"  # removed on both sides
ACTIONS = (PULL, PUSH, CONFLICT, SAME, ADD, REMOVE_REMOTE, REMOVE_LOCAL, RESTORE_REMOTE, RESTORE_LOCAL, GONE)
SCOPES = ("project", "task", "job")
BOTH, PULL_ONLY, PUSH_ONLY = "both", "pull", "push"  # direction of a synchronisation
DIRECTIONS = (BOTH, PULL_ONLY, PUSH_ONLY)
CHOICES = ("local", "remote")
MAX_EXAMPLES = 10
KEEP_PLANS = 10
_PLAN_ID = re.compile(r"^[0-9a-f]{6,32}$")
CHANGED_REMOTE = "The remote project changed since the comparison. Synchronise again."
CHANGED_LOCAL = "The project's annotations changed since the comparison. Synchronise again."
CHANGED_LINK = (
    "The link with the tool changed since the comparison (another synchronisation ran). Synchronise again."
)


class SyncError(ToolError):
    """A readable problem of the synchronisation."""


class RemoteChanged(SyncError):
    """The remote project (or the project) changed after the plan was made."""


# what a resolved conflict becomes: kind -> {choice: action}
RESOLVE = {
    "labels": {"local": PUSH, "remote": PULL},
    "removed_local": {"local": REMOVE_REMOTE, "remote": RESTORE_LOCAL},  # removed here, edited there
    "removed_remote": {"local": RESTORE_REMOTE, "remote": REMOVE_LOCAL},  # edited here, removed there
}
