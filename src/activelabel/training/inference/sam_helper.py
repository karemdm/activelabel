"""The warm process of click-to-segment (#1665): one worker per model and device, kept loaded between clicks.

Loading SAM takes seconds; each click must answer at once. :class:`SamHelper` starts
``training/workers/sam_click.py`` in the training environment, waits for its ``ready`` line and then sends
one JSON request per line and reads the matching ``reply``. Requests are answered one at a time (a lock), so
the clicks of two tabs never mix. As in the Continuous Learning, the clicks have a worker of their own
(:data:`DECODER`) next to the one that encodes the images (:data:`ENCODER`): a click never waits behind the
encoding of the next images (#3321), and on the processor the two share the threads
(:func:`helper_threads`). The decoder is loaded in the background as soon as images are prepared
(:meth:`SamHelper.warm`), next to the encoder; a click that comes while it still loads goes to the encoder
(``sam_click.clicker``), so it never waits for a network to load. :class:`Helpers` keeps
one helper per model, weights, device and role, and stops a helper that had no request for
:data:`IDLE_SECONDS` (the annotator was left) or when the annotator closes (``POST /api/sam/close``). The
worker also ends by itself when the server is gone (``workers/parent_watch.py``).
"""

from __future__ import annotations

import json
import logging
import os
import queue
import subprocess
import tempfile
import threading
import time
from pathlib import Path
from typing import Any

from activelabel.core.errors import CodedError
from activelabel.core.storage import RUN_SPEC_FILE
from activelabel.core.threads import cpu_threads
from activelabel.training.environment import orphans, weights_cache
from activelabel.training.environment.processes import PARENT_VAR, download_env, pump_lines, thread_env
from activelabel.training.environment.shell import remove_tree

LOG = logging.getLogger(__name__)
#: A helper with no request for this long is stopped (the annotator was left without closing).
IDLE_SECONDS = 600.0
WAIT_STEP = 0.2  # how often a wait for a load looks at the worker, in seconds
#: Longest wait for the network to load.
LOAD_SECONDS = 300.0
#: Longest wait for one answer (an encode on a slow CPU included).
ANSWER_SECONDS = 300.0
#: The worker of the clicks (the prompt encoder and the mask decoder on a cached embedding).
DECODER = "decoder"
#: The worker of the images (the image encoder).
ENCODER = "encoder"
#: Threads of the decoder on the processor; the encoder of the next images keeps the rest.
DECODER_THREADS = 2


def helper_threads(role: str, cores: int | None = None) -> int:
    """Share the threads of the processor between the decoder and the encoder, which run side by side.

    Args:
        role: :data:`DECODER` or :data:`ENCODER`.
        cores: the threads of the machine; None asks the system.

    Returns:
        :data:`DECODER_THREADS` for the decoder and the rest of the worker threads for the encoder (at least
        1 each).
    """
    total = cpu_threads(cores)
    if role == DECODER:
        return min(DECODER_THREADS, total)
    return max(1, total - DECODER_THREADS)


class SamHelper:
    """One warm worker process (click-to-segment, and the texts of the text search, #3642).

    Args:
        python: the Python of the training environment.
        script: ``sam_click.py`` (or ``embed_text.py`` with ``serve``).
        spec: what the worker reads (``model``, ``weights``, ``device``, ``fake``).
        tmp_root: where its temporary folder is made.
        log_file: file that receives the worker's other output.
        threads: the threads it may use on the processor; None takes every core but one.
        prefix: the start of the name of its temporary folder; one of
            :data:`~activelabel.training.environment.weights_cache.ALWAYS_CACHED` reads the weights from the
            weights cache of the workspace, where the job that downloaded them left them.
    """

    def __init__(
        self,
        python: Path,
        script: Path,
        spec: dict[str, Any],
        tmp_root: Path,
        log_file: Path,
        threads: int | None = None,
        prefix: str = "sam-click-",
    ) -> None:
        self.python, self.script, self.spec = python, script, spec
        self.tmp_root, self.log_file, self.threads, self.prefix = tmp_root, log_file, threads, prefix
        self.lock = threading.Lock()
        self.proc: subprocess.Popen[str] | None = None
        self.lines: queue.Queue[str | None] = queue.Queue()
        self.tmp: Path | None = None
        self.used = time.monotonic()
        self.count = 0
        self.stops = 0  # how many times the worker was stopped (a load in the background checks it)
        self.loaded = False  # the network is loaded and the worker answers
        self.loading = False  # a load runs in the background (:meth:`warm`)

    def alive(self) -> bool:
        """Whether the worker process runs.

        Returns:
            True while it runs.
        """
        return self.proc is not None and self.proc.poll() is None

    def start(self) -> None:
        """Start the worker and wait until its network is loaded.

        Raises:
            CodedError: ``sam_unavailable`` when it fails to load (its message says why).
        """
        self.tmp_root.mkdir(parents=True, exist_ok=True)
        self.tmp = Path(tempfile.mkdtemp(prefix=self.prefix, dir=self.tmp_root))
        spec_file = self.tmp / RUN_SPEC_FILE
        spec_file.write_text(json.dumps(self.spec), encoding="utf-8")
        self.log_file.parent.mkdir(parents=True, exist_ok=True)
        env = {**os.environ, **download_env(self.tmp), **thread_env(self.threads)}
        if self.prefix.startswith(weights_cache.ALWAYS_CACHED):
            env.update(weights_cache.env(self.tmp))
        env[PARENT_VAR] = str(os.getpid())
        env["HF_HUB_OFFLINE"] = env["TRANSFORMERS_OFFLINE"] = "1"  # the weights are local files
        creation = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
        with self.log_file.open("a", encoding="utf-8", errors="replace") as log:
            self.proc = subprocess.Popen(
                [str(self.python), str(self.script), str(spec_file)],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=log,
                text=True,
                encoding="utf-8",
                errors="replace",
                cwd=self.tmp,
                env=env,
                creationflags=creation,
            )
        orphans.record_worker(self.proc, self.tmp)
        assert self.proc.stdout is not None
        threading.Thread(target=pump_lines, args=(self.proc.stdout, self.lines), daemon=True).start()
        event = self._next_event(LOAD_SECONDS)
        if event.get("event") != "ready":
            self.stop()
            raise CodedError("sam_unavailable", str(event.get("message") or "SAM did not start."))
        self.loaded = True

    def ready(self) -> bool:
        """Whether the worker runs with its network loaded (a request is answered without a load).

        Returns:
            True when it is loaded and running.
        """
        return self.loaded and self.alive()

    def warm(self) -> None:
        """Start loading the worker in the background, unless it runs already.

        A load that fails is only logged: the next request starts the worker again and reports why.
        """
        if not self.alive() and not self.loading:
            self.loading = True
            threading.Thread(target=self._load, daemon=True).start()

    def wait_loaded(self, seconds: float) -> bool:
        """Wait until a load in the background ends, at most some seconds (one long request, #3496).

        Args:
            seconds: the longest wait.

        Returns:
            True when the worker runs with its network loaded.
        """
        deadline = time.monotonic() + seconds
        while self.loading and not self.ready() and time.monotonic() < deadline:
            time.sleep(WAIT_STEP)
        return self.ready()

    def _load(self) -> None:
        """Start the worker if it is not running (the thread of :meth:`warm`); a stop asked meanwhile wins."""
        stops = self.stops
        try:
            with self.lock:
                if self.alive():
                    return
                try:
                    self.start()
                except CodedError as exc:
                    LOG.info("sam_click: the decoder did not load in advance: %s", exc)
                if self.stops != stops:  # the annotator closed while it loaded: no worker is left behind
                    self.stop()
        finally:
            self.loading = False

    def _next_event(self, seconds: float) -> dict[str, Any]:
        """The next JSON line of the worker (other output goes to the log).

        Args:
            seconds: longest wait.

        Returns:
            The event; ``{"event": "error"}`` when the worker ended or did not answer in time.
        """
        end = time.monotonic() + seconds
        while (left := end - time.monotonic()) > 0:
            try:
                line = self.lines.get(timeout=left)
            except queue.Empty:
                break
            if line is None:
                return {"event": "error", "message": "SAM stopped."}
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                LOG.info("sam_click: %s", line)
                continue
            if isinstance(event, dict):
                return event
        return {"event": "error", "message": "SAM did not answer in time."}

    def request(self, op: str, **fields: Any) -> dict[str, Any]:
        """Send one request and wait for its answer (the worker is started first if needed).

        Args:
            op: ``encode`` or ``decode``.
            **fields: the fields of the request.

        Returns:
            The answer, without ``event`` and ``id``; ``{error, message}`` for a request the worker refused.

        Raises:
            CodedError: ``sam_unavailable`` when the worker cannot start or stopped.
        """
        with self.lock:
            if not self.alive():
                self.start()
            assert self.proc is not None and self.proc.stdin is not None
            self.count += 1
            self.used = time.monotonic()
            try:
                self.proc.stdin.write(json.dumps({"id": self.count, "op": op, **fields}) + "\n")
                self.proc.stdin.flush()
            except OSError as exc:
                self.stop()
                raise CodedError("sam_unavailable", "SAM stopped.") from exc
            while True:
                event = self._next_event(ANSWER_SECONDS)
                if event.get("event") == "error":
                    self.stop()
                    raise CodedError("sam_unavailable", str(event.get("message") or "SAM stopped."))
                if event.get("event") == "reply" and event.get("id") == self.count:
                    self.used = time.monotonic()
                    return {k: v for k, v in event.items() if k not in ("event", "id")}

    def stop(self) -> bool:
        """Stop the worker and remove its temporary folder.

        Returns:
            True when it was running.
        """
        self.stops += 1
        self.loaded = False
        proc, self.proc = self.proc, None
        running = proc is not None and proc.poll() is None
        if proc is not None:
            try:
                if proc.stdin is not None:
                    proc.stdin.write(json.dumps({"op": "stop"}) + "\n")
                    proc.stdin.close()
                proc.wait(timeout=5)
            except (OSError, ValueError, subprocess.TimeoutExpired):
                proc.kill()
        if self.tmp is not None:
            remove_tree(self.tmp)
            self.tmp = None
        return running


class Helpers:
    """The warm workers of the server, by model, weights, device and role, with the stop on inactivity."""

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.helpers: dict[tuple[str, ...], SamHelper] = {}
        self.watcher: threading.Timer | None = None

    def get(self, key: tuple[str, ...], make: Any) -> SamHelper:
        """The helper of a key, made with ``make()`` the first time.

        Args:
            key: ``(model, weights, device, role)``.
            make: builds the :class:`SamHelper`.

        Returns:
            The helper (its worker starts at the first request).
        """
        with self.lock:
            helper = self.helpers.get(key)
            if helper is None:
                helper = self.helpers[key] = make()
            self._watch()
            return helper

    def find(self, key: tuple[str, ...]) -> SamHelper | None:
        """The helper of a key, if one was made.

        Args:
            key: ``(model, weights, device, role)``.

        Returns:
            The helper, or None.
        """
        with self.lock:
            return self.helpers.get(key)

    def _watch(self) -> None:
        """Check again for idle helpers in a while (the caller holds the lock)."""
        if self.watcher is None:
            self.watcher = threading.Timer(IDLE_SECONDS / 4, self.stop_idle)
            self.watcher.daemon = True
            self.watcher.start()

    def stop_idle(self, now: float | None = None) -> int:
        """Stop the helpers that had no request for :data:`IDLE_SECONDS`.

        Args:
            now: the time to compare with (``time.monotonic()``; tests give another).

        Returns:
            How many were stopped.
        """
        moment = time.monotonic() if now is None else now
        with self.lock:
            self.watcher = None
            idle = [k for k, h in self.helpers.items() if moment - h.used >= IDLE_SECONDS]
            gone = [self.helpers.pop(k) for k in idle]
            if self.helpers:
                self._watch()
        return sum(1 for helper in gone if helper.stop())

    def close(self) -> int:
        """Stop every helper (the annotator closed, or the server stops).

        Returns:
            How many workers were running.
        """
        with self.lock:
            gone, self.helpers = list(self.helpers.values()), {}
            if self.watcher is not None:
                self.watcher.cancel()
                self.watcher = None
        return sum(1 for helper in gone if helper.stop())


#: The warm workers of this server.
HELPERS = Helpers()
