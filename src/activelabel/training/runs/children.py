"""The children of a grid, all-folds or replica run: trained in turn, ranked, the best weights kept."""

from __future__ import annotations

import json
import logging
import shutil
from functools import partial
from pathlib import Path
from typing import Any

from activelabel.core.constants import CANCELLED, CHECKPOINT, DONE, FAILED, RUNNING
from activelabel.core.storage import (
    RUN_CONFIG_FILE,
    RUN_LOG_FILE,
    RUN_RESULTS_FILE,
    RUN_SPEC_FILE,
    now,
    write_json,
    write_text,
)
from activelabel.jobs.jobs import Cancelled, Progress
from activelabel.training.catalog.types import ModelSpec
from activelabel.training.environment.processes import RunnerError
from activelabel.training.inference import tiling
from activelabel.training.runs.config import RunConfig
from activelabel.training.runs.ranking import (
    EpochClock,
    Target,
    child_entry,
    describe,
    rank_children,
    stops_grid,
    update_child_run,
)
from activelabel.training.runs.replicas import summarize as replica_summary
from activelabel.training.runs.spec import build_spec
from activelabel.training.runs.store import RunStore
from activelabel.training.runs.worker_run import WorkerTraining, failure_fields

LOG = logging.getLogger(__name__)

#: Status of a child of a grid that never started because the grid stopped early (#732): not a failure.
SKIPPED = "skipped"


def _open_child(child_dir: Path, log_file: Path, child: RunConfig, entry: dict[str, Any]) -> None:
    """Create the folder of a child with its ``config.yaml`` and write its header in the run's log.

    Args:
        child_dir: folder of the child.
        log_file: the run's log.
        child: configuration of the child.
        entry: the child in ``run.json``.
    """
    child_dir.mkdir(parents=True, exist_ok=True)
    write_text(child_dir / RUN_CONFIG_FILE, child.to_yaml())
    with log_file.open("a", encoding="utf-8") as log:
        log.write(f"== {entry['id']}: {describe(entry)} ==\n")


def _fold_spread(summary: dict[str, Any]) -> dict[str, Any]:
    """The deviation over the folds and the mean on the test part, beside the validation mean (#1773).

    Args:
        summary: what :func:`rank_children` returns.

    Returns:
        ``std``, ``test_value`` and ``test_std`` of the best combination (``None`` when unknown), and
        ``folds_done`` of its ``folds`` that the mean counts (#1947: the others failed).
    """
    return {
        "std": summary["best_std"],
        "folds_done": summary["best_count"],
        "folds": summary["folds"],
        "test_value": summary["best_test_value"],
        "test_std": summary["best_test_std"],
    }


def _resumed_entries(run: dict[str, Any], count: int) -> list[dict[str, Any]] | None:
    """The children a run queued again to go on keeps (#3436).

    Args:
        run: the run as stored.
        count: how many children its configuration makes.

    Returns:
        Its ``children`` when it goes on (``resume``) with as many of them, else None (it starts anew).
    """
    entries = run.get("children") or []
    return list(entries) if run.get("resume") and len(entries) == count else None


def _goes_on(entry: dict[str, Any], child_dir: Path, digest: str) -> bool:
    """Whether a child a restart cut goes on from its checkpoint: it has one, of the same training.

    Args:
        entry: the child in ``run.json``.
        child_dir: folder of the child.
        digest: digest of the child's spec now.

    Returns:
        True when its ``last.pt`` is there and its training did not change.
    """
    return bool(
        entry.get("checkpoint_epoch") and entry.get("digest") == digest and (child_dir / CHECKPOINT).exists()
    )


class ChildRuns(WorkerTraining):
    """Trains the children of a composite run and ranks them (a base of the runner)."""

    def _run_children(
        self,
        key: tuple[int, int],
        store: RunStore,
        progress: Progress,
        config: RunConfig,
        models: dict[str, ModelSpec],
        version: dict[str, Any],
        commands: dict[str, list[str]],
        tmp: Path,
        device: str = "auto",
    ) -> None:
        """Train every child of a grid or all-folds run, then rank them and keep the best weights.

        Each child has its spec (and tiles) in ``tmp/<id>``, but all of them run in ``tmp`` itself, the
        download cache of the run, so the pretrained weights are downloaded once and reused. After each
        child only the weights of the best child so far are kept, with those of the combination in progress
        (:meth:`_keep_best_weights`). A failed child
        is recorded and the others still train, unless the failure would repeat in all of them
        (:func:`stops_grid`): the children left are then ``skipped`` and the run fails with the child's
        code. A cancellation marks the remaining children canceled and propagates. Either way the children
        that finished are ranked (a partial ranking, :meth:`_finish_partial`) first.

        A run queued again to go on (``resume``, after a restart cut it, #3436) keeps its children that
        finished; the one that was cut goes on from its checkpoint (:meth:`_child_spec`) and the others train.

        Args:
            key: ``(project_id, run number)``.
            store: runs of the project.
            progress: progress handle of the job.
            config: configuration of the composite run.
            models: catalog entry of each model the run trains, by id (several when the grid varies the
                model, #730).
            version: the dataset version.
            commands: worker command of each model without the spec file (the spec of each child is
                appended).
            tmp: temporary folder of the run.
            device: the device the run asked for.

        Raises:
            Cancelled: the job was canceled.
            RunnerError: every child failed, or one failure stopped the grid.
        """
        project_id, number = key
        run_dir = store.path(number)
        metric = config.metric or models[config.model].default_metric()
        n_folds = len(version.get("folds") or []) if config.fold == "all" else 1
        children = config.children(len(version.get("folds") or []))
        entries = _resumed_entries(store.get(number), len(children))
        if entries is None:
            entries = [child_entry(config, child, i, n_folds) for i, child in enumerate(children)]
        store.update(number, children=entries, trainings=len(entries), phase="training", resume=False)
        planned = [int(child.effective_params(models[child.model])["epochs"]) for child in children]
        kept = {i for i, entry in enumerate(entries) if entry.get("status") == DONE}
        clock = EpochClock(sum(n for i, n in enumerate(planned) if i not in kept))
        clock.report(progress)
        log_file = run_dir / RUN_LOG_FILE
        for i, child in enumerate(children):
            if i in kept:  # finished before a restart cut the run: it stays as it was
                continue
            try:
                progress.check()
            except Cancelled:  # canceled between two children: the rest never start
                self._cancel_rest(store, number, i, metric, n_folds)
                raise
            cid = entries[i]["id"]
            _open_child(run_dir / cid, log_file, child, entries[i])
            prepared = False
            try:
                spec_file, spec = self._child_spec(
                    project_id, store, number, i, child, models[child.model], version, tmp, device, progress
                )
                target = Target(run_dir / cid, log_file, partial(update_child_run, store, number, i), clock)
                prepared = True
                # the run's folder is the cache and working folder of every child: one download per run
                self._train(key, target, progress, [*commands[child.model], str(spec_file)], tmp, spec)
            except Cancelled:
                self._cancel_rest(store, number, i, metric, n_folds)
                raise
            except Exception as exc:  # noqa: BLE001 - the other children still train, unless it stops the grid
                self._child_failed(store, number, i, exc, prepared, metric, n_folds)
            else:
                store.update_child(number, i, status=DONE, finished=now())
            finally:
                clock.ended(planned[i])
            self._keep_best_weights(store, number, metric, n_folds, i)
        self._finish_children(store, number, metric, n_folds)

    def _cancel_rest(self, store: RunStore, number: int, index: int, metric: str, n_folds: int) -> None:
        """Mark the children from ``index`` on as canceled and rank those that finished.

        When the app is stopping nothing changes: the children stay as they are, as after a crash, so the
        next start goes on with the run (#3829).

        Args:
            store: runs of the project.
            number: number of the run.
            index: position of the first child that does not finish.
            metric: selection metric.
            n_folds: folds per combination.
        """
        if self._closing:
            return
        for j in range(index, len(store.get(number).get("children") or [])):
            store.update_child(number, j, status=CANCELLED, finished=now())
        self._finish_partial(store, number, metric, n_folds)

    def _child_spec(
        self,
        project_id: int,
        store: RunStore,
        number: int,
        index: int,
        child: RunConfig,
        model: ModelSpec,
        version: dict[str, Any],
        tmp: Path,
        device: str,
        progress: Progress,
    ) -> tuple[Path, dict[str, Any]]:
        """Write the spec of one child (with its tiles) in ``tmp/<id>`` and mark the child running.

        Args:
            project_id: id of the project.
            store: runs of the project.
            number: number of the run.
            index: position of the child.
            child: configuration of the child.
            model: catalog entry of the child's model.
            version: the dataset version.
            tmp: temporary folder of the run.
            device: the device the run asked for.
            progress: progress handle of the job.

        Returns:
            The spec file and the spec.
        """
        entry = store.get(number)["children"][index]
        cid = entry["id"]
        spec = build_spec(
            self._project_dir(project_id), child, model, store.path(number) / cid, version, device
        )
        goes_on = _goes_on(entry, store.path(number) / cid, spec["digest"])
        if goes_on:
            spec["resume"] = True  # cut by a restart: it goes on from its checkpoint (#3436)
        else:  # it trains from the start: nothing of an earlier training of it stays (#4310)
            (store.path(number) / cid / "metrics.jsonl").unlink(missing_ok=True)
        spec_dir = tmp / cid
        spec_dir.mkdir(parents=True, exist_ok=True)
        spec = tiling.cut(spec, spec_dir / "tiles", progress.check)
        spec_file = spec_dir / RUN_SPEC_FILE
        spec_file.write_text(json.dumps(spec), encoding="utf-8")
        epochs = spec["params"]["epochs"]
        top = {"current": cid, "phase": "training", "epoch": 0, "epochs": epochs, "step": None, "steps": None}
        store.update_child(
            number,
            index,
            top=top,
            status=RUNNING,
            started=now(),
            finished=None,
            error="",
            error_code="",
            error_params={},
            digest=spec["digest"],
            epochs=epochs,
            augmentations=spec["augmentations"],
            resize=spec["params"]["resize"],
            **({"tiling": spec["tiling"]} if "tiling" in spec else {}),
            **({} if goes_on else {"checkpoint_epoch": None, "best": None, "epoch": 0}),
        )
        return spec_file, spec

    def _child_failed(
        self,
        store: RunStore,
        number: int,
        index: int,
        exc: Exception,
        prepared: bool,
        metric: str,
        n_folds: int,
    ) -> None:
        """Record a failed child; stop the grid when the children left would fail the same way.

        Args:
            store: runs of the project.
            number: number of the run.
            index: position of the child.
            exc: why it failed.
            prepared: whether its spec was ready (a failure before that is the run's, not the child's).
            metric: selection metric.
            n_folds: folds per combination.

        Raises:
            RunnerError: the failure stops the grid (:func:`stops_grid`).
        """
        failure = failure_fields(exc)
        message = failure["error"]
        run = store.update_child(number, index, status=FAILED, finished=now(), **failure)
        cid = run["children"][index]["id"]
        log_file = store.path(number) / RUN_LOG_FILE
        with log_file.open("a", encoding="utf-8") as log:
            log.write(f"{cid} failed: {message}\n")
        if stops_grid(failure, prepared, run["children"][:index]):
            self._stop_grid(store, number, index, log_file)
            self._finish_partial(store, number, metric, n_folds)
            raise RunnerError(
                f"The grid stopped at {cid}, the trainings left would fail the same way: {message}",
                failure["error_code"],
                failure["error_params"],
            ) from exc

    @staticmethod
    def _stop_grid(store: RunStore, number: int, index: int, log_file: Path) -> None:
        """Mark the children after ``index`` as never started (``skipped``) and record where the grid stopped.

        Args:
            store: runs of the project.
            number: number of the run.
            index: position of the child whose failure stops the grid.
            log_file: the run's log.
        """
        entries = store.get(number).get("children") or []
        for j in range(index + 1, len(entries)):
            store.update_child(number, j, status=SKIPPED)
        cid = entries[index]["id"]
        store.update(number, stopped_at=cid, current=None)
        with log_file.open("a", encoding="utf-8") as log:
            log.write(f"grid stopped at {cid}: {len(entries) - index - 1} trainings not started\n")

    @staticmethod
    def _rank_so_far(
        store: RunStore, number: int, metric: str, n_folds: int
    ) -> tuple[list[dict[str, Any]], dict[str, dict[str, Any] | None], dict[str, Any]]:
        """Rank the children of a run as they are now (:func:`rank_children`).

        Args:
            store: runs of the project.
            number: number of the run.
            metric: selection metric.
            n_folds: folds per combination.

        Returns:
            The ``children`` of ``run.json``, the results of each one (``None`` unless it is done) and the
            summary of the ranking.
        """
        entries = store.get(number).get("children") or []
        results = {
            e["id"]: (store.results(number, e["id"]) if e["status"] == DONE else None) for e in entries
        }
        return entries, results, rank_children(entries, results, metric, n_folds)

    @staticmethod
    def _drop_weights(run_dir: Path, entries: list[dict[str, Any]], keep: set[str]) -> None:
        """Delete the weights (``*.pt``) of the children not in ``keep`` (B6 of #732: up to 100 files).

        Args:
            run_dir: folder of the run.
            entries: the ``children`` of ``run.json``.
            keep: ids of the children whose weights stay.
        """
        for entry in entries:
            if entry["id"] not in keep:
                for weights in (run_dir / entry["id"]).glob("*.pt"):
                    weights.unlink(missing_ok=True)

    def _keep_best_weights(self, store: RunStore, number: int, metric: str, n_folds: int, index: int) -> None:
        """After a child: keep the weights of the best child so far and of the combination in progress.

        The children still to train that a restart cut keep theirs too: they go on from their ``last.pt``
        (#4310), even when their combination counts as closed because the cut marked them failed.

        Args:
            store: runs of the project.
            number: number of the run.
            metric: selection metric.
            n_folds: folds per combination.
            index: position of the child that just ended (the ones after it are still to train).
        """
        entries, _, summary = self._rank_so_far(store, number, metric, n_folds)
        keep = {row_id for row in summary["ranking"] if not row["closed"] for row_id in row["children"]}
        keep |= {
            e["id"] for e in entries[index + 1 :] if e.get("status") != DONE and e.get("checkpoint_epoch")
        }
        if summary["best_child"] is not None:
            keep.add(summary["best_child"])
        self._drop_weights(store.path(number), entries, keep)

    def _finish_partial(self, store: RunStore, number: int, metric: str, n_folds: int) -> None:
        """Rank the children that finished before a cancellation or an early stop and drop the other weights.

        It never raises: a failure here is logged, and the cancellation or failure of the run goes on.

        Args:
            store: runs of the project.
            number: number of the run.
            metric: selection metric.
            n_folds: folds per combination.
        """
        try:
            self._finish_children(store, number, metric, n_folds, partial=True)
        except Exception:  # noqa: BLE001 - the run still ends canceled or failed
            LOG.exception("Could not rank the finished trainings of run %s", number)

    def _finish_children(
        self, store: RunStore, number: int, metric: str, n_folds: int, partial: bool = False
    ) -> None:
        """Rank the combinations; copy the best child's curves, results and weights to the run.

        Only the best child keeps weights, its ``best.pt`` in the run's folder: those of every child are
        deleted, and no checkpoint is kept, since a grid is never resumed (#1934). Replicas add the mean and
        95 % interval of each metric over the seeds (``replicas``, #965). A ``partial`` ranking
        (a canceled run, or a grid that stopped early) is marked ``partial`` in ``results.json``; only a
        closed combination can be its best, and it may have none.

        Args:
            store: runs of the project.
            number: number of the run.
            metric: selection metric.
            n_folds: folds per combination.
            partial: the run did not train every child.

        Raises:
            RunnerError: no child finished (not for a ``partial`` ranking).
        """
        run_dir = store.path(number)
        entries, results, summary = self._rank_so_far(store, number, metric, n_folds)
        best_id = summary["best_child"]
        if best_id is not None:
            best_dir = run_dir / best_id
            for name in ("metrics.jsonl", "best.pt"):  # a grid never resumes: no checkpoint (#1934)
                if (best_dir / name).exists():
                    shutil.copy2(best_dir / name, run_dir / name)
        self._drop_weights(run_dir, entries, set())
        if best_id is None and not partial:
            failed = [e for e in entries if e.get("error")]
            first = failed[0] if failed else {}
            raise RunnerError(
                "Every training of this run failed" + (f": {first['error']}" if failed else "."),
                str(first.get("error_code") or ""),
                first.get("error_params"),
            )
        best_results = (results[best_id] or {}) if best_id is not None else {}
        extra: dict[str, Any] = {"partial": True} if partial else {}
        if store.config(number).mode == "replicas":
            extra["replicas"] = replica_summary(entries, results)
        write_json(run_dir / RUN_RESULTS_FILE, {**best_results, **summary, "metric": metric, **extra})
        if best_id is None:
            store.update(number, current=None)
            return
        store.update(
            number,
            current=None,
            best={
                "epoch": best_results.get("best_epoch"),
                "value": summary["best_value"],
                "best_fold_value": summary["best_fold_value"],
                "fold_epoch": best_results.get("fold_epoch", "best"),  # the epoch each training kept (#980)
                **(_fold_spread(summary) if n_folds > 1 else {}),
            },
            best_child=best_id,
            # the value the children were selected and shown by (#2598): the grid shows it too
            **({"selection": best_results["selection"]} if best_results.get("selection") else {}),
        )
