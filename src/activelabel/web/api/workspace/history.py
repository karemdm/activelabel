"""Activity history endpoint: finished trainings, versions and jobs of every project, filtered and paged."""

from __future__ import annotations

import os
import re
import threading
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Query

from activelabel.core.constants import DONE, FAILED, FINISHED
from activelabel.core.storage import DamagedFile
from activelabel.datasets.store import DatasetStore
from activelabel.jobs.jobs import is_internal
from activelabel.training.catalog.registry import get_model
from activelabel.training.runs.auto_resume import restart_note
from activelabel.training.runs.listing import best_value, duration_ms
from activelabel.training.runs.store import RunStore
from activelabel.web.core import project_trash
from activelabel.web.core.api_common import QUERY_ONLY_KNOWN, STATE, OffsetQuery
from activelabel.web.core.state import AppState
from activelabel.workspace.projects import Project, ProjectNotFound

router = APIRouter(prefix="/api")

# The "type" of an event; the jobs of a kind not listed here are "other"
JOB_TYPES = {
    "import_folder": "import",
    "import_project": "import",
    "video_task": "import",
    "annotations_import": "import",
    "analyze": "curation",
    "similarity": "map",
    "clustering": "map",
    "similarity_fiftyone": "map",
    "uniqueness": "map",
    "mistakenness": "curation",
    "evaluation": "model",
    "gradcam": "model",
    "own_check": "model",
    "batch_prediction": "model",
    "box_masks": "preannotate",
    "sam_prepare": "preannotate",
    "preannotate": "preannotate",
    "sync_plan": "sync",
    "sync_apply": "sync",
    "annotate_send": "sync",
    "annotate_pull": "sync",
    "export": "export",
    "dataset_export": "export",
    "images_export": "export",
    "project_export": "export",
}
EventType = Literal[
    "training", "version", "import", "map", "curation", "preannotate", "model", "sync", "export", "other"
]
PERIOD_DAYS = {"today": 1, "7d": 7, "30d": 30}
RUN_STATUS = {"done": DONE, "failed": FAILED, "cancelled": "cancelled"}
StatusFilter = Literal["all", "failed", "done", "stopped"]
_SAVED_ID = re.compile(r"(run|version)-(\d+)-\d+")  # the id of a training or a data version of a project

#: The runs of each project already read, by runs folder, with the signature of their ``run.json`` (#2583).
_RUNS_KEPT: dict[Path, tuple[tuple[tuple[str, int, int], ...], list[dict[str, Any]]]] = {}
_RUNS_LOCK = threading.Lock()


def _runs_signature(runs_dir: Path) -> tuple[tuple[str, int, int], ...]:
    """Name, modification time and size of the ``run.json`` of each run folder (a stat each, no file read).

    Args:
        runs_dir: The ``runs`` folder of a project.

    Returns:
        One entry per run folder that has a ``run.json``; empty without the folder.
    """
    found = []
    try:
        entries = list(os.scandir(runs_dir))
    except OSError:
        return ()
    for entry in entries:
        try:
            stat = os.stat(os.path.join(entry.path, "run.json"))
        except OSError:
            continue
        found.append((entry.name, stat.st_mtime_ns, stat.st_size))
    return tuple(sorted(found))


def _runs_of(folder: Path) -> list[dict[str, Any]]:
    """The runs of a project (``RunStore.list``), read again only when a ``run.json`` changed.

    The history is asked on every page (the failures badge): without this every run of every project was read
    each time.

    Args:
        folder: The project folder.

    Returns:
        The runs, newest first (the list kept: callers only read it).

    Raises:
        DamagedFile: A ``run.json`` cannot be read.
    """
    store = RunStore(folder)
    signature = _runs_signature(store.dir)
    with _RUNS_LOCK:
        kept = _RUNS_KEPT.get(store.dir)
    if kept is not None and kept[0] == signature:
        return kept[1]
    runs = store.list()
    with _RUNS_LOCK:
        _RUNS_KEPT[store.dir] = (signature, runs)
    return runs


def forget_runs(folder: Path) -> None:
    """Drop the runs kept for a project folder (the project was deleted: nothing asks for them again).

    Args:
        folder: The project folder.
    """
    with _RUNS_LOCK:
        _RUNS_KEPT.pop(RunStore(folder).dir, None)


def _passes_status(event: dict[str, Any], status: str) -> bool:
    """Whether an event matches the status filter.

    Args:
        event: An event of the history.
        status: ``all``, ``failed`` (failures only), ``done`` (finished work, data versions apart) or
            ``stopped`` (failed or canceled).

    Returns:
        True when the event is kept.
    """
    if status == "failed":
        return event["status"] == FAILED
    if status == "done":
        return event["status"] == DONE and event["type"] != "version"
    if status == "stopped":
        return event["status"] in (FAILED, "cancelled")
    return True


def _seconds_between(start: str, end: str) -> float | None:
    """Seconds from one ISO 8601 moment to another.

    Args:
        start: When it began (may be empty).
        end: When it ended.

    Returns:
        The seconds, or None when either moment is missing or unreadable, or the end is before the start.
    """
    try:
        seconds = (datetime.fromisoformat(end) - datetime.fromisoformat(start)).total_seconds()
    except ValueError:
        return None
    return seconds if seconds >= 0 else None


def _event(
    project: Project | None, project_id: int, kind: str, event_type: str, when: str, status: str, **extra: Any
) -> dict[str, Any]:
    """One event of the history.

    Args:
        project: The project, or None when it no longer exists (or the event belongs to no project).
        project_id: Id of the project the event was recorded for (0 for none).
        kind: What happened, as the interface names it (a run, a version or the kind of a job).
        event_type: One of ``EventType``.
        when: When it ended (ISO 8601, UTC).
        status: ``done``, ``failed`` or ``cancelled``.
        **extra: ``result`` (a short, structured outcome), ``params`` (what the job started with),
            ``project_name`` (the name the project had when the job ended, for when it is gone),
            ``trashed_name`` (the name its copy in the Trash keeps, which comes first), ``error``
            (and ``error_code`` / ``error_params``, which the interface translates), ``id``, ``started``
            (when it began) and ``duration`` (seconds, when it is not the time from ``started`` to ``when``).

    Returns:
        The event; ``project_deleted`` is true when the project no longer exists (its ``project_name`` is then
            the name of its copy in the Trash (``project_trashed`` true), else the name the job recorded, or
            empty for an older one). ``started`` and
        ``duration`` (seconds) are empty / None when the start is unknown.
    """
    started = str(extra.get("started") or "")
    trashed = str(extra.get("trashed_name") or "") if project is None else ""
    return {
        "kind": kind,
        "type": event_type,
        "when": when,
        "started": started,
        "duration": extra["duration"] if "duration" in extra else _seconds_between(started, when),
        "status": status,
        "project_id": project_id,
        "project_name": project.name if project else trashed or str(extra.get("project_name") or ""),
        "project_trashed": bool(trashed),
        "project_deleted": bool(project_id) and project is None,
        "result": extra.get("result", {}),
        "params": extra.get("params", {}),
        "error": str(extra.get("error", "")).strip().splitlines()[0] if extra.get("error") else "",
        "error_code": str(extra.get("error_code") or ""),
        "error_params": extra.get("error_params") or {},
        "id": extra.get("id", ""),
    }


def _sources(event_type: str | None, status: str) -> tuple[bool, bool]:
    """Whether the filters can keep a training and a data version: a project's files are read only if needed.

    Args:
        event_type: The type asked for (None for every type).
        status: The status filter (a version is always ``done`` and only ``all`` keeps it).

    Returns:
        ``(runs, versions)``: True when that kind of event can pass the filters.
    """
    runs = event_type in (None, "training")
    versions = event_type in (None, "version") and status == "all"
    return runs, versions


def _run_params(run: dict[str, Any]) -> dict[str, Any]:
    """What the Activity reads of a run besides its status: paused (#3435) or resumed by a restart (#3436).

    Args:
        run: The run record.

    Returns:
        The ``params`` of its event.
    """
    return {**({"paused": True} if run.get("paused") else {}), **restart_note(run)}


def _resumed_duration(run: dict[str, Any]) -> dict[str, float | None]:
    """The duration of a resumed run as the list of runs says it, with the time before it stopped (#3643).

    Args:
        run: The run record.

    Returns:
        ``{"duration": seconds}`` for a resumed run; empty for any other, which counts from its
        start (#3264).
    """
    if run.get("trained_before_ms") is None:
        return {}
    ms = duration_ms(run)
    return {"duration": None if ms is None else ms / 1000}


def _run_metric(store: RunStore, run: dict[str, Any]) -> str:
    """The metric a run is selected by: the one its worker named, else its configuration's, else its model's.

    Args:
        store: The runs of the project.
        run: The run record.

    Returns:
        The metric, or "" when unknown (a damaged configuration, a model that left the catalog).
    """
    if run.get("selection"):
        return str(run["selection"])
    try:
        config = store.config(run["number"])  # cached while config.yaml does not change
    except (OSError, ValueError, KeyError):
        return ""
    spec = get_model(config.model) if not config.metric else None
    return config.metric or (spec.default_metric() if spec is not None else "")


def _run_result(store: RunStore, run: dict[str, Any]) -> dict[str, Any]:
    """What the Activity says of a training (#4613): its best value and epochs, or what a paused one kept.

    Args:
        store: The runs of the project.
        run: The run record.

    Returns:
        ``{number}`` with, for a finished run, ``best`` and ``metric`` (when it has a best value) and
        ``epochs`` (the epochs it trained); for a paused one, ``kept`` (the epochs its checkpoint holds)
        and ``epochs`` (the epochs it plans), as the CL's Activity says what a paused job kept.
    """
    result: dict[str, Any] = {"number": run["number"]}
    epoch, planned, kept = run.get("epoch"), run.get("epochs"), run.get("checkpoint_epoch")
    if run.get("paused"):
        if isinstance(kept, int) and isinstance(planned, int) and planned > 0:
            result.update(kept=kept, epochs=planned)
        return result
    if run.get("status") != DONE:
        return result
    if isinstance(epoch, int) and epoch > 0:
        result["epochs"] = epoch
    value, metric = best_value(run), _run_metric(store, run)
    if value is not None and metric:
        result.update(best=value, metric=metric)
    return result


def _version_parts(version: dict[str, Any]) -> dict[str, int]:
    """The images of each part of a data version (#4613), as the list of versions counts them.

    Args:
        version: The summary of the version (``DatasetStore.versions``).

    Returns:
        ``{part: images}`` for the parts that have a count, in the order train, val, test.
    """
    stats = version.get("stats") or {}
    counts = {part: (stats.get(part) or {}).get("images") for part in ("train", "val", "test")}
    return {part: n for part, n in counts.items() if isinstance(n, int)}


def _project_events(
    state: AppState, project: Project, sources: tuple[bool, bool] = (True, True)
) -> list[dict[str, Any]]:
    """Finished trainings and data versions saved in a project.

    Args:
        state: The shared state of the application.
        project: The project.
        sources: Whether to read the trainings and the versions (see :func:`_sources`).

    Returns:
        The events (a damaged store gives none).
    """
    folder = state.store.dir(project.id)
    store = RunStore(folder)
    events = []
    try:
        runs = _runs_of(folder) if sources[0] else []
        # only the dates: no label counts (#1953)
        versions = DatasetStore(folder).versions(stale=False) if sources[1] else []
    except DamagedFile:
        return []
    for run in runs:
        if run.get("status") in RUN_STATUS:
            number = run["number"]
            events.append(
                _event(
                    project,
                    project.id,
                    "training",
                    "training",
                    run.get("finished") or run["created"],
                    RUN_STATUS[run["status"]],
                    result=_run_result(store, run),
                    params=_run_params(run),
                    error=run.get("error", ""),
                    error_code=run.get("error_code", ""),
                    error_params=run.get("error_params", {}),
                    started=run.get("started") or run["created"],  # as the list of runs counts it (#3264)
                    **_resumed_duration(run),  # a pause or a restart does not shorten it
                    id=f"run-{project.id}-{number}",
                )
            )
    for version in versions:
        events.append(
            _event(
                project,
                project.id,
                "version",
                "version",
                version["created"],
                DONE,
                result={"version": version["version"], "parts": _version_parts(version)},
                id=f"version-{project.id}-{version['version']}",
            )
        )
    return events


def _job_project_id(job: dict[str, Any]) -> int:
    """The project of a job: the one it was queued for, or the one it created (an import starts with none).

    Args:
        job: A job record.

    Returns:
        The project id (0 for none).
    """
    result = job.get("result")
    made = result.get("project_id") if isinstance(result, dict) else 0
    return int(job.get("project_id") or made or 0)


def _trashed_names(
    state: AppState, projects: dict[int, Project], jobs: list[dict[str, Any]]
) -> dict[int, str]:
    """The name each deleted project of a finished job keeps in the Trash, by the id it had.

    The Trash is read only when a finished job names a project that is gone (#4485): most pages of the
    Activity have none, and each copy in the Trash is a file to read (no disk size is added up).

    Args:
        state: The shared state of the application.
        projects: The existing projects by id.
        jobs: Every job known (:meth:`AppState.job_records`).

    Returns:
        ``{project id: name}``; a copy whose file cannot be read (its name is ``#<id>``) is left out.
    """
    gone = {
        number
        for job in jobs
        if job.get("status") in FINISHED and (number := _job_project_id(job)) and number not in projects
    }
    if not gone:
        return {}
    return {
        item.project_id: item.name
        for item in project_trash.list_trash(state.store, sizes=False)
        if item.project_id in gone and item.name and item.name != f"#{item.project_id}"
    }


def _job_events(
    jobs: list[dict[str, Any]], projects: dict[int, Project], trashed: dict[int, str]
) -> list[dict[str, Any]]:
    """Finished jobs of every kind (in memory or in the history on disk), including those of deleted projects.

    Trainings are left out: their runs are in the project and outlive the job.

    Args:
        jobs: Every job known, in memory or in the history on disk (:meth:`AppState.job_records`).
        projects: The existing projects by id.
        trashed: The names of the projects in the Trash by id (:func:`_trashed_names`).

    Returns:
        The events.
    """
    return [
        _event(
            projects.get(_job_project_id(job)),
            _job_project_id(job),
            str(job.get("kind", "")),
            JOB_TYPES.get(str(job.get("kind", "")), "other"),
            str(job.get("finished") or job.get("created") or ""),
            str(job["status"]),
            result=job.get("result") if isinstance(job.get("result"), dict) else {},
            params=job.get("params") if isinstance(job.get("params"), dict) else {},
            error=job.get("error", ""),
            error_code=job.get("error_code", ""),
            error_params=job.get("error_params", {}),
            id=job["id"],
            started=job.get("started", ""),
            project_name=job.get("project_name", ""),
            trashed_name=trashed.get(_job_project_id(job), ""),
        )
        for job in jobs
        if job.get("status") in FINISHED and job.get("kind") != "training"
    ]


def _since(period: str) -> str:
    """Start of a period.

    Args:
        period: ``today``, ``7d``, ``30d`` or ``all``.

    Returns:
        ISO 8601 text events must not be older than (empty for ``all``).
    """
    days = PERIOD_DAYS.get(period)
    return (datetime.now(UTC) - timedelta(days=days)).isoformat(timespec="seconds") if days else ""


def event_of(state: AppState, event_id: str) -> dict[str, Any] | None:
    """The finished training or data version an id of the history names (``run-<project>-<number>``).

    Args:
        state: The shared state of the application.
        event_id: The id of an event.

    Returns:
        The event, or None when the id is not a training's or a version's or nothing has it.
    """
    match = _SAVED_ID.fullmatch(event_id)
    if match is None:
        return None
    try:
        owner = state.store.get(int(match.group(2)))
    except ProjectNotFound:
        return None
    return next((e for e in _project_events(state, owner) if e["id"] == event_id), None)


@router.get("/activity/history", dependencies=[QUERY_ONLY_KNOWN])
def activity_history(
    project: int | None = None,
    event_type: Annotated[EventType | None, Query(alias="type")] = None,
    period: Literal["today", "7d", "30d", "all"] = "all",
    status: StatusFilter = "all",
    hide_internal: bool = False,
    limit: int = Query(50, ge=1, le=200),
    offset: OffsetQuery = 0,
    state: AppState = STATE,
) -> dict[str, Any]:
    """Finished events of the workspace, newest first, filtered and paged.

    Args:
        project: Only the events of this project.
        event_type: Only this type of event (query name ``type``).
        period: ``today`` (last 24 hours), ``7d``, ``30d`` or ``all``.
        status: ``failed`` keeps only the failures, ``done`` the finished work except data versions,
            ``stopped`` the failed and canceled ones.
        hide_internal: Leave out the jobs the application started by itself and that did not fail (#4067).
        limit: Events per page.
        offset: Events to skip.
        state: The shared state of the application.

    Returns:
        ``{items, total, limit, offset}``; ``total`` counts every event that passes the filters. An event of
        a deleted project has ``project_deleted`` true and, as ``project_name``, the name its Trash copy
        keeps (``project_trashed`` true), else the name its job recorded (empty for a job recorded before the
        name was kept and a project no longer in the Trash).
    """
    projects = {p.id: p for p in state.store.list()}
    jobs = state.job_records()
    events = _job_events(jobs, projects, _trashed_names(state, projects, jobs))
    sources = _sources(event_type, status)
    for owner in projects.values():
        if project in (None, owner.id) and any(sources):
            events.extend(_project_events(state, owner, sources))
    since = _since(period)
    kept = [
        e
        for e in events
        if (project is None or e["project_id"] == project)
        and (event_type is None or e["type"] == event_type)
        and _passes_status(e, status)
        and e["when"] >= since
        and not (hide_internal and is_internal(e))
    ]
    kept.sort(key=lambda e: (e["when"], e["id"]), reverse=True)
    return {"items": kept[offset : offset + limit], "total": len(kept), "limit": limit, "offset": offset}


def _clearable(job: dict[str, Any], project: int | None) -> bool:
    """Whether Clear finished processes takes a job out of the Activity.

    A paused job stays (Resume goes on from what it kept), and so does a training job: the training is in
    the project, not in the list of jobs.

    Args:
        job: A finished job as JSON-ready data.
        project: Only the jobs of this project (None for every project).

    Returns:
        True when the job goes.
    """
    paused = isinstance(job.get("params"), dict) and bool(job["params"].get("paused"))
    return (
        job.get("status") in FINISHED
        and job.get("kind") != "training"
        and not paused
        and (project is None or _job_project_id(job) == project)
    )


@router.delete("/activity/history", dependencies=[QUERY_ONLY_KNOWN])
def clear_activity(project: int | None = None, state: AppState = STATE) -> dict[str, int]:
    """Clear the finished processes (done, failed, canceled) from the Activity; trainings and versions stay.

    Waiting, running and paused processes stay too.

    Args:
        project: Only the processes of this project (every project when left out).
        state: The shared state of the application.

    Returns:
        ``{removed}``: how many processes were taken out.
    """
    return {"removed": state.forget_finished(lambda job: _clearable(job, project))}
