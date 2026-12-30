"""Worker and tool processes of the training runner (docs/TRAINING.md).

A worker (training) or tool (export, prediction) runs as a separate process in the training environment, with
every download and cache sent to its temporary folder (:func:`download_env`). Its output lines are read on a
thread and handed to the caller; the process tree is killed when its job is canceled. :class:`ProcessRunner`
is the base of ``TrainingRunner`` that the exports (``export.py``) and predictions (``prediction.py``) share.
"""

from __future__ import annotations

import json
import logging
import os
import queue
import signal
import subprocess
import threading
import time
from collections.abc import Callable
from functools import partial
from pathlib import Path
from typing import IO, Any, ClassVar

from activelabel.core.errors import CodedError, ConflictError
from activelabel.core.threads import cpu_threads
from activelabel.jobs.jobs import Cancelled, JobManager, Progress
from activelabel.preannotate import run as preannotate
from activelabel.training.catalog.types import ModelSpec
from activelabel.training.environment import downloads, orphans, weights_cache
from activelabel.training.environment.log_text import BarLog, LogSink, split_line
from activelabel.training.environment.setup import TrainingEnvironment
from activelabel.training.environment.shell import kill_tree, remove_tree
from activelabel.training.runs.store import RunNotFound
from activelabel.training.workers.hub_download import FOLDER_VAR as DOWNLOADS_VAR
from activelabel.training.workers.parent_watch import PARENT_VAR
from activelabel.training.workers.thread_cap import THREADS_VAR
from activelabel.workspace.projects import ProjectStore

LOG = logging.getLogger(__name__)
WORKERS_DIR = Path(__file__).parents[1] / "workers"
DOWNLOADS_DIR = "downloads"  # in ``<workspace>/training``: the parts of the cut torch.hub downloads (#3437)
#: Worker script (a file of ``workers/``) of each kind of task.
WORKER_FILES = {
    "classification": "classification.py",
    "detection": "detection.py",
    "instance": "detection.py",
    "keypoints": "detection.py",
    "semantic": "segmentation.py",
    "regression": "regression.py",
}
#: Worker script of the families that have their own (the others use ``WORKER_FILES`` by kind of task).
FAMILY_WORKER_FILES = {"ultralytics": "yolo.py"}
EXTRA_PACKAGES = ("pillow", "numpy")  # the workers need nothing else
NOT_SUPPORTED = "is not supported"
PROGRESS_EVERY = 1.0  # seconds between run.json writes for step progress
#: Seconds a process that stopped by itself is given before its job fails (#3810): when the whole tree of the
#: server is stopped, the worker can die an instant before the server, which must not record it as failed.
STOP_GRACE = 3.0


class RunnerError(CodedError):
    """A readable reason why a run cannot start or failed, with a translation code when there is one.

    A coded error (HTTP 400 at the web layer; :class:`RunConflict` is a 409). The code is an empty text
    when the failure has none: the web layer then sends ``run_failed`` and the English message as the text.
    """

    FALLBACK_CODE: ClassVar[str] = "run_failed"

    def __init__(self, message: str, code: str = "", params: dict[str, Any] | None = None) -> None:
        """Keep the message and, when known, its code and parameters.

        Args:
            message: the readable (English) message.
            code: a key ``error.<code>`` of the translations ("" when the failure has none).
            params: the values the translated text names.
        """
        super().__init__(code, message, **(params or {}))


class RunConflict(RunnerError, ConflictError):
    """A run the state of the project or of the run refuses for now (HTTP 409): one that cannot resume."""


#: Windows reports a process ended by the system (access violation, stack overflow, fail-fast...) with an
#: NTSTATUS error value: 0xC0000000 and above.
NTSTATUS_ERROR = 0xC0000000


def native_crash(code: int) -> str | None:
    """How a process that ended without an error message of its own crashed, when its exit code says so.

    Args:
        code: the exit code of the process.

    Returns:
        The NTSTATUS value in hexadecimal (``0xC0000005``) on Windows, the signal (``SIGSEGV``) elsewhere, or
        None for an ordinary exit code.
    """
    if code >= NTSTATUS_ERROR:
        return f"0x{code:08X}"
    if code < 0:
        try:
            return signal.Signals(-code).name
        except ValueError:
            return f"signal {-code}"
    return None


def stopped_error(what: str, code: int, detail: str = "") -> RunnerError:
    """The error of a process that stopped with a non-zero code and no error event of its own.

    A native crash (the process killed by the system: memory, a library of the training environment) gets the
    translated ``process_crashed`` message instead of a bare number such as 3221225477. Any other code gets
    the translated ``process_stopped`` message; the English text, with the last lines of output, stays as
    the technical detail of the run or activity.

    Args:
        what: what the process does (``training``, ``export``...), for the English message.
        code: its exit code.
        detail: text added to the English message (the last lines of output).

    Returns:
        The error to raise.
    """
    crash = native_crash(code)
    if crash is None:
        return RunnerError(
            f"The {what} process stopped with code {code}.{detail}", "process_stopped", {"code": code}
        )
    return RunnerError(
        f"The {what} process crashed ({crash}): often too little memory or a fault in a native library."
        f"{detail}",
        "process_crashed",
        {"code": crash},
    )


def worker_key(model: ModelSpec) -> str:
    """What picks the worker of a model: its family when the family has its own worker, else its kind of task.

    Args:
        model: catalog entry.

    Returns:
        A key of ``FAMILY_WORKER_FILES`` or ``WORKER_FILES``.
    """
    return model.family if model.family in FAMILY_WORKER_FILES else model.task_kind


def worker_script(task_kind: str) -> Path:
    """Script that trains this kind of task.

    Args:
        task_kind: kind of task of the model (a key of ``WORKER_FILES``), or a family with its own worker
            (a key of ``FAMILY_WORKER_FILES``).

    Returns:
        Path of the worker script in ``workers/``.

    Raises:
        RunnerError: the kind of task has no worker yet.
    """
    name = FAMILY_WORKER_FILES.get(task_kind) or WORKER_FILES.get(task_kind)
    script = WORKERS_DIR / name if name else None
    if script is None or not script.exists():
        raise RunnerError(f"Training {task_kind} models {NOT_SUPPORTED}.")
    return script


def short_tmp(root: Path, name: str) -> Path:
    """A new, empty folder ``root/name`` (``name-1``, ``name-2``... when it is taken), with a short path.

    ``tempfile.mkdtemp`` adds eight random characters; the downloads of timm and Hugging Face add about 150
    more inside the folder, which can pass the 260 characters Windows takes (#991).

    Args:
        root: the folder of the temporary folders (made when missing).
        name: the name wanted, e.g. ``r12`` for run 12.

    Returns:
        The folder, just made.
    """
    root.mkdir(parents=True, exist_ok=True)
    attempt = 0
    while True:
        folder = root / (name if attempt == 0 else f"{name}-{attempt}")
        try:
            folder.mkdir()
        except FileExistsError:
            attempt += 1
            continue
        return folder


def download_env(tmp: Path) -> dict[str, str]:
    """Environment variables that send every download and cache of the worker to ``tmp``.

    The cache folders have one-letter names, and the Hugging Face cache is ``h`` itself (not ``h/hub``):
    the paths of downloaded weights stay short (#991).

    Args:
        tmp: temporary folder of the run.

    Returns:
        Variable names and values (cache folders inside ``tmp``, unbuffered UTF-8 output, no Hugging Face
        notices that are not errors, the plain Hugging Face downloader so the size of the download grows, and
        the folder of the partial downloads of ``torch.hub``, beside ``tmp``'s parent).
    """
    cache = {
        "TORCH_HOME": tmp / "t",
        "HF_HOME": tmp / "h",
        "HF_HUB_CACHE": tmp / "h",
        "XDG_CACHE_HOME": tmp / "cache",
        "PIP_CACHE_DIR": tmp / "pip",
        "YOLO_CONFIG_DIR": tmp / "yolo-config",  # Ultralytics settings; its weights go to the working folder
        "TMPDIR": tmp,
        "TEMP": tmp,
        "TMP": tmp,
    }
    out = {k: str(v) for k, v in cache.items()}
    out["PYTHONUNBUFFERED"] = "1"
    out["PYTHONIOENCODING"] = "utf-8"
    out["HF_HUB_DISABLE_SYMLINKS_WARNING"] = "1"  # Windows without symlinks: a long warning, no failure
    out["HF_HUB_VERBOSITY"] = "error"  # no "unauthenticated requests" notice in the log of every download
    # the Xet downloader keeps the data in its own chunk cache and writes the file at the end: the size of the
    # cache folder stays flat for minutes, then jumps (#3640); the plain one grows the file as it downloads
    out["HF_HUB_DISABLE_XET"] = "1"
    # a cut download of pretrained weights through torch.hub goes on from its part, kept outside the job's
    # temporary folder (``workers/hub_download.py``, #3437): ``<workspace>/training/downloads``
    out[DOWNLOADS_VAR] = str(tmp.parent.parent / DOWNLOADS_DIR)
    return out


def thread_env(threads: int | None = None) -> dict[str, str]:
    """Environment variables that cap the threads of a worker, so the server keeps a core (#1910).

    The numeric libraries read them when they load, before the worker runs any code; the worker also gives
    the number to ``torch.set_num_threads`` when its device is the CPU (``workers/thread_cap.py``).

    Args:
        threads: the cap; None takes every core but one (:func:`activelabel.core.threads.cpu_threads`).

    Returns:
        Variable names and values.
    """
    count = str(cpu_threads() if threads is None else max(1, threads))
    names = ("OMP_NUM_THREADS", "MKL_NUM_THREADS", "OPENBLAS_NUM_THREADS", "NUMEXPR_NUM_THREADS", THREADS_VAR)
    return dict.fromkeys(names, count)


HIDDEN_GPUS = "-1"  # an empty CUDA_VISIBLE_DEVICES still shows the GPUs on Windows


def device_env(device: str) -> dict[str, str]:
    """Environment variables that keep a worker whose device is the CPU off the GPUs.

    PyTorch's optimizers (Adam, AdamW...) ask CUDA for its stream at every step whenever a GPU is present,
    even when the model is on the CPU: the CPU worker then holds GPU memory, and fails with "CUDA error:
    out of memory" when a training on the GPU lane has taken it all (#3487).

    Args:
        device: the device chosen for the worker (``cpu``, ``auto``, ``cuda:N`` or ``mps``).

    Returns:
        ``CUDA_VISIBLE_DEVICES`` hiding every GPU for ``cpu``; nothing for any other device.
    """
    return {"CUDA_VISIBLE_DEVICES": HIDDEN_GPUS} if device == "cpu" else {}


def pump_lines(stream: IO[str], lines: queue.Queue[str | None]) -> None:
    """Move the lines of a process's output to a queue (``None`` marks the end); runs in a thread.

    Args:
        stream: output stream of the process.
        lines: queue that receives every line, then ``None`` at the end of the stream.
    """
    for line in stream:
        lines.put(line)
    lines.put(None)


def tool_line(
    state: dict[str, Any], on_event: Callable[[dict[str, Any]], None] | None, text: str, log: LogSink
) -> None:
    """Handle one output line of a tool process (export, pre-annotation): log it and keep its outcome.

    ``prediction`` events are not written to the log; plain text lines are, and the last three are kept for
    the error message.

    Args:
        state: mutable state of the process (``results``, ``tail``, ``error`` with ``error_code`` and
            ``error_params``).
        on_event: function that receives every JSON event of the process.
        text: the line without its line break.
        log: open log file.
    """
    try:
        event = json.loads(text)
    except ValueError:
        event = None
    if not (isinstance(event, dict) and event.get("event") == "prediction"):
        log.write(text + "\n")
        log.flush()
    if not isinstance(event, dict):
        if text.strip():
            state["tail"] = [*state["tail"], text.strip()][-3:]  # for the error message
        return
    if on_event is not None:
        on_event(event)
    if event.get("event") == "done":
        state["results"] = event.get("results") or {}
    elif event.get("event") == "error":
        state["error"] = str(event.get("message", "error"))
        params = event.get("params")
        state["error_code"] = str(event.get("code") or "")
        state["error_params"] = dict(params) if isinstance(params, dict) else {}


def send_message(update: Callable[..., Any], message: str) -> None:
    """Show a set-up message (environment preparation) through ``update(message=...)``.

    Args:
        update: function that stores the status fields.
        message: text to show.
    """
    update(message=message)


class ProcessRunner:
    """What the training runs, exports and predictions share: the processes, the queue and the projects.

    ``TrainingRunner`` sets every attribute below in its ``__init__``.
    """

    environment: TrainingEnvironment
    tmp_root: Path
    _project_dir: Callable[[int], Path]
    _project_lookup: Callable[[int], Any] | None
    _scripts: Callable[[str], Path]
    _poll: float
    _closing: bool = False  # set by the runner when the app stops
    _jobs: JobManager
    _lane: Callable[[str], str]
    _lock: threading.RLock
    _export_procs: dict[tuple[int, int, str], subprocess.Popen[str]]
    _pre_jobs: dict[tuple[int, int], str]

    def _project(self, project_id: int) -> Any:
        """The project (type and classes), read from its folder when no lookup was given.

        Args:
            project_id: id of the project.

        Returns:
            The project.
        """
        if self._project_lookup is not None:
            return self._project_lookup(project_id)
        return ProjectStore(self._project_dir(project_id).parent).get(project_id)

    def _run_export(
        self,
        project_id: int,
        number: int,
        fmt: str,
        cmd: list[str],
        tmp: Path,
        log_file: Path,
        progress: Progress,
        on_event: Callable[[dict[str, Any]], None] | None = None,
        what: str = "export",
    ) -> dict[str, Any]:
        """Run a tool process (export, pre-annotation); returns the ``done`` event's results.

        ``on_event`` receives every JSON event; ``prediction`` lines are not written to the log.

        Args:
            project_id: id of the project.
            number: number of the model (export) or of the pre-annotation run.
            fmt: export format, or ``"predict"`` for a pre-annotation (part of the process key).
            cmd: command line of the process.
            tmp: temporary folder (working directory and download cache).
            log_file: file that receives the process output.
            progress: progress handle of the job (checked for cancellation).
            on_event: function that receives every JSON event of the process.
            what: name of the process in the error message.

        Returns:
            The ``results`` of the ``done`` event.

        Raises:
            RunnerError: the process failed, reported an error (with its code, when it gave one) or ended
                without results.
            Cancelled: the job was canceled (the process tree is killed).
        """
        key = (project_id, number, fmt)
        state: dict[str, Any] = {"results": None, "error": "", "tail": []}
        try:
            code = self._run_process(
                cmd, tmp, log_file, progress, self._export_procs, key, partial(tool_line, state, on_event)
            )
        finally:
            with self._lock:
                self._export_procs.pop(key, None)
        if code != 0 and not state["error"]:
            self._settle_stop(progress)
            detail = f" Last output: {' | '.join(state['tail'])}" if state["tail"] else ""
            raise stopped_error(what, code, detail)
        if code != 0 or state["error"] or state["results"] is None:
            raise RunnerError(
                state["error"] or f"The {what} process ended without results.",
                state.get("error_code", ""),
                state.get("error_params"),
            )
        return dict(state["results"])

    def _settle_stop(self, progress: Progress) -> None:
        """Wait :data:`STOP_GRACE` seconds before a process that stopped by itself fails its job (#3810).

        Stopping the whole tree of the server (a closed console, ``taskkill /T``) can end the worker an
        instant before the server. Failing the job at once would record ``process_stopped`` and the next start
        would not see the job as cut by the stop; waiting lets the server die first, so the job stays running
        and the next start resumes it. A stop of the app during the wait makes the job interrupted.

        Args:
            progress: progress handle of the job (checked for cancellation).

        Raises:
            Cancelled: the job was canceled or the app is stopping.
        """
        deadline = time.monotonic() + STOP_GRACE
        while True:
            progress.check()
            if self._closing:
                raise Cancelled
            left = deadline - time.monotonic()
            if left <= 0:
                return
            time.sleep(min(self._poll, left))

    def _run_process[K](
        self,
        cmd: list[str],
        tmp: Path,
        log_file: Path,
        progress: Progress,
        procs: dict[K, subprocess.Popen[str]],
        key: K,
        on_line: Callable[[str, LogSink], None],
        device: str = "",
    ) -> int:
        """Run a worker or tool process and give each output line to ``on_line`` until the process ends.

        The process is registered in ``procs`` under ``key`` (so that it can be canceled); the caller removes
        it when it needs to. It gets this server's process id (``PARENT_VAR``) and ends itself when this
        server is gone (``workers/parent_watch.py``, #1931).

        Args:
            cmd: command line of the process.
            tmp: temporary folder (working directory and download cache).
            log_file: file that receives the process output (opened for appending).
            progress: progress handle of the job (checked for cancellation).
            procs: registry of the running processes.
            key: key of the process in ``procs``.
            on_line: function called with each clean piece of the output (no terminal codes, a JSON event
                apart from the text before it, #2640) and the log (of which only the last of a run of progress
                bar lines is kept).
            device: the device chosen for the process; ``cpu`` hides the GPUs from it (:func:`device_env`).

        Returns:
            The exit code of the process.

        Raises:
            Cancelled: the job was canceled (the process tree is killed).
        """
        creation = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
        with log_file.open("a", encoding="utf-8", errors="replace") as file:
            log = BarLog(file)
            proc = subprocess.Popen(
                cmd,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                stdin=subprocess.DEVNULL,
                text=True,
                encoding="utf-8",
                errors="replace",
                cwd=tmp,
                env={
                    **os.environ,
                    **download_env(tmp),
                    **thread_env(),
                    **weights_cache.env(tmp),
                    **device_env(device),
                    PARENT_VAR: str(os.getpid()),
                },
                creationflags=creation,
            )
            orphans.record_worker(proc, tmp)
            with self._lock:
                procs[key] = proc
            lines: queue.Queue[str | None] = queue.Queue()

            assert proc.stdout is not None
            reader = threading.Thread(target=pump_lines, args=(proc.stdout, lines), daemon=True)
            reader.start()
            try:
                while True:
                    progress.check()
                    try:
                        line = lines.get(timeout=self._poll)
                    except queue.Empty:
                        continue
                    if line is None:
                        break
                    for piece in split_line(line.rstrip("\r\n")):
                        on_line(piece, log)
                code = proc.wait()
                progress.check()  # a canceled job also ends its pipe: do not report it as a failure
            except BaseException:
                kill_tree(proc)
                raise
            finally:
                reader.join(timeout=2)
                log.finish()
        return code

    @staticmethod
    def _record_downloads(update: Callable[..., Any], tmp: Path) -> None:
        """Delete a job's temporary folder and record on the job what it had downloaded (``downloads``).

        Args:
            update: writes fields on the run or pre-annotation run.
            tmp: the temporary folder of the job.
        """
        report = downloads.clean(tmp, remove_tree, weights_cache.added(tmp))
        try:
            update(downloads=report)
        except (KeyError, RunNotFound, preannotate.RunNotFound):
            pass  # the run was deleted meanwhile
        except Exception:  # noqa: BLE001 - the outcome of the job is already recorded
            LOG.exception("Could not record the downloads of %s", tmp.name)
