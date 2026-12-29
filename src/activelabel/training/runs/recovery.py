"""Recovery at startup: queued work goes back in line, work left running is marked interrupted."""

from __future__ import annotations

import logging
from collections.abc import Callable, Mapping
from typing import Any

from activelabel.core.constants import FAILED, QUEUED, RUNNING
from activelabel.core.storage import now
from activelabel.jobs.jobs import Job
from activelabel.preannotate import run as preannotate
from activelabel.training.environment import orphans
from activelabel.training.environment.processes import ProcessRunner
from activelabel.training.environment.shell import remove_tree
from activelabel.training.models.store import ModelStore
from activelabel.training.runs.children import SKIPPED
from activelabel.training.runs.ranking import saved_key
from activelabel.training.runs.spec import QueueKey
from activelabel.training.runs.store import RunStore

LOG = logging.getLogger(__name__)
#: Function that queues again a saved job of the rest of the app (``analyze``, ``video_task``...).
Restorer = Callable[[dict[str, Any]], None]

RESTART_CODE = "server_restarted"  # error_code of a job a restart of the server interrupted


def _interrupted_child(child: dict[str, Any], finished: str) -> dict[str, Any]:
    """A child of a composite run as it is after a restart of the server.

    One that was running failed with ``server_restarted``; one still waiting never started (``skipped``).

    Args:
        child: the child as stored.
        finished: time of the recovery.

    Returns:
        The child, changed when it was queued or running.
    """
    if child.get("status") == RUNNING:
        return {
            **child,
            "status": FAILED,
            "error": "interrupted",
            "error_code": RESTART_CODE,
            "finished": finished,
        }
    if child.get("status") == QUEUED:
        return {**child, "status": SKIPPED}
    return child


class Recovery(ProcessRunner):
    """Puts back in line what was waiting and fails what was running at a stop (a base of the runner)."""

    _project_ids: Callable[[], list[int]]
    store: Callable[[int], RunStore]
    enqueue: Callable[[int, int], None]
    enqueue_preannotation: Callable[[int, int], None]
    _submit_export: Callable[[int, int, str], Any]

    def recover(self, others: Mapping[str, Restorer] | None = None) -> None:
        """At startup: what was waiting goes back in line in its old order; what was running was interrupted.

        The order is the one ``queue.json`` kept (:meth:`Scheduler.saved`), across projects and kinds of
        work; runs, pre-annotations and exports whose store says queued but that the file does not list (a
        lost file, an older version) follow, oldest first. Runs left running fail with ``interrupted`` and
        can be resumed (#321); pre-annotations and exports left running fail the same way and can be asked
        again. Workers still running after an abrupt stop of the server (a crash, a closed console) are
        stopped first, so a resumed run never shares its device with them (#812); then the temporary folders
        they left are removed (a folder whose worker could not be stopped is kept). A failing step is
        logged and skipped: it never stops the app from starting.

        Args:
            others: how to queue again the saved jobs of the rest of the app, by kind (``analyze``,
                ``video_task``...); saved jobs of other kinds are logged and listed as interrupted.
        """
        try:
            if self.tmp_root.exists():
                for leftover in list(self.tmp_root.iterdir()):
                    if orphans.free_folder(leftover):  # a worker left running by a crash is stopped first
                        remove_tree(leftover)
        except OSError:
            LOG.exception("Could not clean the temporary training folder")
        try:
            project_ids = list(self._project_ids())
        except Exception:  # noqa: BLE001 - startup must go on
            LOG.exception("Could not list the projects to recover")
            return
        pending: list[QueueKey] = []
        for project_id in project_ids:
            pending.extend(self._recover_tools(project_id))
        for project_id in project_ids:
            try:
                store = self.store(project_id)
                for number in store.numbers():  # oldest first
                    try:
                        pending.extend(self._recover_run(store, project_id, store.get(number)))
                    except Exception:  # noqa: BLE001 - one broken run must not stop the others
                        LOG.exception("Could not recover run %s of project %s", number, project_id)
            except Exception:  # noqa: BLE001
                LOG.exception("Could not recover the runs of project %s", project_id)
        restorers = dict(others or {})
        for entry in self._jobs.scheduler.saved():
            if entry.get("status") == RUNNING:
                self._record_interrupted(entry)
            if entry.get("status") != QUEUED:
                continue
            key = saved_key(entry)
            try:
                if key is not None and key in pending:
                    pending.remove(key)
                    self._requeue(key)
                elif key is None and str(entry.get("kind")) in restorers:
                    restorers[str(entry.get("kind"))](entry)
                elif key is None:
                    LOG.warning(
                        "Saved job %s (%s) cannot be queued again; listed as interrupted",
                        entry.get("id"),
                        entry.get("kind"),
                    )
                    self._jobs.scheduler.mark_interrupted(entry)
            except Exception:  # noqa: BLE001 - one job must not stop the others
                LOG.exception("Could not queue the saved job %s again", entry.get("id"))
        for key in pending:
            try:
                self._requeue(key)
            except Exception:  # noqa: BLE001
                LOG.exception("Could not queue %s again", key)

    def _record_interrupted(self, entry: dict[str, Any]) -> None:
        """Keep a job a stop of the server interrupted in the job history, as a failure (#3559).

        The Activity lists it with the others that failed, with its reason; a training is left out, its run
        is already failed in the project (:meth:`_recover_run`) and the Activity reads the runs.

        Args:
            entry: the saved job that was running (from :meth:`Scheduler.saved`).
        """
        history = self._jobs.history
        if history is None or entry.get("kind") == "training" or not entry.get("id"):
            return
        params = entry.get("params")
        try:
            history.record(
                Job(
                    id=str(entry["id"]),
                    project_id=int(entry.get("project_id") or 0),
                    kind=str(entry.get("kind") or ""),
                    status=FAILED,
                    device=str(entry.get("device") or "light"),
                    params=dict(params) if isinstance(params, dict) else {},
                    error="interrupted",
                    error_code=RESTART_CODE,
                    created=str(entry.get("created") or now()),
                    started=str(entry.get("started") or ""),
                    finished=now(),
                )
            )
        except (TypeError, ValueError):  # a damaged entry is only logged: the app must start
            LOG.exception("Could not record the interrupted job %s", entry.get("id"))

    def _requeue(self, key: QueueKey) -> None:
        """Queue again a run, pre-annotation or export its store says is queued.

        Args:
            key: ``(kind, project id, number, format)``.
        """
        kind, project_id, number, fmt = key
        if kind == "training":
            self.enqueue(project_id, number)
        elif kind == "preannotate":
            self.enqueue_preannotation(project_id, number)
        else:
            self._submit_export(project_id, number, fmt)

    def _recover_run(self, store: RunStore, project_id: int, run: dict[str, Any]) -> list[QueueKey]:
        """Fail a run left running (and its unfinished children); report a queued one to be queued again.

        Args:
            store: runs of the project.
            project_id: id of the project.
            run: the run as stored.

        Returns:
            ``[("training", project_id, number, "")]`` when the run was queued, otherwise an empty list.
        """
        number = run["number"]
        if run["status"] == RUNNING:
            fields: dict[str, Any] = {}
            if run.get("children"):  # a composite run: its unfinished children were interrupted too
                fields["children"] = [_interrupted_child(c, now()) for c in run["children"]]
                store.drop_checkpoints(number)  # it is never resumed: its checkpoints only take disk (#1934)
            store.update(
                number,
                status=FAILED,
                error="interrupted",
                error_code=RESTART_CODE,
                finished=now(),
                phase="",
                current=None,
                queue_position=None,
                **fields,
            )
        elif run["status"] == QUEUED:
            return [("training", project_id, number, "")]
        return []

    def _recover_tools(self, project_id: int) -> list[QueueKey]:
        """Pre-annotations and exports left running were interrupted; the queued ones are reported.

        Args:
            project_id: id of the project.

        Returns:
            The queued pre-annotations and exports, to be queued again (pre-annotations first, oldest first).
        """
        queued: list[QueueKey] = []
        try:
            pre = preannotate.PreannotationStore(self._project_dir(project_id))
            for run in sorted(pre.list(), key=lambda r: int(r["number"])):
                if run["status"] == RUNNING:
                    pre.update(
                        run["number"],
                        status=FAILED,
                        error="interrupted",
                        error_code=RESTART_CODE,
                        finished=now(),
                    )
                elif run["status"] == QUEUED:
                    queued.append(("preannotate", project_id, int(run["number"]), ""))
        except Exception:  # noqa: BLE001
            LOG.exception("Could not recover the pre-annotations of project %s", project_id)
        try:
            models = ModelStore(self._project_dir(project_id))
            for card in models.list():
                for fmt, export in (card.get("exports") or {}).items():
                    status = (export or {}).get("status")
                    if status == RUNNING:
                        models.set_export(
                            card["number"],
                            fmt,
                            status=FAILED,
                            error="interrupted",
                            error_code=RESTART_CODE,
                            finished=now(),
                        )
                    elif status == QUEUED:
                        queued.append(("export", project_id, int(card["number"]), str(fmt)))
        except Exception:  # noqa: BLE001
            LOG.exception("Could not recover the exports of project %s", project_id)
        return queued
