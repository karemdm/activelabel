"""Tasks of a project: packages of images split into jobs (see docs/TASKS.md).

Stored in ``<project>/tasks.json``. Jobs are not stored: they are derived from the task image
order and its ``job_size``. Named ``tasks_store`` to avoid confusion with :mod:`activelabel.labels.tasks`
(the annotation type) and :mod:`activelabel.jobs.jobs` (background processing).
"""

from __future__ import annotations

import re
import time
from collections.abc import Iterable, Iterator
from contextlib import contextmanager
from dataclasses import asdict, dataclass, field, replace
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from activelabel.core.errors import CodedError, ConflictError, RecordNotFound
from activelabel.core.locks import folder_lock_registry
from activelabel.core.storage import (
    RACY_NANOSECONDS,
    cached_read,
    check_shape,
    damaged,
    file_stamp,
    known_fields,
    now,
    read_json,
    write_json,
)
from activelabel.core.textcheck import has_control_characters
from activelabel.images.manifest import Manifest

MAX_NAME = 100
MAX_JOB_SIZE = 100_000
STALE_UPLOAD_SECONDS = 1800  # an open task with no new chunk for this long was cut off
_DEFAULT_NAME = re.compile(r"task (\d+)", re.IGNORECASE)

_lock_for = folder_lock_registry()
# (tasks.json, its stamp, the stamp of images.json) found with no image outside a task: not looked at again
# while neither file changes (and not while one just changed), so a read of the tasks does not list every
# image each time (#3646)
_PLACED: set[tuple[Path, tuple[int, int], tuple[int, int]]] = set()
MAX_PLACED = 64


class TaskNotFound(RecordNotFound):
    """No task with this id."""

    KIND = ("task_not_found", "This task does not exist.")


class TaskClosed(Exception):
    """Images cannot be added: the task is closed."""


@dataclass
class TaskJob:
    """A fixed-size chunk of a task.

    Attributes:
        n: job number, 1-based.
        first: 1-based position in the task of its first image.
        last: 1-based position in the task of its last image.
        image_ids: ids of its images, in task order.
    """

    n: int
    first: int
    last: int
    image_ids: list[str]


@dataclass
class ImageTask:
    """A package of images added together.

    Attributes:
        id: automatic, sequential, never reused.
        name: free text.
        created: ISO time (UTC).
        job_size: images per job, or None for a single job with every image.
        images: image ids in upload order.
        open: True while a chunked upload may still append images.
        incomplete: True when the upload was cut off (the page was closed, the connection lost): the task
            was closed by the app, not by the browser, so it may lack images.
        touched: ISO time (UTC) of the last chunk of an open task; empty once it is closed.
        source: for a task made from a video, ``{"video", "start", "stop", "step", "fps"}``.
        job_sizes: images each job still holds, set once images are deleted so that a job keeps the images
            it had (a deleted one only leaves it); None while the jobs are the plain chunks (#2987).
    """

    id: int
    name: str
    created: str
    job_size: int | None = None
    images: list[str] = field(default_factory=list)
    open: bool = False
    source: dict[str, Any] | None = None
    incomplete: bool = False
    touched: str = ""
    job_sizes: list[int] | None = None

    def as_dict(self) -> dict[str, Any]:
        """JSON-ready form.

        Returns:
            The task as the dict stored in ``tasks.json``.
        """
        return asdict(self)


def _last_touch(task: ImageTask) -> datetime:
    """When the last chunk of a task came (its creation for a task saved without the mark).

    Args:
        task: the task.

    Returns:
        The time of its last chunk (a time saved without a zone counts as UTC).
    """
    found = datetime.fromisoformat(task.touched or task.created)
    return found if found.tzinfo is not None else found.replace(tzinfo=UTC)


def is_stale(task: ImageTask, max_age: float) -> bool:
    """Whether an open task's upload was cut off: no new chunk for ``max_age`` seconds.

    Args:
        task: the task.
        max_age: seconds without a new chunk after which an open task counts as cut off.

    Returns:
        True for an open task whose last chunk is that old.
    """
    return task.open and _last_touch(task) <= datetime.now(UTC) - timedelta(seconds=max_age)


def as_shown(task: ImageTask, max_age: float) -> ImageTask:
    """A task as a reader should see it, without saving anything (#903).

    A cut-off upload (:func:`is_stale`) shows closed and incomplete, as :meth:`TaskStore.close_stale` will
    save it at the next change; reading never writes.

    Args:
        task: the task as saved.
        max_age: see :func:`is_stale`.

    Returns:
        The task, or a closed and incomplete copy of it.
    """
    return replace(task, open=False, incomplete=True, touched="") if is_stale(task, max_age) else task


def is_cut_off_empty(task: ImageTask, max_age: float) -> bool:
    """Whether a task is a cut-off upload that added no image (:meth:`TaskStore.close_stale` removes it).

    Args:
        task: the task as saved.
        max_age: see :func:`is_stale`.

    Returns:
        True for such a task: the readers leave it out (#1828).
    """
    return not task.images and is_stale(task, max_age)


def _task(item: dict[str, Any]) -> ImageTask:
    """A task from an item of ``tasks.json`` as parsed, with its own copies of the list and dict.

    Args:
        item: one task of the parsed file (shared by :func:`activelabel.core.storage.cached_read`: unchanged).

    Returns:
        A new task the caller may change freely.
    """
    found = known_fields(ImageTask, item)
    found["images"] = list(found.get("images") or [])
    if isinstance(found.get("source"), dict):
        found["source"] = dict(found["source"])
    if isinstance(found.get("job_sizes"), list):
        found["job_sizes"] = list(found["job_sizes"])
    return ImageTask(**found)


def check_job_size(job_size: Any) -> int | None:
    """Validate "images per job".

    Args:
        job_size: the value as received (a number, or None for a single job).

    Returns:
        ``job_size`` unchanged when valid.

    Raises:
        CodedError: ``job_size_invalid``: not a whole number from 1 to ``MAX_JOB_SIZE`` (and not None).
    """
    if job_size is None:
        return None
    if isinstance(job_size, bool) or not isinstance(job_size, int) or not 1 <= job_size <= MAX_JOB_SIZE:
        raise CodedError(
            "job_size_invalid",
            f"Images per job must be a whole number from 1 to {MAX_JOB_SIZE} (or empty).",
            max=MAX_JOB_SIZE,
        )
    return job_size


def _job_sizes(task: ImageTask) -> list[int]:
    """How many images each job holds, an emptied job counted as 0 (it keeps its number).

    Args:
        task: the task.

    Returns:
        ``job_sizes`` when it still matches the images, else the plain chunks of ``job_size``.
    """
    total = len(task.images)
    if task.job_sizes and sum(task.job_sizes) == total:
        return list(task.job_sizes)
    size = task.job_size or total
    return [min(size, total - start) for start in range(0, total, size)] if total else []


def jobs(task: ImageTask) -> list[TaskJob]:
    """Jobs of a task: chunks of ``job_size`` images (one job with everything when it is None).

    Once images were deleted (``job_sizes``) each job keeps its own images and a job left empty disappears,
    the others keeping their numbers (#2987).

    Args:
        task: the task.

    Returns:
        Its jobs in order; none when the task has no images.
    """
    found: list[TaskJob] = []
    start = 0
    for k, size in enumerate(_job_sizes(task)):
        if size:
            found.append(TaskJob(k + 1, start + 1, start + size, task.images[start : start + size]))
        start += size
    return found


def default_name(tasks: Iterable[ImageTask]) -> str:
    """The automatic name of a new task: ``Task <n>``, one more than the highest number the tasks have.

    The number comes from the tasks that exist, not from the ids: an upload that added nothing (its task
    is removed again) or a deleted task does not use up a number.

    Args:
        tasks: the tasks the project has.

    Returns:
        ``Task 1`` when no task is named like that, else the next number.
    """
    numbers = [int(m[1]) for t in tasks if (m := _DEFAULT_NAME.fullmatch(t.name))]
    return f"Task {max(numbers, default=0) + 1}"


def clean_name(name: str) -> str:
    """Strip a task name.

    Args:
        name: the name as typed.

    Returns:
        The name without spaces around.

    Raises:
        CodedError: ``task_name_empty``, ``task_name_too_long`` or ``control_characters``.
    """
    name = name.strip()
    if not name:
        raise CodedError("task_name_empty", "Give the task a name.")
    if len(name) > MAX_NAME:
        raise CodedError(
            "task_name_too_long", f"The name is too long (max {MAX_NAME} characters).", max=MAX_NAME
        )
    if has_control_characters(name):
        raise CodedError("control_characters", "The name cannot contain control characters.")
    return name


class TaskStore:
    """Tasks of one project, saved in ``<project>/tasks.json``."""

    def __init__(self, project_dir: Path) -> None:
        """Open the tasks of a project.

        Args:
            project_dir: the project's folder.
        """
        self.project_dir = project_dir
        self.path = project_dir / "tasks.json"
        self._lock = _lock_for(self.path)

    @contextmanager
    def locked(self) -> Iterator[None]:
        """Hold the project's task lock (re-entrant): ingest and task registration are then atomic."""
        with self._lock:
            yield

    # -- persistence ------------------------------------------------------------
    def _read(self, registering: Iterable[str] = ()) -> tuple[int, list[ImageTask]]:
        """Tasks as saved, migrating a project that has images but no tasks.json.

        Images in no task are put in a new closed task, except ``registering`` (ids the caller is
        about to place itself).

        Args:
            registering: image ids the caller is about to place in a task itself.

        Returns:
            The id the next task gets, and the tasks.

        Raises:
            DamagedFile: ``tasks.json`` is not an object with ``next_id`` and the list of tasks.
        """
        data = cached_read(self.path, read_json)  # parsed again only when the file changed (#902)
        if data is None:
            records = Manifest(self.project_dir).all()
            if not records:
                return 1, []
            tasks = [ImageTask(1, "Task 1", now(), None, [r.id for r in records])]
            self._write(2, tasks)
            return 2, tasks
        check_shape(self.path, data, dict, ("next_id", "tasks"))
        try:
            next_id, tasks = int(data["next_id"]), [_task(t) for t in data["tasks"]]
        except (KeyError, TypeError, ValueError) as exc:  # a task without its fields, a next_id not a number
            raise damaged(self.path, repr(exc)) from exc
        tasks_stamp, images_stamp = file_stamp(self.path), file_stamp(self.project_dir / "images.json")
        known = (self.path.resolve(), tasks_stamp, images_stamp) if tasks_stamp and images_stamp else None
        if known is not None and known in _PLACED:
            return next_id, tasks
        placed = {i for t in tasks for i in t.images} | set(registering)
        orphans = [i for i in Manifest(self.project_dir).ids() if i not in placed]
        settled = known is not None and time.time_ns() - max(known[1][0], known[2][0]) >= RACY_NANOSECONDS
        if not orphans and known is not None and settled:
            if len(_PLACED) >= MAX_PLACED:
                _PLACED.clear()
            _PLACED.add(known)
        if orphans:  # images added by code that does not know about tasks
            tasks.append(ImageTask(next_id, default_name(tasks), now(), None, orphans))
            next_id += 1
            self._write(next_id, tasks)
        return next_id, tasks

    def _write(self, next_id: int, tasks: list[ImageTask]) -> None:
        """Save the tasks.

        Args:
            next_id: the id the next task gets.
            tasks: every task of the project.
        """
        write_json(self.path, {"next_id": next_id, "tasks": [t.as_dict() for t in tasks]}, indent=None)

    def load(self) -> list[ImageTask]:
        """Every task, in creation order (runs the migration on first read).

        A reader never waits for a long upload: while another thread holds the lock (ingest holds it for
        a whole upload) the tasks are read as last saved (the file is replaced atomically). Images not
        registered yet are then not shown, and the migration of orphans waits for a quiet moment.

        Returns:
            The tasks.
        """
        if not self._lock.acquire(blocking=False):
            data = cached_read(self.path, read_json)
            return [_task(t) for t in data["tasks"]] if data else []
        try:
            return self._read()[1]
        finally:
            self._lock.release()

    def ensure(self) -> None:
        """Make sure tasks.json exists (migrating when there are images), before new images are stored."""
        with self._lock:
            self._read()
            if not self.path.exists():
                self._write(1, [])

    def next_id(self) -> int:
        """The id the next task will get (never reused).

        Returns:
            The id.
        """
        with self._lock:
            return self._read()[0]

    def get(self, task_id: int) -> ImageTask:
        """One task.

        Args:
            task_id: the task.

        Returns:
            The task.

        Raises:
            TaskNotFound: unknown id.
        """
        for task in self.load():
            if task.id == task_id:
                return task
        raise TaskNotFound(task_id)

    def task_of(self, image_id: str, registering: Iterable[str] = ()) -> ImageTask | None:
        """The task that holds an image, or None.

        Args:
            image_id: the image.
            registering: image ids the caller is about to place in a task itself: read under the lock,
                they are not put in a new task as images in no task would be.

        Returns:
            The task, or None when no task holds it.
        """
        if registering:
            with self._lock:
                tasks = self._read(registering)[1]
        else:
            tasks = self.load()
        return next((t for t in tasks if image_id in t.images), None)

    def check_name_free(self, name: str, own_id: int | None = None) -> None:
        """Refuse a name another task of the project already has (case does not matter).

        Args:
            name: the name wanted.
            own_id: the task being renamed, which may keep its own name; None for a new task.

        Raises:
            ConflictError: ``task_name_taken`` (HTTP 409, like the other names already taken).
        """
        wanted = name.strip().lower()
        for task in self.load():
            if task.id != own_id and task.name.lower() == wanted:
                raise ConflictError(
                    "task_name_taken", f"A task named '{task.name}' already exists.", name=task.name
                )

    def _unique(self, name: str, tasks: list[ImageTask]) -> str:
        """``name``, or ``name (2)``, ``name (3)``... when another task has it (tasks made by imports).

        Args:
            name: the name wanted.
            tasks: the tasks that already exist.

        Returns:
            A name no task in ``tasks`` has.
        """
        taken = {t.name.lower() for t in tasks}
        candidate, n = name, 1
        while candidate.lower() in taken:
            n += 1
            candidate = f"{name} ({n})"
        return candidate

    # -- changes ----------------------------------------------------------------
    def create(
        self,
        name: str | None = None,
        job_size: int | None = None,
        images: list[str] | None = None,
        *,
        open: bool = False,
        source: dict[str, Any] | None = None,
    ) -> ImageTask:
        """Create a task with the next free id (default name "Task <id>"); other open tasks are closed.

        An open task that holds no image (an upload cut off before it added any) is removed instead.

        A name another task already has gets a number added (``Name (2)``): callers that must refuse
        a repeated name call :meth:`check_name_free` first (the API does, before storing images).

        Args:
            name: the name; None for "Task <id>".
            job_size: images per job, or None for a single job.
            images: ids of the images in the task, in order.
            open: True while a chunked upload may still append images.
            source: for a task made from a video, where it came from.

        Returns:
            The new task.

        Raises:
            CodedError: empty or too long name; invalid ``job_size``.
        """
        name = clean_name(name) if name is not None else None
        job_size = check_job_size(job_size)
        with self._lock:
            next_id, tasks = self._read(images or ())
            # an upload still open when another task starts was cut off; one that added nothing goes (#1828)
            tasks = [t for t in tasks if t.images or not t.open]
            for other in tasks:
                other.incomplete = other.incomplete or other.open
                other.open = False
                other.touched = ""
            name = self._unique(name, tasks) if name else default_name(tasks)
            task = ImageTask(next_id, name, now(), job_size, list(images or []), open, source, touched=now())
            tasks.append(task)
            self._write(next_id + 1, tasks)
            return task

    def _change(
        self, task_id: int, registering: Iterable[str] = ()
    ) -> tuple[int, list[ImageTask], ImageTask]:
        """Read the tasks and pick one, for a change that is then written back.

        Args:
            task_id: the task to change.
            registering: image ids the caller is about to place itself (see :meth:`_read`).

        Returns:
            The next id, every task, and the task to change.

        Raises:
            TaskNotFound: unknown id.
        """
        next_id, tasks = self._read(registering)
        for task in tasks:
            if task.id == task_id:
                return next_id, tasks, task
        raise TaskNotFound(task_id)

    def append(self, task_id: int, image_ids: list[str]) -> ImageTask:
        """Add images at the end of an open task.

        Args:
            task_id: the task.
            image_ids: the images to add (ones already in it are skipped).

        Returns:
            The task after the change.

        Raises:
            TaskNotFound: unknown id.
            TaskClosed: the task is closed.
        """
        with self._lock:
            next_id, tasks, task = self._change(task_id, image_ids)
            if not task.open:
                raise TaskClosed(task_id)
            known = set(task.images)
            task.images.extend(i for i in dict.fromkeys(image_ids) if i not in known)
            task.touched = now()
            self._write(next_id, tasks)
            return task

    def set_source(self, task_id: int, source: dict[str, Any]) -> ImageTask:
        """Record the video a task was made from.

        Args:
            task_id: the task.
            source: ``{"video", "start", "stop", "step", "fps"}``.

        Returns:
            The task after the change.

        Raises:
            TaskNotFound: unknown id.
        """
        with self._lock:
            next_id, tasks, task = self._change(task_id)
            task.source = source
            self._write(next_id, tasks)
            return task

    def close(self, task_id: int) -> ImageTask:
        """Fix the images of a task (no more appends).

        Args:
            task_id: the task.

        Returns:
            The task after the change.

        Raises:
            TaskNotFound: unknown id.
        """
        with self._lock:
            next_id, tasks, task = self._change(task_id)
            task.open = False
            task.touched = ""
            self._write(next_id, tasks)
            return task

    def close_stale(self, max_age: float) -> list[ImageTask]:
        """Close the open tasks whose last chunk is older than ``max_age`` seconds and mark them incomplete.

        A chunked upload that stopped (the page was closed, the connection lost, the service restarted)
        would leave its task open for good; the next change of the tasks (another chunk, a sync plan) closes
        them, and the task list shows them closed already (:func:`as_shown`). Never waits: while
        another thread holds the lock (an upload is being stored) nothing is changed.

        Args:
            max_age: seconds without a new chunk after which an open task counts as cut off; 0 closes every
                open task.

        Returns:
            The tasks that were closed (a cut-off upload that added no image is removed instead, #1828).
        """
        if not self._lock.acquire(blocking=False):
            return []
        try:
            next_id, tasks = self._read()
            stale = [t for t in tasks if is_stale(t, max_age)]
            for task in stale:
                task.open, task.incomplete, task.touched = False, True, ""
            if stale:
                self._write(next_id, [t for t in tasks if t.images or t not in stale])
            return [t for t in stale if t.images]
        finally:
            self._lock.release()

    def rename(self, task_id: int, name: str) -> ImageTask:
        """Change the name of a task.

        Args:
            task_id: the task.
            name: the new name.

        Returns:
            The task after the change.

        Raises:
            TaskNotFound: unknown id.
            CodedError: empty, too long or repeated name.
        """
        name = clean_name(name)
        with self._lock:
            self.check_name_free(name, task_id)
            next_id, tasks, task = self._change(task_id)
            task.name = name
            self._write(next_id, tasks)
            return task

    def follow_jobs(self, task_id: int, sizes: list[int]) -> ImageTask:
        """Make the jobs of a task the jobs the annotation tool made for it, in order.

        A task sent for the first time keeps its jobs there when the tool takes them as they are; an
        emptied job then goes away and the numbers close up. When the tool cut the task in chunks of
        ``job_size`` instead, the jobs here are cut the same way, so job N is the same images on both
        sides (#4317).

        Args:
            task_id: the task.
            sizes: the images of each job in the tool, in order.

        Returns:
            The task after the change.

        Raises:
            TaskNotFound: unknown id.
        """
        with self._lock:
            next_id, tasks, task = self._change(task_id)
            size = task.job_size or len(task.images) or 1
            plain = [min(size, len(task.images) - s) for s in range(0, len(task.images), size)]
            wanted = None if sizes == plain or sum(sizes) != len(task.images) else list(sizes)
            if task.job_sizes != wanted:
                task.job_sizes = wanted
                self._write(next_id, tasks)
            return task

    def delete(self, task_id: int) -> list[str]:
        """Remove a task.

        Args:
            task_id: the task.

        Returns:
            Its image ids (the caller deletes the images).

        Raises:
            TaskNotFound: unknown id.
        """
        with self._lock:
            next_id, tasks, task = self._change(task_id)
            self._write(next_id, [t for t in tasks if t.id != task_id])
            return list(task.images)

    def remove_images(self, image_ids: list[str]) -> int:
        """Take images out of their tasks; a task left empty is removed.

        The jobs are not cut again: each keeps its images minus the deleted ones (#2987).

        Args:
            image_ids: the images to take out.

        Returns:
            How many images were removed.
        """
        gone = set(image_ids)
        with self._lock:
            next_id, tasks = self._read()
            removed = 0
            kept: list[ImageTask] = []
            for task in tasks:
                before = len(task.images)
                if any(i in gone for i in task.images):
                    sizes, start = [], 0
                    for size in _job_sizes(task):
                        sizes.append(sum(i not in gone for i in task.images[start : start + size]))
                        start += size
                    task.job_sizes = sizes
                task.images = [i for i in task.images if i not in gone]
                removed += before - len(task.images)
                if task.images or before == 0:
                    kept.append(task)
            if removed:
                self._write(next_id, kept)
            return removed
