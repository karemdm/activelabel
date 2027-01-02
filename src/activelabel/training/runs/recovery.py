"""Recovery at startup: queued work goes back in line, work left running is marked interrupted."""

from __future__ import annotations

import logging
from collections.abc import Callable, Mapping
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from activelabel.core.constants import FAILED, QUEUED, RUNNING
from activelabel.core.storage import RUN_LOG_FILE, now
from activelabel.datasets.store import DatasetStore
from activelabel.jobs.jobs import Job
from activelabel.preannotate import resume as preannotate_resume
from activelabel.preannotate import run as preannotate
from activelabel.training.environment import orphans
from activelabel.training.environment.processes import ProcessRunner, RunnerError
from activelabel.training.environment.shell import remove_tree
from activelabel.training.models.store import ModelStore
from activelabel.training.runs.auto_resume import composite_reached, moved_on, queue_resume
from activelabel.training.runs.children import SKIPPED
from activelabel.training.runs.ranking import saved_key
from activelabel.training.runs.spec import QueueKey, check_resume
from activelabel.training.runs.store import RunStore

LOG = logging.getLogger(__name__)
#: Function that queues again a saved job of the rest of the app (``analyze``, ``video_task``...).
Restorer = Callable[[dict[str, Any]], None]

RESTART_CODE = "server_restarted"  # error_code of a job a restart of the server interrupted


def last_written(folder: Path) -> str:
    """The time a run last wrote its status or its log: when a stop of the server cut it (#4525).

    The same rule as ``written_at`` of the Continuous Learning app (``core/restart.py``): a run cut by a
    server that stayed down for days did not train for those days.

    Args:
        folder: the run's folder.

    Returns:
        UTC time in ISO 8601, to the second, as :func:`~activelabel.core.storage.now` writes it; now when
        neither file can be read.
    """
    times = []
    for name in ("run.json", RUN_LOG_FILE):
        try:
            times.append((folder / name).stat().st_mtime)
        except OSError:
            continue
    if not times:
        return now()
    return datetime.fromtimestamp(max(times), UTC).isoformat(timespec="seconds")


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

    def recover(self, others: Mapping[str, Restorer] | None = None, auto: bool = False) -> None:
        """At startup: what was waiting goes back in line in its old order; what was running was interrupted.

        The order is the one ``queue.json`` kept (:meth:`Scheduler.saved`), across projects and kinds of
        work; runs, pre-annotations and exports whose store says queued but that the file does not list (a
        lost file, an older version) follow, oldest first. Runs left running fail with ``interrupted`` and
        can be resumed (#321); pre-annotations and exports left running fail the same way and can be asked
        again. Workers still running after an abrupt stop of the server (a crash, a closed console) are
        stopped first, so a resumed run never shares its device with them (#812); then the temporary folders
        they left are removed (a folder whose worker could not be stopped is kept). A failing step is
        logged and skipped: it never stops the app from starting.

        With ``auto`` (#3436), what was running goes on by itself, first in line as it was: a single run from
        its last checkpoint, a pre-annotation with the images it had not written, and the saved jobs the
        ``others`` can queue again (an analysis, a video extraction) from the start. A run is resumed by
        itself once per point it reached (:func:`~activelabel.training.runs.auto_resume.moved_on`); one that
        cannot resume (no checkpoint, a changed configuration) stays interrupted. A grid, all-folds or replica
        run keeps its finished children and goes on with the others (:meth:`_resume_children`).

        Args:
            others: how to queue again the saved jobs of the rest of the app, by kind (``analyze``,
                ``video_task``...); saved jobs of other kinds are logged and listed as interrupted.
            auto: whether the work a restart cut goes on by itself (the setting of the workspace).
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
            pending.extend(self._recover_tools(project_id, auto))
        for project_id in project_ids:
            try:
                store = self.store(project_id)
                for number in store.numbers():  # oldest first
                    try:
                        pending.extend(self._recover_run(store, project_id, store.get(number), auto))
                    except Exception:  # noqa: BLE001 - one broken run must not stop the others
                        LOG.exception("Could not recover run %s of project %s", number, project_id)
            except Exception:  # noqa: BLE001
                LOG.exception("Could not recover the runs of project %s", project_id)
        self._restore_saved(pending, dict(others or {}), auto)
        for key in pending:
            try:
                self._requeue(key)
            except Exception:  # noqa: BLE001
                LOG.exception("Could not queue %s again", key)

    def _restore_saved(self, pending: list[QueueKey], restorers: Mapping[str, Restorer], auto: bool) -> None:
        """Queue again the jobs ``queue.json`` kept, in its order; the ones queued are taken off ``pending``.

        A job that was running goes back first when its run was resumed by itself (it is in ``pending``), or,
        with ``auto``, when a restorer can queue it again; otherwise it is listed as interrupted.

        Args:
            pending: the runs, pre-annotations and exports to queue again.
            restorers: how to queue again the saved jobs of the rest of the app, by kind.
            auto: whether the work a restart cut goes on by itself.
        """
        for entry in self._jobs.scheduler.saved():
            key = saved_key(entry)
            kind = str(entry.get("kind"))
            if entry.get("status") == RUNNING:
                resumed = auto and (key in pending if key is not None else kind in restorers)
                if not resumed:
                    self._record_interrupted(entry)
                    continue
            elif entry.get("status") != QUEUED:
                continue
            try:
                if key is not None and key in pending:
                    pending.remove(key)
                    self._requeue(key)
                elif key is None and kind in restorers:
                    restorers[kind](entry)
                elif key is None:
                    LOG.warning(
                        "Saved job %s (%s) cannot be queued again; listed as interrupted",
                        entry.get("id"),
                        kind,
                    )
                    self._jobs.scheduler.mark_interrupted(entry)
            except Exception:  # noqa: BLE001 - one job must not stop the others
                LOG.exception("Could not queue the saved job %s again", entry.get("id"))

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

    def _recover_run(
        self, store: RunStore, project_id: int, run: dict[str, Any], auto: bool = False
    ) -> list[QueueKey]:
        """Fail a run left running (and its unfinished children); report a queued one to be queued again.

        With ``auto``, a single run left running is queued again to go on from its checkpoint (#3436).

        Args:
            store: runs of the project.
            project_id: id of the project.
            run: the run as stored.
            auto: whether the work a restart cut goes on by itself.

        Returns:
            ``[("training", project_id, number, "")]`` when the run was queued or resumed, otherwise empty.
        """
        number = run["number"]
        if run["status"] == RUNNING:
            fields: dict[str, Any] = {}
            cut = last_written(store.path(number))  # not the time of the restart: downtime is not training
            if run.get("children"):  # a composite run: its unfinished children were interrupted too
                fields["children"] = [_interrupted_child(c, cut) for c in run["children"]]
            store.update(
                number,
                status=FAILED,
                error="interrupted",
                error_code=RESTART_CODE,
                finished=cut,
                phase="",
                current=None,
                queue_position=None,
                **fields,
            )
            if run.get("children"):
                if auto and self._resume_children(store, project_id, number):
                    return [("training", project_id, number, "")]
                store.drop_checkpoints(number)  # not resumed: its checkpoints only take disk (#1934)
            elif auto and self._resume_by_itself(store, project_id, number):
                return [("training", project_id, number, "")]
        elif run["status"] == QUEUED:
            return [("training", project_id, number, "")]
        return []

    def _resume_by_itself(self, store: RunStore, project_id: int, number: int) -> bool:
        """Queue again a run a restart interrupted, to go on from its checkpoint (#3436).

        Args:
            store: runs of the project.
            project_id: id of the project.
            number: number of the run, already failed with ``server_restarted``.

        Returns:
            True when it was marked queued; False when it has no checkpoint, its training changed, or a
            restart already resumed it by itself from the same epoch.
        """
        run = store.get(number)
        try:
            spec = check_resume(self._project_dir(project_id), store, number)
        except (RunnerError, KeyError, OSError, ValueError):
            return False
        if not spec["resume"] or not moved_on(run, "from_epoch", int(run.get("checkpoint_epoch") or 0)):
            return False
        queue_resume(store, number, True, auto=True)
        LOG.info("Run %s of project %s goes on after the restart", number, project_id)
        return True

    def _resume_children(self, store: RunStore, project_id: int, number: int) -> bool:
        """Queue again a grid, all-folds or replica run a restart interrupted, to go on (#3436).

        Its finished children stay; the one that was cut goes on from its checkpoint and the others train
        (:meth:`~activelabel.training.runs.children.ChildRuns._run_children`).

        Args:
            store: runs of the project.
            project_id: id of the project.
            number: number of the run, already failed with ``server_restarted``.

        Returns:
            True when it was marked queued; False when its data split version is gone, or a restart already
            resumed it by itself from the same point.
        """
        run = store.get(number)
        try:
            DatasetStore(self._project_dir(project_id)).read(store.config(number).dataset)
        except (KeyError, OSError, ValueError):  # DatasetNotFound is a KeyError
            return False
        reached = composite_reached(run)
        if not moved_on(run, "from_epoch", reached):
            return False
        queue_resume(store, number, True, auto=True, reached=reached)
        LOG.info(
            "Run %s of project %s goes on after the restart, with its finished trainings", number, project_id
        )
        return True

    def _recover_tools(self, project_id: int, auto: bool = False) -> list[QueueKey]:
        """Pre-annotations and exports left running were interrupted; the queued ones are reported.

        With ``auto``, a pre-annotation left running goes on with the images it had not written (#3436), once
        per point it reached; that point counts the chunks it wrote before it stopped, also those its record
        did not take in yet (#4554).

        Args:
            project_id: id of the project.
            auto: whether the work a restart cut goes on by itself.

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
                    # what it wrote, its last chunk and the counts kept with its marks taken in (#4554)
                    stopped = preannotate_resume.settle(pre, int(run["number"]))
                    if auto and moved_on(stopped, "from", preannotate_resume.written(stopped)):
                        preannotate_resume.requeue(pre, int(run["number"]), auto=True)
                        queued.append(("preannotate", project_id, int(run["number"]), ""))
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
