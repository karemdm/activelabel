"""Curation endpoints: analysis, overview, distributions and thresholds (see docs/DESIGN.md)."""

from __future__ import annotations

import logging
from dataclasses import asdict
from functools import partial
from pathlib import Path
from typing import Any

from fastapi import APIRouter
from pydantic import BaseModel

from activelabel.curation import issues, quality
from activelabel.curation import summary as curation_summary
from activelabel.curation.distributions import distributions
from activelabel.datasets import DatasetNotFound, DatasetStore
from activelabel.images.manifest import Manifest
from activelabel.jobs import Job, Progress
from activelabel.labels import (
    load_annotations,
    load_annotations_readonly,
)
from activelabel.projects import ProjectNotFound
from activelabel.scheduler import CPU
from activelabel.web.api_common import STATE
from activelabel.web.errors import ApiError, bad_request
from activelabel.web.state import AppState

LOG = logging.getLogger(__name__)
router = APIRouter(prefix="/api")


# -- curation -------------------------------------------------------------------
class Analyze(BaseModel):
    """Body of POST /projects/{id}/curation/analyze."""

    recompute: bool = False


def _curation(state: AppState, project_id: int) -> dict[str, Any]:
    """The curation summary of a project with its thresholds and duplicates.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.

    Returns:
        The curation summary with the thresholds, their defaults and the duplicates.
    """
    manifest = state.manifest(project_id)
    project_dir = state.store.dir(project_id)
    return {
        **curation_summary.summary(manifest),
        "thresholds": asdict(issues.load_thresholds(project_dir)),
        "defaults": asdict(issues.Thresholds()),
        "duplicate_of": issues.load_duplicate_of(project_dir),
    }


def _analyze_job(
    manifest: Manifest, project_dir: Path, recompute: bool, progress: Progress
) -> dict[str, Any]:
    """Body of the ``analyze`` job: check the files, measure the images, then flag the issues.

    Args:
        manifest: The image manifest of the project.
        project_dir: Folder of the project (where the thresholds are saved).
        recompute: Measure every image again, also those already measured.
        progress: Where the job reports its progress.

    Returns:
        ``{measured, issues, step}``: how many images were measured and the count per issue (with the
        images whose file is missing or changed on disk, #620).
    """
    issues.flag_files(manifest, progress)
    measured = quality.measure_images(manifest, progress, recompute=recompute)
    progress.update(message="Flagging issues")
    counts = issues.flag_issues(manifest, issues.load_thresholds(project_dir))
    return {"measured": measured, "issues": counts, "step": "curation"}


@router.post("/projects/{project_id}/curation/analyze")
def analyze(project_id: int, body: Analyze | None = None, state: AppState = STATE) -> dict[str, Any]:
    """Measure the images and flag issues, as a job (it can be cancelled).

    Args:
        project_id: Id of the project.
        body: Whether to measure every image again.
        state: The shared state of the application.

    Returns:
        The queued job (id and state); its result is read from the job when it finishes.
    """
    manifest = state.manifest_with_images(project_id)
    return _queue_analysis(state, project_id, manifest, bool(body and body.recompute)).as_dict()


def _queue_analysis(state: AppState, project_id: int, manifest: Manifest, recompute: bool) -> Job:
    """Queue the curation analysis of a project on the processor lane.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        manifest: The image manifest of the project.
        recompute: Measure every image again, also those already measured.

    Returns:
        The queued job, or the analysis of the project already waiting or running (asking twice does not
        queue the same work twice, #603).
    """
    waiting = [j for j in state.jobs.active(project_id) if j.kind == "analyze"]
    if waiting:
        return waiting[0]
    job = partial(_analyze_job, manifest, state.store.dir(project_id), recompute)
    return state.jobs.submit(project_id, "analyze", job, {"recompute": recompute}, device=CPU)


def restore_analyze(state: AppState, entry: dict[str, Any]) -> None:
    """Queue again an analysis saved in ``queue.json`` (skipped when the project or its images are gone).

    Args:
        state: The shared state of the application.
        entry: The saved queue entry (``project_id`` and ``params`` with ``recompute``).
    """
    project_id = int(entry.get("project_id", 0))
    try:
        manifest = state.manifest_with_images(project_id)
    except (ApiError, ProjectNotFound):
        LOG.info(
            "The saved analysis of project %s was dropped: the project or its images are gone", project_id
        )
        return
    params = entry.get("params")
    recompute = bool(params.get("recompute")) if isinstance(params, dict) else False
    _queue_analysis(state, project_id, manifest, recompute)


@router.delete("/projects/{project_id}/curation")
def reset_curation(project_id: int, state: AppState = STATE) -> dict[str, int]:
    """Forget the analysis (measures, issues, hashes, duplicates); thresholds stay.

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        ``{reset}``: how many images were reset.
    """
    manifest = state.manifest(project_id)
    state.busy(project_id)
    return {"reset": issues.reset_curation(manifest)}


@router.get("/projects/{project_id}/curation")
def curation_overview(project_id: int, state: AppState = STATE) -> dict[str, Any]:
    """Counts per issue, ids per issue, histograms and thresholds.

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        The curation summary (see :func:`_curation`).
    """
    return _curation(state, project_id)


@router.get("/projects/{project_id}/summary")
def project_summary(project_id: int, state: AppState = STATE) -> dict[str, Any]:
    """Totals for the health cards of a project: images, issues by type, classes and annotation coverage.

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        See :func:`activelabel.curation.summary.project_summary`.
    """
    project = state.project(project_id)
    annotations = load_annotations_readonly(state.store.dir(project_id))
    return curation_summary.project_summary(
        annotations, state.manifest(project_id), project.classes, project.task
    )


@router.get("/projects/{project_id}/curation/distributions")
def curation_distributions(
    project_id: int,
    dataset: int | None = None,
    part: str | None = None,
    fold: int | None = None,
    state: AppState = STATE,
) -> dict[str, Any]:
    """Class balance, objects per image and box sizes of the annotations of the active images (#623).

    With ``dataset`` the numbers are of the images of that dataset version, of one ``part`` (train, val,
    test) or ``fold`` (0-based).

    Args:
        project_id: Id of the project.
        dataset: Number of a dataset version to count only its images.
        part: With ``dataset``: ``train``, ``val`` or ``test``.
        fold: With ``dataset``: a fold (0-based).
        state: The shared state of the application.

    Returns:
        The distributions (see :func:`activelabel.curation.distributions.distributions`).
    """
    project = state.project(project_id)
    project_dir = state.store.dir(project_id)
    if (part is not None or fold is not None) and dataset is None:
        raise ApiError(400, "dataset_required", "Give the dataset version of the part or fold.")
    members = None
    if dataset is not None:
        try:
            members = DatasetStore(project_dir).image_ids(dataset, part, fold)
        except DatasetNotFound:
            raise ApiError(404, "dataset_not_found", "This dataset version does not exist.") from None
        except ValueError as error:
            raise bad_request(error) from None
    return distributions(
        load_annotations(project_dir), state.manifest(project_id), project.classes, project.task, members
    )


@router.put("/projects/{project_id}/curation/thresholds")
def set_thresholds(project_id: int, body: dict[str, float], state: AppState = STATE) -> dict[str, Any]:
    """Change thresholds and flag the images again (no new measuring).

    Args:
        project_id: Id of the project.
        body: The thresholds to change.
        state: The shared state of the application.

    Returns:
        The curation summary (see :func:`_curation`).
    """
    manifest = state.manifest(project_id)
    project_dir = state.store.dir(project_id)
    current = asdict(issues.load_thresholds(project_dir))
    unknown = set(body) - set(current)
    if unknown:
        raise ApiError(
            400,
            "unknown_thresholds",
            f"Unknown thresholds: {', '.join(sorted(unknown))}",
            names=sorted(unknown),
        )
    try:
        thresholds = issues.Thresholds(**{**current, **body})
    except (TypeError, ValueError) as exc:
        raise bad_request(exc) from exc
    issues.save_thresholds(project_dir, thresholds)
    issues.flag_issues(manifest, thresholds)
    return _curation(state, project_id)


@router.get("/projects/{project_id}/curation/suggested")
def suggested(project_id: int, state: AppState = STATE) -> dict[str, list[str]]:
    """Images that are probably worth excluding (never excluded automatically).

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        ``{ids}``: the images that are probably worth excluding.
    """
    return {"ids": curation_summary.suggest_exclusions(state.manifest(project_id))}
