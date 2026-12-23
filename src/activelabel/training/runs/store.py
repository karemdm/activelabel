"""Training runs on disk: ``<project>/runs/r<N>/`` (see docs/TRAINING.md).

Files of a run: ``config.yaml``, ``run.json`` (status, times, children), ``metrics.jsonl`` (one
line per epoch), ``results.json``. Numbers are never reused (a counter file).
"""

from __future__ import annotations

import builtins
import copy
import json
import shutil
import threading
from pathlib import Path
from typing import Any

from activelabel.core.errors import CodedError, ConflictError, NotFoundError
from activelabel.core.locks import folder_lock_registry
from activelabel.core.storage import now, read_json, retry, write_json, write_text
from activelabel.jobs.jobs import CANCELLED, DONE, FAILED, QUEUED, RUNNING
from activelabel.training.runs.config import RunConfig

STATUSES = (QUEUED, RUNNING, DONE, FAILED, CANCELLED)
#: File of a run folder (and of a model folder) with the ``pip freeze`` of the training environment it ran in.
ENVIRONMENT_FILE = "environment.txt"
#: Weights and optimizer state a failed or cancelled run resumes from; a finished run drops it (#1775).
CHECKPOINT = "last.pt"
#: Longest name, note and tag of a run (characters) and most tags a run keeps.
MAX_NAME = 80
MAX_NOTE = 500
MAX_TAG = 30
MAX_TAGS = 10

_lock_for = folder_lock_registry()
#: ``config.yaml`` read before, by path, with the modification time and size it had (#1775): a long runs list
#: reads every configuration on each call. Emptied when it holds :data:`_CONFIG_CACHE_MAX` files.
_CONFIG_CACHE: dict[str, tuple[tuple[int, int], RunConfig]] = {}
_CONFIG_CACHE_MAX = 4096


def _cached_config(file: Path) -> RunConfig:
    """The configuration in a ``config.yaml``, parsed again only when the file changed.

    Args:
        file: the ``config.yaml`` of a run.

    Returns:
        A copy of the configuration (the caller may change it).

    Raises:
        OSError: the file cannot be read.
        ConfigError: invalid YAML or content.
    """
    info = file.stat()
    stamp = (info.st_mtime_ns, info.st_size)
    hit = _CONFIG_CACHE.get(str(file))
    if hit is None or hit[0] != stamp:
        if len(_CONFIG_CACHE) >= _CONFIG_CACHE_MAX:
            _CONFIG_CACHE.clear()
        hit = (stamp, RunConfig.from_yaml(file.read_text(encoding="utf-8")))
        _CONFIG_CACHE[str(file)] = hit
    return copy.deepcopy(hit[1])


def read_jsonl(file: Path) -> list[dict[str, Any]]:
    """Lines of a JSON-lines file (none when it is missing; a half-written last line is skipped).

    Args:
        file: path of the file.

    Returns:
        The parsed lines; lines that are not valid JSON are skipped.
    """
    if not file.exists():
        return []
    out = []
    for line in file.read_text(encoding="utf-8").splitlines():
        try:
            out.append(json.loads(line))
        except ValueError:
            continue
    return out


def _no_labels() -> dict[str, Any]:
    """The name, note and tags of a run that has none yet (new lists each time).

    Returns:
        ``{name: "", note: "", tags: []}``.
    """
    return {"name": "", "note": "", "tags": []}


def with_labels(run: dict[str, Any]) -> dict[str, Any]:
    """A run with its name, note and tags (an old ``run.json`` has none: they are empty).

    Args:
        run: the ``run.json`` content.

    Returns:
        A copy with ``name``, ``note`` and ``tags`` always present.
    """
    return {**_no_labels(), **run}


def _text(value: Any, limit: int, code: str) -> str:
    """A trimmed text of at most ``limit`` characters.

    Args:
        value: the text sent (``None`` counts as empty).
        limit: most characters allowed.
        code: error code when it is too long.

    Returns:
        The text without the spaces around it.

    Raises:
        CodedError: ``run_text_invalid`` when it is not text, or ``code`` when it is too long.
    """
    if value is None:
        return ""
    if not isinstance(value, str):
        raise CodedError("run_text_invalid", "The name and the note of a run are text.")
    text = value.strip()
    if len(text) > limit:
        raise CodedError(code, f"At most {limit} characters.", max=limit)
    return text


def clean_tags(value: Any) -> list[str]:
    """Tags of a run: trimmed, without empty ones or repeats (letter case ignored, the first spelling stays).

    Args:
        value: the list sent (``None`` counts as no tags).

    Returns:
        The clean tags, in the order given.

    Raises:
        CodedError: ``run_tags_invalid`` when it is not a list of text, ``run_tag_too_long`` or
            ``run_tags_too_many`` when a limit is passed.
    """
    if value is None:
        return []
    if not isinstance(value, list) or not all(isinstance(t, str) for t in value):
        raise CodedError("run_tags_invalid", "The tags of a run are a list of text.")
    out: dict[str, str] = {}
    for raw in value:
        tag = " ".join(raw.split())
        if len(tag) > MAX_TAG:
            raise CodedError("run_tag_too_long", f"A tag has at most {MAX_TAG} characters.", max=MAX_TAG)
        if tag:
            out.setdefault(tag.casefold(), tag)
    if len(out) > MAX_TAGS:
        raise CodedError("run_tags_too_many", f"At most {MAX_TAGS} tags.", max=MAX_TAGS)
    return list(out.values())


class RunNotFound(NotFoundError, KeyError):
    """No run with this number.

    Still a ``KeyError`` for code that looks a record up; the web layer answers 404 ``run_not_found``.
    """

    def __init__(
        self, ref: object = "", code: str = "run_not_found", message: str = "This run does not exist."
    ) -> None:
        """Build the error with its code and text (fixed, unless a subclass gives its own).

        Args:
            ref: what was looked up (kept for the log, not in the text).
            code: stable code the interface translates.
            message: English text.
        """
        super().__init__(code, message)
        self.ref = ref


class ChildNotFound(RunNotFound):
    """No training (child) with this id in the run."""

    def __init__(self, ref: object = "") -> None:
        """Build the error with its fixed code and text.

        Args:
            ref: what was looked up (kept for the log, not in the text).
        """
        super().__init__(ref, "child_not_found", "This training does not exist.")


class RunBusy(ConflictError):
    """The run is running and cannot be deleted (HTTP 409 ``run_running`` at the web layer)."""

    def __init__(self, ref: object = "") -> None:
        """Build the error with its fixed code and text.

        Args:
            ref: the run number (kept for the log, not in the text).
        """
        super().__init__("run_running", "This run is running: cancel it before deleting.")
        self.ref = ref


class RunStore:
    """Runs of one project."""

    def __init__(self, project_dir: Path) -> None:
        """Open the runs of a project.

        Args:
            project_dir: folder of the project (the runs are in ``runs/`` inside it).
        """
        self.dir = project_dir / "runs"
        self._lock = _lock_for(self.dir)

    @property
    def lock(self) -> threading.RLock:
        """The lock of the project's runs (re-entrant), for a change made of several steps.

        Returns:
            The lock every store object of this project shares.
        """
        return self._lock

    def path(self, number: int) -> Path:
        """Folder of a run.

        Args:
            number: number of the run.

        Returns:
            ``runs/r<number>`` (it may not exist).
        """
        return self.dir / f"r{number}"

    def drop_checkpoints(self, number: int) -> int:
        """Delete the checkpoints (``last.pt``) of a run and of its child runs; its ``best.pt`` stays.

        A finished run is never resumed, and its checkpoint (the weights plus the optimizer state) can
        take more disk than the weights it keeps (#1775).

        Args:
            number: number of the run.

        Returns:
            The bytes freed.
        """
        freed = 0
        for file in self.path(number).rglob(CHECKPOINT):
            if file.is_file():
                freed += file.stat().st_size
                file.unlink(missing_ok=True)
        return freed

    def numbers(self) -> list[int]:
        """Numbers of the run folders, oldest first (even when a ``run.json`` is damaged).

        Returns:
            The run numbers (empty when there is no ``runs/`` folder).
        """
        if not self.dir.exists():
            return []
        return sorted(int(p.name[1:]) for p in self.dir.glob("r*") if p.is_dir() and p.name[1:].isdigit())

    def require(self, number: int) -> Path:
        """Folder of a run that exists.

        Args:
            number: number of the run.

        Returns:
            The folder of the run.

        Raises:
            RunNotFound: the run has no ``run.json``.
        """
        folder = self.path(number)
        if not (folder / "run.json").exists():
            raise RunNotFound(number)
        return folder

    def create(self, config: RunConfig, device: str = "auto") -> dict[str, Any]:
        """Store a new run as queued, with the next number.

        Args:
            config: configuration of the run (saved as ``config.yaml``).
            device: the device the run trains on (``devices.py``), kept as ``device_choice``.

        Returns:
            The new ``run.json`` content.
        """
        with self._lock:
            counter_file = self.dir / "counter.json"
            counter = int((read_json(counter_file, {}) or {}).get("next", 1))
            number = max([counter, *[n + 1 for n in self.numbers()]])
            folder = self.path(number)
            folder.mkdir(parents=True)
            write_text(folder / "config.yaml", config.to_yaml())
            run = {
                "number": number,
                "status": QUEUED,
                "created": now(),
                "children": [],
                "device_choice": device,
                **_no_labels(),
            }
            write_json(folder / "run.json", run)
            write_json(counter_file, {"next": number + 1})
        return run

    def get(self, number: int) -> dict[str, Any]:
        """The ``run.json`` of a run.

        Args:
            number: number of the run.

        Returns:
            The run as a dict.

        Raises:
            RunNotFound: unknown number.
        """
        return with_labels(read_json(self.require(number) / "run.json"))

    def config(self, number: int) -> RunConfig:
        """The saved configuration of a run.

        Args:
            number: number of the run.

        Returns:
            The configuration read from ``config.yaml``.

        Raises:
            RunNotFound: unknown number.
        """
        return _cached_config(self.require(number) / "config.yaml")

    def list(self) -> list[dict[str, Any]]:
        """``run.json`` of every run, newest first.

        Returns:
            One dict per run (a run whose ``run.json`` is empty or missing is left out).
        """
        out = []
        for n in reversed(self.numbers()):
            data = read_json(self.path(n) / "run.json")
            if data:
                out.append(with_labels(data))
        return out

    def update(self, number: int, **fields: Any) -> dict[str, Any]:
        """Change fields of ``run.json`` atomically (``number`` and ``created`` stay).

        Args:
            number: number of the run.
            **fields: fields to set; ``number`` and ``created`` are ignored.

        Returns:
            The run after the change.

        Raises:
            RunNotFound: unknown number.
            ValueError: unknown status.
        """
        if "status" in fields and fields["status"] not in STATUSES:
            raise ValueError(f"Unknown status '{fields['status']}'.")
        with self._lock:
            run = self.get(number)
            run.update({k: v for k, v in fields.items() if k not in ("number", "created")})
            write_json(self.path(number) / "run.json", run)
        return run

    def describe(self, number: int, **fields: Any) -> dict[str, Any]:
        """Change the name, the note and the tags of a run (any status; the fields not given stay).

        Args:
            number: number of the run.
            **fields: ``name``, ``note`` and ``tags``; other fields are ignored.

        Returns:
            The run after the change.

        Raises:
            RunNotFound: unknown number.
            CodedError: a field is not text, or is longer than its limit.
        """
        clean: dict[str, Any] = {}
        if "name" in fields:
            clean["name"] = _text(fields["name"], MAX_NAME, "run_name_too_long")
        if "note" in fields:
            clean["note"] = _text(fields["note"], MAX_NOTE, "run_note_too_long")
        if "tags" in fields:
            clean["tags"] = clean_tags(fields["tags"])
        return self.update(number, **clean)

    def update_child(
        self, number: int, index: int, top: dict[str, Any] | None = None, **fields: Any
    ) -> dict[str, Any]:
        """Change fields of one child of a grid or K-fold run (and ``top`` fields of the run itself).

        Args:
            number: number of the run.
            index: position of the child in ``children``.
            top: fields to set on the run itself (``number`` and ``created`` are ignored).
            **fields: fields to set on the child.

        Returns:
            The run after the change.

        Raises:
            RunNotFound: unknown number.
            IndexError: no child at ``index``.
        """
        with self._lock:
            run = self.get(number)
            children = list(run.get("children") or [])
            children[index] = {**children[index], **fields}
            run["children"] = children
            run.update({k: v for k, v in (top or {}).items() if k not in ("number", "created")})
            write_json(self.path(number) / "run.json", run)
        return run

    def child_path(self, number: int, child: str) -> Path:
        """Folder of a child (``c1``, ``c2``...) of a grid or K-fold run.

        Args:
            number: number of the run.
            child: id of the child (``c<N>``).

        Returns:
            The folder of the child.

        Raises:
            RunNotFound: unknown run or child.
        """
        folder = self.require(number) / child
        if not (child.startswith("c") and child[1:].isdigit() and (folder / "config.yaml").exists()):
            raise RunNotFound(f"{number}/{child}")
        return folder

    def child_config(self, number: int, child: str) -> RunConfig:
        """Configuration of one child (single mode, one fold).

        Args:
            number: number of the run.
            child: id of the child (``c<N>``).

        Returns:
            The configuration read from the child's ``config.yaml``.

        Raises:
            RunNotFound: unknown run or child.
        """
        text = (self.child_path(number, child) / "config.yaml").read_text(encoding="utf-8")
        return RunConfig.from_yaml(text)

    def metrics(self, number: int, child: str | None = None) -> builtins.list[dict[str, Any]]:
        """Lines of ``metrics.jsonl`` (empty before training; a half-written last line is skipped).

        Args:
            number: number of the run.
            child: id of the child, or ``None`` for the run itself.

        Returns:
            One dict per epoch line.

        Raises:
            RunNotFound: unknown run or child.
        """
        folder = self.child_path(number, child) if child else self.require(number)
        return read_jsonl(folder / "metrics.jsonl")

    def results(self, number: int, child: str | None = None) -> dict[str, Any] | None:
        """``results.json`` of a finished run (or child), or ``None``.

        Args:
            number: number of the run.
            child: id of the child, or ``None`` for the run itself.

        Returns:
            The results, or ``None`` when the file is missing.

        Raises:
            RunNotFound: unknown run or child.
        """
        folder = self.child_path(number, child) if child else self.require(number)
        return read_json(folder / "results.json")

    def delete(self, number: int) -> None:
        """Remove a run and its files (its number is not reused).

        Args:
            number: number of the run.

        Raises:
            RunNotFound: unknown number.
            RunBusy: the run is running.
            OSError: a file of the run is in use (nothing was removed).
        """
        with self._lock:
            if self.get(number)["status"] == RUNNING:
                raise RunBusy(number)
            # renamed first: if a file is in use the rename fails and the run stays whole
            trash = self.dir / f".deleting-r{number}"
            shutil.rmtree(trash, ignore_errors=True)
            retry(lambda: self.path(number).rename(trash))
        for folder in self.dir.glob(".deleting-r*"):  # this one and what an earlier deletion left
            shutil.rmtree(folder, ignore_errors=True)
