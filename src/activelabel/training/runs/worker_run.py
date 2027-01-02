"""One training process of a run: the worker's events, its log, status and results."""

from __future__ import annotations

import json
import subprocess
import time
from functools import partial
from pathlib import Path
from typing import Any

from activelabel.core.errors import CodedError
from activelabel.core.storage import RUN_RESULTS_FILE, write_json
from activelabel.jobs.jobs import Progress
from activelabel.training.environment.log_text import LogSink
from activelabel.training.environment.processes import (
    PROGRESS_EVERY,
    ProcessRunner,
    RunnerError,
    stopped_error,
)
from activelabel.training.environment.setup import TrainingEnvError
from activelabel.training.runs.ranking import Target, drop_metrics_after
from activelabel.training.runs.spec import selection_key


def failure_fields(exc: BaseException) -> dict[str, Any]:
    """The fields ``run.json`` keeps about a failure: the message, plus its code and params when known.

    Args:
        exc: the error that stopped the run or child.

    Returns:
        ``{"error", "error_code", "error_params"}`` (the code is "" for a failure without one).
    """
    code, params = "", {}
    if isinstance(exc, RunnerError | CodedError | TrainingEnvError):
        code, params = exc.code, exc.params
    return {"error": str(exc) or type(exc).__name__, "error_code": code, "error_params": params}


def applied_params(spec: dict[str, Any]) -> dict[str, Any]:
    """The hyperparameters a training starts with, defaults included, for ``run.json``.

    ``config.yaml`` keeps only what was set; the catalog defaults of the day fill the rest, so the values
    the training really used are recorded here (``applied_params``).

    Args:
        spec: the spec given to the worker.

    Returns:
        The ``params`` of the spec without ``start`` (it is its own field) and without unset values.
    """
    return {k: v for k, v in spec["params"].items() if k != "start" and v is not None}


def warning_entry(event: dict[str, Any]) -> dict[str, Any]:
    """A worker ``warning`` event as kept in ``run.json``: ``{"code", "params", "message"}``.

    Args:
        event: the JSON event (``message`` and maybe ``code`` and ``params``).

    Returns:
        The entry (``code`` "" and empty ``params`` for a warning without a code).
    """
    params = event.get("params")
    return {
        "code": str(event.get("code") or ""),
        "params": dict(params) if isinstance(params, dict) else {},
        "message": str(event.get("message", "warning")),
    }


def _value_text(value: Any) -> str:
    """One value of an event as the log writes it: numbers with 4 significant digits, a group in brackets.

    Args:
        value: the value (number, text, list or dict).

    Returns:
        The text.
    """
    if value is None:
        return "none"
    if isinstance(value, bool):
        return str(value).lower()
    if isinstance(value, float):
        return f"{value:.4g}"
    if isinstance(value, dict):
        return "(" + fields_text(value) + ")"
    if isinstance(value, list):
        return "[" + ", ".join(_value_text(v) for v in value) + "]"
    return str(value)


def fields_text(fields: dict[str, Any]) -> str:
    """The fields of an event as one readable line: ``name=value, name=value``.

    Args:
        fields: the fields (nested dicts are written in brackets).

    Returns:
        The line.
    """
    return ", ".join(f"{k}={_value_text(v)}" for k, v in fields.items())


def epoch_text(row: dict[str, Any]) -> str:
    """The log line of an ``epoch`` event: the epoch, its losses and scores, and whether it is the best.

    Args:
        row: the event without ``event``, ``checkpoint`` and ``selection`` (``epoch``, ``epochs``, scores...).

    Returns:
        ``"Epoch 1/10: train_loss=0.9585, val_loss=0.3263, ..., seconds=1.2 (best)"``.
    """
    scores = {k: v for k, v in row.items() if k not in ("epoch", "epochs", "best")}
    best = " (best)" if row.get("best") else ""
    return f"Epoch {row.get('epoch')}/{row.get('epochs')}: {fields_text(scores)}{best}"


class WorkerTraining(ProcessRunner):
    """Runs one worker process and follows its events (a base of the runner)."""

    _procs: dict[tuple[int, int], subprocess.Popen[str]]

    def _train(
        self,
        key: tuple[int, int],
        target: Target,
        progress: Progress,
        cmd: list[str],
        tmp: Path,
        spec: dict[str, Any],
    ) -> None:
        """Run one worker process, handle its events and write ``results.json``.

        Args:
            key: ``(project_id, run number)`` (the process is registered under it).
            target: where this training writes its files and status.
            progress: progress handle of the job.
            cmd: command line of the worker, including the spec file.
            tmp: temporary folder (working directory and download cache).
            spec: the spec given to the worker (``metric`` selects the validation key; with ``device`` ``cpu``
                the worker does not see the GPUs).

        Raises:
            RunnerError: the process failed, reported an error or ended without results.
        """
        run_dir = target.dir
        metric_key = selection_key(spec["metric"])
        target.update(applied_params=applied_params(spec))
        state: dict[str, Any] = {"results": None, "error": "", "last": 0.0, "warnings": []}
        handle = partial(self._handle, target=target, progress=progress, metric_key=metric_key, state=state)
        device = str(spec.get("device") or "")
        code = self._run_process(cmd, tmp, target.log, progress, self._procs, key, handle, device)
        if code != 0 and not state["error"]:
            self._settle_stop(progress)
            raise stopped_error("training", code)
        if state["error"]:
            raise RunnerError(state["error"], state.get("error_code", ""), state.get("error_params"))
        if state["results"] is not None:
            write_json(run_dir / RUN_RESULTS_FILE, state["results"])
            self._final_value(target, state["results"], spec["metric"])
        if not (run_dir / RUN_RESULTS_FILE).exists():
            raise RunnerError("The training process ended without results.")

    @staticmethod
    def _final_value(target: Target, results: dict[str, Any], metric: str) -> None:
        """Make the value of the training's best epoch the one the final evaluation measured (#1107).

        A worker that scores its epochs one way and evaluates the best weights another way (YOLO: Ultralytics'
        validation per epoch, the shared COCO evaluation at the end, ``map_source`` ``"coco"``) would show two
        numbers for the same weights: the list of trainings from the epochs, the results, the comparison and
        the model from the evaluation. The summary of the training takes the evaluation's.

        Args:
            target: where the training writes its status.
            results: the results of the worker.
            metric: name of the selection metric.
        """
        value = (results.get("val") or {}).get(metric)
        if results.get("map_source") == "coco" and isinstance(value, (int, float)):
            target.update(best={"epoch": results.get("best_epoch"), "value": value})

    def _handle(
        self,
        text: str,
        log: LogSink,
        target: Target,
        progress: Progress,
        metric_key: str,
        state: dict[str, Any],
    ) -> None:
        """Handle one output line of the worker: a JSON event, or plain text that goes to the log.

        Args:
            text: the line without its line break.
            log: open log file.
            target: where this training writes its files and status.
            progress: progress handle of the job.
            metric_key: key of the selection metric in ``epoch`` events.
            state: mutable state of the process (``results``, ``error`` with ``error_code`` and
                ``error_params``, ``last`` write time, ``warnings`` as ``{code, params, message}``,
                ``setup``: what the worker reported about how it trains, kept as ``setup`` in the status).
        """
        if not text.strip():
            return
        try:
            event = json.loads(text)
            if not isinstance(event, dict):
                raise ValueError
        except ValueError:
            log.write(text + "\n")
            log.flush()
            return
        kind = event.get("event")
        if kind == "log":
            log.write(str(event.get("message", "")) + "\n")
            log.flush()
        elif kind == "warning":
            entry = warning_entry(event)
            log.write("warning: " + entry["message"] + "\n")
            log.flush()
            if entry not in state["warnings"]:
                state["warnings"].append(entry)
                target.update(warnings=[dict(w) for w in state["warnings"]])
        elif kind == "progress":
            done, total = event.get("step"), event.get("steps")
            progress.update(message=event.get("phase"))  # the job counts epochs (EpochClock), not steps
            if time.monotonic() - state["last"] >= PROGRESS_EVERY:
                state["last"] = time.monotonic()
                target.update(
                    phase=event.get("phase") or "training",
                    epoch=event.get("epoch", 0),
                    step=done,
                    steps=total,
                )
        elif kind == "epoch":
            # a worker may name the value its run is selected and shown by (#2598, regression: ``rmse_norm``)
            chosen = str(event.get("selection") or "")
            row = {k: v for k, v in event.items() if k not in ("event", "checkpoint", "selection")}
            with (target.dir / "metrics.jsonl").open("a", encoding="utf-8", newline="\n") as f:
                f.write(json.dumps(row) + "\n")
            fields: dict[str, Any] = {"epoch": row.get("epoch", 0), "step": None, "steps": None}
            if event.get("checkpoint"):  # last.pt holds this epoch: the run can resume after it
                fields["checkpoint_epoch"] = row.get("epoch", 0)
            if chosen:
                fields["selection"] = chosen
            if row.get("best"):
                key = f"val_{chosen}" if chosen else metric_key
                fields["best"] = {"epoch": row.get("epoch"), "value": row.get(key)}
            target.update(**fields)
            target.clock.epoch(progress, int(row.get("epoch") or 0))
            log.write(epoch_text(row) + "\n")
            log.flush()
        elif kind == "resumed":
            drop_metrics_after(target.dir / "metrics.jsonl", int(event.get("epoch") or 0))
            # the checkpoint the worker goes on from, even when the server recorded an epoch past it (#4522)
            target.update(checkpoint_epoch=int(event.get("epoch") or 0))
            target.clock.resumed(progress, int(event.get("epoch") or 0))
            log.write(f"resumed after epoch {event.get('epoch')}\n")
            log.flush()
        elif kind == "setup":
            added = {k: v for k, v in event.items() if k != "event"}
            state["setup"] = {**state.get("setup", {}), **added}
            target.update(setup=dict(state["setup"]))
            log.write("setup: " + fields_text(added) + "\n")  # only what this event adds: each value once
            log.flush()
        elif kind == "done":
            state["results"] = event.get("results")
        elif kind == "error":
            state["error"] = str(event.get("message", "error"))
            params = event.get("params")
            state["error_code"] = str(event.get("code") or "")
            state["error_params"] = dict(params) if isinstance(params, dict) else {}
            log.write(state["error"] + "\n")
            log.flush()
