"""Curation endpoints: analysis, overview, distributions and thresholds (see docs/DESIGN.md)."""

from __future__ import annotations

import logging
from dataclasses import asdict
from functools import partial
from pathlib import Path
from typing import Any

from fastapi import APIRouter
from pydantic import BaseModel

from activelabel.core.errors import CodedError
from activelabel.core.storage import cached_read, read_json
from activelabel.curation import summary as curation_summary
from activelabel.curation.checks import issues, quality, similar
from activelabel.curation.checks.distributions import distributions
from activelabel.curation.checks.limit_counts import limit_counts
from activelabel.curation.label_check import job as label_job
from activelabel.curation.uniqueness import scores as uniqueness
from activelabel.datasets.store import DatasetNotFound, DatasetStore
from activelabel.images import curation_record
from activelabel.images.manifest import ACTIVE, Manifest
from activelabel.jobs.jobs import Job, Progress
from activelabel.jobs.scheduler import CPU
from activelabel.labels.model import (
    load_annotations,
    load_annotations_readonly,
)
from activelabel.web.core.api_common import STATE
from activelabel.web.core.errors import ApiError, bad_request
from activelabel.web.core.state import AppState
from activelabel.workspace.projects import ProjectNotFound

LOG = logging.getLogger(__name__)
router = APIRouter(prefix="/api")
#: An image is *low uniqueness* when its score (0 almost the same as another image, 1 different from all) is
#: below this: the value the interface suggests for the "below" filter.
LOW_UNIQUENESS = 0.3
#: An image has *suspicious annotations* when the label check gives it a mistakenness of at least this (0..1),
#: flags an issue on it, or finds an object missing or without a counterpart (as in the label check panel).
SUSPICIOUS_MISTAKENNESS = 0.5


def _is_suspect(row: Any) -> bool:
    """Whether a row of the label check puts its image under suspicion.

    Args:
        row: The row of one image in ``mistakenness.json`` (older checks have only ``mistakenness``,
            ``missing`` and ``spurious``).

    Returns:
        True for a mistakenness of at least the threshold, an issue, or a missing or spurious object.
    """
    if not isinstance(row, dict):
        return False
    return bool(
        (row.get("mistakenness") or 0) >= SUSPICIOUS_MISTAKENNESS
        or row.get("issue")
        or (row.get("missing") or 0) > 0
        or (row.get("spurious") or 0) > 0
    )


# -- curation -------------------------------------------------------------------
class Analyze(BaseModel):
    """Body of POST /projects/{id}/curation/analyze."""

    recompute: bool = False


class Keep(BaseModel):
    """Body of POST /projects/{id}/curation/keep."""

    image: str


def _saved_scores(path: Path) -> dict[str, Any]:
    """The ``scores`` of a saved analysis state (shared by :func:`cached_read`: read-only).

    Args:
        path: The state file (``uniqueness.json`` or ``mistakenness.json``).

    Returns:
        Image id to score (empty when the file is missing or has none).
    """
    data = read_json(path, {})
    scores = data.get("scores") if isinstance(data, dict) else None
    return dict(scores) if isinstance(scores, dict) else {}


def _uniqueness_scores(path: Path) -> dict[str, Any]:
    """The uniqueness score of each image (for :func:`cached_read`).

    Args:
        path: The ``uniqueness.json`` file.

    Returns:
        Image id to score.
    """
    return _saved_scores(path)


def _label_check_scores(path: Path) -> dict[str, Any]:
    """The label-check numbers of each image (for :func:`cached_read`).

    Args:
        path: The ``mistakenness.json`` file.

    Returns:
        Image id to ``{"mistakenness", ...}``.
    """
    return _saved_scores(path)


def _low_uniqueness(project_dir: Path, active: set[str]) -> int | None:
    """How many active images have a uniqueness below :data:`LOW_UNIQUENESS`.

    Reads the saved scores on the server, so the interface does not fetch them (they are large).

    Args:
        project_dir: Folder of the project.
        active: Ids of the active images.

    Returns:
        The count, or ``None`` when the uniqueness was never computed.
    """
    scores = cached_read(uniqueness.UniquenessStore(project_dir).path, _uniqueness_scores)
    if not scores:
        return None
    return sum(1 for i, score in scores.items() if i in active and score < LOW_UNIQUENESS)


def _suspicious(project_dir: Path, active: set[str]) -> int | None:
    """How many active images the label check puts under suspicion (see :func:`_is_suspect`).

    Args:
        project_dir: Folder of the project.
        active: Ids of the active images.

    Returns:
        The count, or ``None`` when no label check was ever run (it needs a saved model).
    """
    scores = cached_read(label_job.store(project_dir).path, _label_check_scores)
    if not scores:
        return None
    return sum(1 for i, row in scores.items() if i in active and _is_suspect(row))


def _curation(state: AppState, project_id: int) -> dict[str, Any]:
    """The curation summary of a project with its thresholds and duplicates.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.

    Returns:
        The curation summary with the thresholds, their defaults, the duplicates, the duplicate groups with
        the image kept and why, the band of similar images (``similar``, review only), the labels of the
        reasons and the counts of the problem tiles.
    """
    manifest = state.manifest(project_id)
    project_dir = state.store.dir(project_id)
    active = {r.id for r in manifest.active()}
    return {
        **curation_summary.summary(manifest),
        "thresholds": asdict(curation_record.load_thresholds(project_dir)),
        "defaults": asdict(curation_record.Thresholds()),
        "duplicate_of": curation_record.load_duplicate_of(project_dir),
        "duplicate_groups": issues.duplicate_groups(manifest),
        "similar": similar.similar_groups(project_dir, curation_record.load_thresholds(project_dir), active),
        "keep_reasons": issues.KEEP_REASON_LABELS,
        "counts": {
            "exact_duplicates": issues.exact_duplicates(manifest),
            "suspicious_annotations": _suspicious(project_dir, active),
            "low_uniqueness": _low_uniqueness(project_dir, active),
        },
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
    counts = issues.flag_issues(manifest, curation_record.load_thresholds(project_dir))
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


@router.post("/projects/{project_id}/curation/keep")
def keep_image(project_id: int, body: Keep, state: AppState = STATE) -> dict[str, Any]:
    """Keep this image of its duplicate group instead of the one the rule chose.

    The choice is saved and applied again by every analysis; the images are flagged again at once (no new
    measuring), so the image kept has no ``near_duplicate`` and the one kept before may get it.

    Args:
        project_id: Id of the project.
        body: The image to keep.
        state: The shared state of the application.

    Returns:
        The curation summary (see :func:`_curation`).

    Raises:
        ApiError: 404 ``image_not_found``; 400 ``image_excluded`` for an excluded image;
            400 ``not_in_duplicate_group`` when the image is in no group of the last analysis.
    """
    manifest = state.manifest(project_id)
    try:
        record = manifest.get(body.image)
    except KeyError:
        raise ApiError(404, "image_not_found", "This image does not exist.") from None
    if record.status != ACTIVE:
        raise ApiError(400, "image_excluded", "This image is excluded: restore it first.")
    project_dir = state.store.dir(project_id)
    try:
        issues.keep_image(project_dir, body.image)
    except CodedError as exc:
        raise ApiError(400, exc.code, str(exc), **exc.params) from exc
    issues.flag_issues(manifest, curation_record.load_thresholds(project_dir))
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
        The distributions (see :func:`activelabel.curation.checks.distributions.distributions`).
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
    current = asdict(curation_record.load_thresholds(project_dir))
    unknown = set(body) - set(current)
    if unknown:
        raise ApiError(
            400,
            "unknown_thresholds",
            f"Unknown thresholds: {', '.join(sorted(unknown))}",
            names=sorted(unknown),
        )
    try:
        thresholds = curation_record.Thresholds(**{**current, **body})
    except (TypeError, ValueError) as exc:
        raise bad_request(exc) from exc
    curation_record.save_thresholds(project_dir, thresholds)
    issues.flag_issues(manifest, thresholds)
    return _curation(state, project_id)


@router.get("/projects/{project_id}/curation/limit-counts")
def curation_limit_counts(
    project_id: int,
    dark: float | None = None,
    bright: float | None = None,
    low_contrast: float | None = None,
    blur_floor: float | None = None,
    blur_relative: float | None = None,
    blur_ceiling: float | None = None,
    state: AppState = STATE,
) -> dict[str, int]:
    """How many images each quality limit finds, trying the given values (nothing is saved or flagged).

    Args:
        project_id: Id of the project.
        dark: Brightness below this is dark (the saved limit when omitted).
        bright: Brightness above this is bright.
        low_contrast: Contrast below this is low contrast.
        blur_floor: Sharpness below this is blurry.
        blur_relative: Fraction of the typical sharpness below which an image can be blurry.
        blur_ceiling: Sharpness limit of the relative rule.
        state: The shared state of the application.

    Returns:
        The number of active, measured images per limit.
    """
    manifest = state.manifest(project_id)
    tried = {
        "dark": dark,
        "bright": bright,
        "low_contrast": low_contrast,
        "blur_floor": blur_floor,
        "blur_relative": blur_relative,
        "blur_ceiling": blur_ceiling,
    }
    current = asdict(curation_record.load_thresholds(state.store.dir(project_id)))
    try:
        thresholds = curation_record.Thresholds(
            **{**current, **{k: v for k, v in tried.items() if v is not None}}
        )
    except (TypeError, ValueError) as exc:
        raise bad_request(exc) from exc
    return limit_counts(manifest, thresholds)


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
