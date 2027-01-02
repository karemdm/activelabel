"""Objects shared by every request: settings, projects and jobs."""

from __future__ import annotations

from collections.abc import Callable, Iterator
from contextlib import contextmanager
from functools import partial
from typing import Any

from fastapi import Request

from activelabel.core.config import Settings
from activelabel.images.manifest import Manifest
from activelabel.jobs import time_limit
from activelabel.jobs.history import JobHistory
from activelabel.jobs.jobs import BUSY, BUSY_MESSAGE, Job, JobManager
from activelabel.jobs.scheduler import Limits, Queued, Scheduler
from activelabel.training.runs.runner import TrainingRunner
from activelabel.web.core.errors import ApiError
from activelabel.workspace.projects import Project, ProjectNotFound, ProjectStore

#: Jobs that leave the project as it is (an export writes a zip, a thumbnail rebuild only touches the cache):
#: finishing one does not move "Updated".
READ_ONLY_JOBS = frozenset({"project_export", "dataset_export", "images_export", "rebuild_thumbnails"})
#: Jobs that rewrite the labels of the project (a synchronization or an annotation session applied): the
#: annotator waits for them (#3860); any other job (analysis, import, video to task...) lets it save.
LABEL_WRITING_JOBS = frozenset({"sync_apply", "annotate_pull"})


class AppState:
    """Service state, kept in ``app.state.activelabel``."""

    def __init__(self, settings: Settings, jobs: JobManager | None = None) -> None:
        """Build the settings-dependent services: stores, global queue, job manager and training runner.

        Args:
            settings: The settings of the application.
            jobs: The job manager (a new one on the app's global queue when omitted; an injected one brings
                its own queue).
        """
        self.settings = settings
        self.store = ProjectStore(settings.projects_dir)
        self.history = JobHistory(
            settings.workspace / "jobs" / "history.jsonl", project_name=self._project_name
        )
        if jobs is None:
            self.scheduler = Scheduler(
                settings.workspace / "queue.json", Limits(cpu=settings.queue_cpu, gpu=settings.queue_gpu)
            )
            self.jobs = JobManager(scheduler=self.scheduler, history=self.history)
        else:
            self.jobs = jobs
            self.scheduler = jobs.scheduler
            if jobs.history is None:
                jobs.history = self.history
        self.scheduler.on_finished(self.job_finished)
        # the limit of the model processes, read when each one starts (#4057)
        self.scheduler.time_limit = partial(time_limit.minutes, settings.workspace)
        self.runner = TrainingRunner(
            settings.workspace,
            self.store.dir,
            lambda: [p.id for p in self.store.list()],
            project=self.store.get,
            scheduler=self.scheduler,
            history=self.history,
        )

    def _project_name(self, project_id: int) -> str:
        """The name of a project, for the job history (kept with the job, so it outlives the project).

        Args:
            project_id: Id of the project (0 for a job of no project).

        Returns:
            The name, or '' when the project does not exist.
        """
        try:
            return self.store.get(project_id).name if project_id else ""
        except ProjectNotFound:
            return ""

    def job_finished(self, job: Queued) -> None:
        """Move the ``updated`` time of the job's project, unless the job only read it (an export).

        Args:
            job: The job that ended, on the global queue.
        """
        if job.kind not in READ_ONLY_JOBS:
            self.store.touch(job.project_id)

    def project(self, project_id: int) -> Project:
        """A project, or HTTP 404 with a readable message.

        Args:
            project_id: Id of the project.

        Returns:
            The project.
        """
        return self.store.get(project_id)

    def manifest(self, project_id: int) -> Manifest:
        """Images of an existing project (HTTP 404 when the project does not exist).

        Args:
            project_id: Id of the project.

        Returns:
            The image manifest of the project.
        """
        self.project(project_id)
        return Manifest(self.store.dir(project_id))

    def manifest_with_images(self, project_id: int) -> Manifest:
        """Images of a project that has at least one active image (HTTP 400 otherwise).

        Args:
            project_id: Id of the project.

        Returns:
            The image manifest of the project.

        Raises:
            ApiError: 400 ``all_images_excluded`` when the project has images but every one is excluded
                (``count`` says how many), 400 ``no_images`` when it has none.
        """
        manifest = self.manifest(project_id)
        if not manifest.active():
            excluded = len(manifest.all())
            if excluded:
                raise ApiError(
                    400,
                    "all_images_excluded",
                    "Every image of the project is excluded: restore some first (Excluded tab of Curation).",
                    count=excluded,
                )
            raise ApiError(400, "no_images", "Add images to the project first (Images step).")
        return manifest

    def busy(self, project_id: int, training: bool = False) -> None:
        """HTTP 409 when the project has a job queued or running.

        With ``training`` a training run, ONNX export or pre-annotation of the project counts too
        (use it before deleting the project or its images).

        Args:
            project_id: Id of the project.
            training: Also count training runs, exports and pre-annotations.
        """
        if self.jobs.active(project_id):
            raise ApiError(409, BUSY, BUSY_MESSAGE)
        if training and self.runner.has_active(project_id):
            raise self.busy_training_error(self.scheduler.snapshot(project_id)["items"], project_id)

    def busy_training_error(self, items: list[dict[str, Any]], project_id: int | None = None) -> ApiError:
        """HTTP 409 ``busy_training`` naming the job that holds the queue.

        Args:
            items: Queue items (:meth:`Scheduler.snapshot`) that block the action; the first one is named.
            project_id: Project to name when ``items`` is empty (the run is active but not in the snapshot).

        Returns:
            The error, with the job's ``job`` kind (translated in the UI) and ``project`` name as params.
        """
        item: dict[str, Any] = items[0] if items else {"project_id": project_id}
        kind = str(item.get("kind") or "training")
        try:
            project = self.store.get(int(item["project_id"])).name
        except (KeyError, TypeError, ValueError, ProjectNotFound):
            project = "-"
        return ApiError(
            409,
            "busy_training",
            f"Wait for the job '{kind}' of project '{project}' to finish, or cancel it.",
            job=kind,
            project=project,
        )

    @contextmanager
    def idle(self, project_id: int, training: bool = False) -> Iterator[None]:
        """Hold the project's admission lock, check it is idle (:meth:`busy`) and act inside the block.

        A request that writes the project's files directly (delete, restore, apply...) does it inside this
        block, so no job is queued between the check and the write (:meth:`JobManager.submit_if_idle` takes
        the same lock).

        Args:
            project_id: Id of the project.
            training: Also count training runs, exports and pre-annotations.

        Yields:
            Nothing: the block runs with the lock held.
        """
        with self.jobs.admission(project_id):
            self.busy(project_id, training)
            yield

    @contextmanager
    def labels_free(self, project_id: int) -> Iterator[None]:
        """Hold the project's admission lock and check no job rewrites its labels, then act inside the block.

        Saving labels in the annotator only waits for the jobs of :data:`LABEL_WRITING_JOBS`; the revision of
        each image already protects a label from two writers (#3860).

        Args:
            project_id: Id of the project.

        Yields:
            Nothing: the block runs with the lock held.

        Raises:
            ApiError: 409 ``busy_labels`` naming the job (``job``: its kind).
        """
        with self.jobs.admission(project_id):
            writer = next((j for j in self.jobs.active(project_id) if j.kind in LABEL_WRITING_JOBS), None)
            if writer is not None:
                raise ApiError(
                    409,
                    "busy_labels",
                    f"The job '{writer.kind}' is rewriting the labels of this project: wait for it to "
                    "finish, or cancel it, then save again.",
                    job=writer.kind,
                )
            yield

    @contextmanager
    def existing(self, project_id: int) -> Iterator[None]:
        """Hold the project's admission lock with the project known to exist, for a small write of its files.

        A delete moves the project folder under the same lock, so a tag or a saved filter written inside this
        block never makes the folder of a deleted project again (#4533); it answers 404 instead.

        Args:
            project_id: Id of the project.

        Yields:
            Nothing: the block runs with the lock held and the project known to exist.
        """
        with self.jobs.admission(project_id):
            self.project(project_id)
            yield

    @contextmanager
    def starting(self, project_id: int) -> Iterator[None]:
        """Hold the project's admission lock to start a training run, an export or a pre-annotation.

        Unlike :meth:`idle` it does not refuse a project that already has jobs (runs queue behind each other),
        but it waits for a delete or restore in progress and fails with 404 when the project is gone by then,
        so no job starts on a deleted project. While it is held, a delete or restore waits and then gets
        409 ``busy_training``.

        Args:
            project_id: Id of the project.

        Yields:
            Nothing: the block runs with the lock held and the project known to exist.
        """
        with self.jobs.admission(project_id):
            self.project(project_id)
            yield

    def find_job(self, job_id: str) -> dict[str, Any] | None:
        """One job of any kind: in memory (of the job manager or of the runner) or ended before a restart.

        Args:
            job_id: Id of the job.

        Returns:
            The job as JSON-ready data, or None when no one knows it.
        """
        try:
            return self.jobs.get(job_id).as_dict()
        except KeyError:
            pass
        job = self.runner.tool_job(job_id)
        return job.as_dict() if job is not None else self.history.get(job_id)

    def job_records(self) -> list[dict[str, Any]]:
        """Every job known: those in memory and those of the history, each once, newest first.

        Returns:
            The jobs as JSON-ready data; a job still in memory wins over its line in the history, except
            for the project name the history recorded with it.
        """
        records = {entry["id"]: entry for entry in self.history.list()}
        for job in (*self.jobs.list(), *self.runner.jobs()):
            recorded = records.get(job.id, {}).get("project_name")
            records[job.id] = job.as_dict() | ({"project_name": recorded} if recorded else {})
        return sorted(records.values(), key=lambda j: str(j.get("created", "")), reverse=True)

    def forget_finished(self, match: Callable[[dict[str, Any]], bool]) -> int:
        """Take finished jobs out of the Activity: from the job manager, the runner and the history on disk.

        Args:
            match: Tells, for a finished job (as JSON-ready data), whether it goes.

        Returns:
            How many different jobs were taken out.
        """
        gone = {*self.history.forget(match), *self.jobs.forget(match), *self.runner.forget_finished(match)}
        return len(gone)

    def cancel_job(self, job_id: str) -> Job:
        """Cancel a waiting or running job of any kind, whoever owns it (the cancel path of the interface).

        A job of the runner (training run, pre-annotation, export, curation analysis, masks from boxes...) is
        canceled as from its own page (:meth:`TrainingRunner.cancel_job`); any other job is one of the job
        manager (imports, CVAT sync...) and is asked to stop.

        Args:
            job_id: Id of the job.

        Returns:
            The job after the request.

        Raises:
            KeyError: no job has this id.
        """
        if self.runner.cancel_job(job_id):
            job = self.runner.tool_job(job_id)
            if job is not None:
                return job
        return self.jobs.cancel(job_id)


def get_state(request: Request) -> Any:
    """FastAPI dependency: the service state.

    Args:
        request: The request.

    Returns:
        The state of the application.
    """
    return request.app.state.activelabel
