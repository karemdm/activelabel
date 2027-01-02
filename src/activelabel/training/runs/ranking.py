"""The children of a run: their order, scores, epoch clock and the step reports."""

from __future__ import annotations

import json
import math
import statistics
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from activelabel.core.constants import CANCELLED, DONE, FAILED, QUEUED
from activelabel.core.storage import write_text
from activelabel.jobs.jobs import Job, Progress
from activelabel.training.catalog.registry import get_model
from activelabel.training.catalog.types import ModelSpec, lower_is_better
from activelabel.training.environment.processes import RunnerError
from activelabel.training.runs.config import RunConfig
from activelabel.training.runs.spec import (
    ISOLATED_FAILURES,
    RUNNER_KINDS,
    SYSTEMATIC_FAILURES,
    TOP_FIELDS,
    QueueKey,
)
from activelabel.training.runs.store import RunStore


@dataclass
class EpochClock:
    """Progress of a training job in epochs, over every training of its run (the queue's time left).

    The queue estimates the time left of a job from the time so far divided by its ``done`` (#732), so the
    job's ``done`` and ``total`` count the same unit over the whole job: epochs, those of every child of a
    grid or all-folds run added up. A training that ends before its last epoch (``patience``, a failure)
    takes the epochs it did not train out of ``total``; a resumed one does not count the epochs it does not
    train again, and tags them on the job as ``kept_epochs``, so the Activity shows the progress of the whole
    training (#4616) while the time left still counts only the epochs this job trains.

    Attributes:
        total: epochs the job plans to train (a resumed training's included).
        before: epochs trained by the trainings of the job that ended.
        current: last epoch reported by the training in progress.
        skipped: epochs a resumed training does not train again.
    """

    total: int
    before: int = 0
    current: int = 0
    skipped: int = 0

    def report(self, progress: Progress) -> None:
        """Give the job its epochs done and planned.

        Args:
            progress: progress handle of the job.
        """
        done = self.before + self.current - self.skipped
        progress.update(done=done, total=max(0, self.total - self.skipped))

    def epoch(self, progress: Progress, epoch: int) -> None:
        """The training in progress finished an epoch.

        Args:
            progress: progress handle of the job.
            epoch: the epoch (1-based) the training finished.
        """
        self.current = epoch
        self.report(progress)

    def resumed(self, progress: Progress, epoch: int) -> None:
        """The training in progress goes on after ``epoch``, trained by an earlier job.

        Args:
            progress: progress handle of the job.
            epoch: the last epoch of the checkpoint.
        """
        self.skipped += epoch
        self.current = epoch
        # the Activity counts them in the progress of the training (#4616)
        progress.tag(kept_epochs=self.skipped)
        self.report(progress)

    def ended(self, planned: int) -> None:
        """The training in progress ended: its epochs are done, those it did not train leave the total.

        The job sees the new total at the next epoch (this never checks for cancellation).

        Args:
            planned: epochs the training was given.
        """
        self.total -= max(0, planned - self.current)
        self.before += self.current
        self.current = 0


@dataclass
class Target:
    """Where one training writes: its folder (metrics, results, weights), the log and its status.

    Attributes:
        dir: folder of the training's files.
        log: the log file.
        update: changes the training's status fields.
        clock: the job's progress in epochs (shared by the children of a run).
    """

    dir: Path
    log: Path
    update: Callable[..., Any]
    clock: EpochClock


def drop_metrics_after(path: Path, epoch: int) -> None:
    """Remove the rows of ``metrics.jsonl`` after ``epoch`` (a resumed training writes them again).

    Args:
        path: the ``metrics.jsonl`` file (nothing happens when it does not exist).
        epoch: the last epoch kept.
    """
    if not path.exists():
        return
    kept = []
    for line in path.read_text(encoding="utf-8").splitlines():
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if isinstance(row, dict) and int(row.get("epoch") or 0) <= epoch:
            kept.append(line)
    write_text(path, "".join(f"{line}\n" for line in kept))


def finished_or_gone(job: Job | None) -> bool:
    """Whether a tool job no longer needs its cancel hook.

    Args:
        job: the job, or None when the job list already dropped it (only the last finished jobs are kept).

    Returns:
        ``True`` when the job is unknown or has finished (done, failed or canceled).
    """
    return job is None or job.status in (DONE, FAILED, CANCELLED)


def report_step(store: RunStore, number: int, progress: Progress, message: str) -> None:
    """Show a set-up message (environment preparation) in the job and in the run.

    Args:
        store: runs of the project.
        number: number of the run.
        progress: progress handle of the job.
        message: text to show.
    """
    progress.update(message=message)
    store.update(number, message=message)


def update_child_run(store: RunStore, number: int, index: int, **fields: Any) -> None:
    """Write the fields a child training reports: the top-level ones also go to the run itself.

    Args:
        store: runs of the project.
        number: number of the run.
        index: position of the child in the run's ``children``.
        **fields: status fields of the child; those in ``TOP_FIELDS`` are copied to the run, and
            ``message`` is kept only there.
    """
    top = {k: v for k, v in fields.items() if k in TOP_FIELDS}
    own = {k: v for k, v in fields.items() if k != "message"}
    store.update_child(number, index, top=top, **own)


def saved_key(entry: dict[str, Any]) -> QueueKey | None:
    """The runner's key of a job saved in ``queue.json``.

    Args:
        entry: the saved job (``kind``, ``project_id`` and ``params``).

    Returns:
        ``(kind, project id, number, format)``; None for a job of another part of the app or a damaged entry.
    """
    params = entry.get("params")
    if entry.get("kind") not in RUNNER_KINDS or not isinstance(params, dict):
        return None
    try:
        number = int(params["number"])
        return (str(entry["kind"]), int(entry["project_id"]), number, str(params.get("format") or ""))
    except (KeyError, TypeError, ValueError):
        return None


def stops_grid(failure: dict[str, Any], prepared: bool, earlier: list[dict[str, Any]]) -> bool:
    """Whether the failure of a child stops its grid: the children left would fail the same way (#732).

    A child that fails while it is prepared (its spec, its tiles) or with a systematic code
    (:data:`SYSTEMATIC_FAILURES`) stops the grid; so does the second child when it fails with the same code as
    the first. A failure without a code or with an isolated one (:data:`ISOLATED_FAILURES`) never does, after
    the preparation.

    Args:
        failure: the child's :func:`failure_fields`.
        prepared: whether the child's spec was ready and its training had started.
        earlier: the entries of ``children`` before this child.

    Returns:
        True when the grid stops here.
    """
    code = str(failure.get("error_code") or "")
    if not prepared:
        return True
    if not code or code in ISOLATED_FAILURES:
        return False
    if code in SYSTEMATIC_FAILURES:
        return True
    return len(earlier) == 1 and earlier[0].get("status") == FAILED and earlier[0].get("error_code") == code


def describe(entry: dict[str, Any]) -> str:
    """Short text for a child in the log: its grid values and fold (``training`` when it has neither).

    Args:
        entry: the child's entry of ``children`` (``values``, ``fold``).

    Returns:
        For example ``lr=0.01, fold 2``.
    """
    parts = [f"{k}={v}" for k, v in (entry.get("values") or {}).items()]
    if entry.get("fold") is not None:
        parts.append(f"fold {int(entry['fold']) + 1}")
    return ", ".join(parts) or "training"


def run_models(config: RunConfig) -> dict[str, ModelSpec]:
    """The catalog entry of each model a run trains.

    Args:
        config: the run's configuration (``models``, else ``model``).

    Returns:
        Id to catalog entry, in the order the run trains them.

    Raises:
        RunnerError: a model is no longer in the catalog.
    """
    out = {}
    for model_id in config.model_ids():
        model = get_model(model_id)
        if model is None:
            raise RunnerError(f"Unknown model '{model_id}'.")
        out[model_id] = model
    return out


def child_entry(config: RunConfig, child: RunConfig, index: int, n_folds: int) -> dict[str, Any]:
    """The entry of a child in the ``children`` of ``run.json``.

    Args:
        config: the configuration of the grid, random search or all-folds run.
        child: the child's single-mode configuration (from :meth:`RunConfig.children`).
        index: the child's position (0 for the first).
        n_folds: folds per combination (1 without K-fold).

    Returns:
        ``{id, combo, fold, model, values, status}``: ``values`` holds the child's value of each grid list
        (or searched setting), plus ``model`` when the run varies the model (#730). The replicas of a run
        (#965) are one combination: their mean is the run's value.
    """
    values: dict[str, Any] = {"model": child.model} if config.models else {}
    values |= {n: (child.start if n == "start" else child.params.get(n)) for n in config.varied()}
    return {
        "id": f"c{index + 1}",
        "combo": 1 if config.mode == "replicas" else index // n_folds + 1,
        "fold": child.fold,
        "model": child.model,
        "values": values,
        "status": QUEUED,
    }


def rank_children(
    entries: list[dict[str, Any]], results: dict[str, dict[str, Any] | None], metric: str, n_folds: int
) -> dict[str, Any]:
    """Rank the grid combinations by the mean validation ``metric`` over their folds.

    Higher is better, except for the error metrics of
    :data:`activelabel.training.catalog.types.LOWER_IS_BETTER`.

    Args:
        entries: the ``children`` of ``run.json`` (``id``, ``combo``, ``fold``, ``values``, ``model``).
        results: ``results.json`` of each finished child by id (``None`` for a failed one).
        metric: selection metric (a key of ``results["val"]``).
        n_folds: folds per combination (1 without K-fold).

    Returns:
        ``{"ranking", "best_combo", "best_child", "best_value", "best_std", "best_count", "best_fold_value",
        "best_test_value", "best_test_std", "folds", "trainings", "failed", "selection"}`` (``best_value`` is
        the mean over the folds of ``selection``, ``best_std`` its sample standard deviation, ``best_count``
        how many folds it averages, #1947; ``best_fold_value`` its value for ``best_child``,
        ``best_test_value`` and ``best_test_std`` the same mean and deviation on the test part,
        #1773; ``trainings`` counts the children and ``failed`` those that failed). The combinations are
        ranked by ``selection``: the ``selection`` the workers wrote in their results (a regression with
        several targets ranks by the normalized error, #885), else ``metric``; the ranking rows and every
        value above are in that one (#2598: the run is shown by it).
        A ranking row has ``rank``, ``combo``, ``values``, ``model`` and its ``params_m`` (``None`` for a
        child recorded before the model was kept, or a size the catalog does not know), ``children``,
        ``scores`` (per finished child), ``finished`` (how many have a score) and ``failed`` (how many
        failed), ``mean``, ``std`` (the sample standard deviation, ``None`` for fewer than two values),
        ``test_scores``, ``test_mean`` and ``test_std`` (the same on the test part, empty and
        ``None`` without one), ``complete`` and ``closed`` (every child done or failed: not canceled,
        skipped or still to train; an entry without ``status`` counts as done); closed then complete
        combinations come first. A value that is not a finite number counts as missing, so a combination
        without any finite value has no ``mean`` and ranks last. ``best_child`` is the best fold of the best
        combination, which must be closed (``None`` when no closed combination has a value).
    """
    key = next((str(r["selection"]) for r in results.values() if r and r.get("selection")), metric)
    combos: dict[int, list[dict[str, Any]]] = {}
    for entry in entries:
        combos.setdefault(int(entry["combo"]), []).append(entry)
    ranking: list[dict[str, Any]] = []
    for combo, members in combos.items():
        scores = _child_scores(members, results, key)
        values = list(scores.values())
        tests = _child_scores(members, results, key, "test")
        model = members[0].get("model")
        spec = get_model(str(model)) if model else None
        ranking.append(
            {
                "combo": combo,
                "values": members[0].get("values") or {},
                "model": model,
                "params_m": spec.params_m if spec else None,
                "children": [e["id"] for e in members],
                "scores": scores,
                "mean": statistics.fmean(values) if values else None,
                "std": sample_std(values),
                "test_scores": tests,
                "test_mean": statistics.fmean(tests.values()) if tests else None,
                "test_std": sample_std(list(tests.values())),
                "finished": len(values),
                "failed": sum(e.get("status") == FAILED for e in members),
                "complete": len(values) == len(members),
                "closed": all(e.get("status", DONE) in (DONE, FAILED) for e in members),
            }
        )
    sign = -1.0 if lower_is_better(key) else 1.0  # the best mean first either way
    ranking.sort(
        key=lambda r: (
            r["mean"] is not None and r["closed"],
            r["mean"] is not None,
            r["complete"],
            sign * (r["mean"] or 0.0),
            -r["combo"],
        ),
        reverse=True,
    )
    for position, row in enumerate(ranking, start=1):
        row["rank"] = position
    top = ranking[0] if ranking and ranking[0]["mean"] is not None and ranking[0]["closed"] else None
    best_child = max(top["scores"], key=lambda c: sign * top["scores"][c]) if top else None
    real = top["scores"] if top else {}
    return {
        "ranking": ranking,
        "best_combo": top["combo"] if top else None,
        "best_child": best_child,
        "best_value": statistics.fmean(real.values()) if real else None,
        "best_std": sample_std(list(real.values())),
        "best_count": len(real),
        "best_fold_value": real.get(best_child) if best_child else None,
        "best_test_value": top["test_mean"] if top else None,
        "best_test_std": top["test_std"] if top else None,
        "folds": n_folds,
        "trainings": len(entries),
        "failed": sum(e.get("status") == FAILED for e in entries),
        "selection": key,
    }


def sample_std(values: list[float]) -> float | None:
    """The sample standard deviation of the values of the folds or of a grid combination (#1773).

    Args:
        values: The values.

    Returns:
        The deviation with ``n - 1`` in the denominator; ``None`` for fewer than two values, where it does
        not exist (#1947: one fold that finished is no spread of 0).
    """
    return statistics.stdev(values) if len(values) > 1 else None


def _child_scores(
    members: list[dict[str, Any]], results: dict[str, dict[str, Any] | None], key: str, part: str = "val"
) -> dict[str, float]:
    """The value of each finished child that has a finite one, on the validation or the test part.

    Args:
        members: The children (``id``).
        results: ``results.json`` of each finished child by id (``None`` for a failed one).
        key: The value of ``results[part]`` to read.
        part: ``val`` or ``test``.

    Returns:
        Child id -> value; NaN or infinity (a diverged training; ``json.loads`` reads NaN) is no score, so
        that child ranks last and is never the best.
    """
    scores: dict[str, float] = {}
    for entry in members:
        value = ((results.get(entry["id"]) or {}).get(part) or {}).get(key)
        if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value):
            scores[entry["id"]] = float(value)
    return scores
