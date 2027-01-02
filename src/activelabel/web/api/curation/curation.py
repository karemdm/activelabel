"""Curation endpoints: analysis, overview, distributions and thresholds (see docs/DESIGN.md)."""

from __future__ import annotations

import logging
from collections.abc import Callable, Collection
from dataclasses import asdict
from datetime import UTC, datetime, timedelta
from functools import partial
from pathlib import Path
from typing import Any

from fastapi import APIRouter

from activelabel.core.constants import ACTIVE
from activelabel.core.errors import CodedError
from activelabel.core.storage import PROJECT_FILE, cached_build
from activelabel.curation import summary as curation_summary
from activelabel.curation.checks import issues, quality
from activelabel.curation.checks.distributions import distributions
from activelabel.curation.checks.duplicate_cards import PAGE as DUPLICATE_PAGE
from activelabel.curation.checks.duplicate_cards import copy_ids, duplicate_cards
from activelabel.curation.checks.limit_counts import limit_counts, pair_histograms
from activelabel.curation.label_check import suspects
from activelabel.curation.uniqueness import scores as uniqueness
from activelabel.datasets.leak_groups import PAGE as LEAK_PAGE
from activelabel.datasets.leak_groups import curation_leaks
from activelabel.datasets.store import DatasetStore
from activelabel.images import curation_record
from activelabel.images import query as image_query
from activelabel.images.manifest import Manifest
from activelabel.jobs.jobs import Job, Progress
from activelabel.jobs.scheduler import CPU
from activelabel.labels.model import annotations_path, load_annotations_readonly
from activelabel.web.core import facet_cache
from activelabel.web.core.api_common import STATE, Body
from activelabel.web.core.errors import ApiError, bad_request
from activelabel.web.core.state import AppState
from activelabel.workspace import task_images
from activelabel.workspace.projects import ProjectNotFound

LOG = logging.getLogger(__name__)
router = APIRouter(prefix="/api")
#: An image is *low uniqueness* when its score (relative to the project: low when its three nearest images are
#: close, 1 for the most isolated) is below this: the value the interface suggests for the "below" filter.
LOW_UNIQUENESS = 0.3


# -- curation -------------------------------------------------------------------
class Analyze(Body):
    """Body of POST /projects/{id}/curation/analyze."""

    recompute: bool = False


class Keep(Body):
    """Body of POST /projects/{id}/curation/keep."""

    image: str


class Review(Body):
    """Body of POST /projects/{id}/curation/review."""

    ids: list[str]
    kept: bool = True


def _scope(state: AppState, project_id: int, task: int | None) -> set[str] | None:
    """The images of the task a Curation request is limited to (#2422).

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        task: Id of the task, or None for the whole project.

    Returns:
        The ids of the task's images, or None for the whole project.

    Raises:
        NotFoundError: 404 ``task_not_found``.
    """
    return None if task is None else task_images.task_image_ids(state.store.dir(project_id), task)


def _low_uniqueness(project_dir: Path, active: set[str]) -> int | None:
    """How many active images have a uniqueness below :data:`LOW_UNIQUENESS`.

    Reads the saved scores on the server, so the interface does not fetch them (they are large).

    Args:
        project_dir: Folder of the project.
        active: Ids of the active images.

    Returns:
        The count, or ``None`` when the uniqueness was never computed or its scores are of another model
        than the map (#1737).
    """
    scores = uniqueness.saved_scores(project_dir)
    if not scores or uniqueness.other_model(project_dir):
        return None
    return sum(1 for i, score in scores.items() if i in active and score < LOW_UNIQUENESS)


def _suspicious(state: AppState, project_id: int, members: set[str] | None = None) -> int | None:
    """How many active images the label check puts under suspicion and are still to review (#1742).

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        members: Only the images of this set (a task's), or all.

    Returns:
        The count, or ``None`` when no label check was ever run.
    """
    rows = suspects.pending(state.store.dir(project_id), state.manifest(project_id), members)
    return None if rows is None else len(rows)


def _curation(state: AppState, project_id: int, task: int | None = None) -> dict[str, Any]:
    """The curation summary of a project (or of one of its tasks) with its thresholds and duplicates.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        task: Limit the counts, groups and histograms to the images of this task (#2422).

    Returns:
        The curation summary with the thresholds, their defaults and ranges, the duplicate groups with the
        image kept and why, the labels of the reasons, the counts of the problem tiles and the uniqueness
        below which an image counts as low (``low_uniqueness_below``, the filter of its tile). The ids of an
        issue are read from the image list, and the map of every copy to its original stays on the server
        (#1743).
    """
    manifest = state.manifest(project_id)
    project_dir = state.store.dir(project_id)
    members = _scope(state, project_id, task)
    records = [
        r for r in manifest.all_readonly() if r.status == ACTIVE and (members is None or r.id in members)
    ]  # only read (#1959)
    active = {r.id for r in records}
    summary = curation_summary.summary(manifest, members)
    exact = sorted(curation_record.exact_copies(curation_record.load_duplicate_of(project_dir), records))
    return {
        **summary,
        "thresholds": asdict(curation_record.load_thresholds(project_dir)),
        "defaults": asdict(curation_record.Thresholds()),
        "limit_ranges": curation_record.limit_ranges(),
        "duplicate_groups": issues.duplicate_groups(manifest, members),
        "keep_reasons": issues.KEEP_REASON_LABELS,
        "counts": {
            "exact_duplicates": len(exact),
            "suspicious_annotations": _suspicious(state, project_id, members),
            "low_uniqueness": _low_uniqueness(project_dir, active),
        },
        "low_uniqueness_below": LOW_UNIQUENESS,
    }


def _analyze_job(
    manifest: Manifest, project_dir: Path, recompute: bool, since: str, progress: Progress
) -> dict[str, Any]:
    """Body of the ``analyze`` job: check the files, measure the images, then flag the issues.

    Args:
        manifest: The image manifest of the project.
        project_dir: Folder of the project (where the thresholds are saved).
        recompute: Measure every image again, also those already measured.
        since: When a measuring of every image was asked: one cut short and queued again skips the images
            measured since (#3437).
        progress: Where the job reports its progress.

    Returns:
        ``{measured, issues, step}``: how many images were measured and the count per issue (with the
        images whose file is missing or changed on disk, #620).
    """
    issues.flag_files(manifest, progress)
    measured = quality.measure_images(manifest, progress, recompute=recompute, since=since)
    progress.update(message="Flagging issues")
    counts = issues.flag_issues(manifest, curation_record.load_thresholds(project_dir))
    return {"measured": measured, "issues": counts, "step": "curation"}


@router.post("/projects/{project_id}/curation/analyze")
def analyze(project_id: int, body: Analyze | None = None, state: AppState = STATE) -> dict[str, Any]:
    """Measure the images and flag issues, as a job (it can be canceled).

    Args:
        project_id: Id of the project.
        body: Whether to measure every image again.
        state: The shared state of the application.

    Returns:
        The queued job (id and state); its result is read from the job when it finishes.
    """
    manifest = state.manifest_with_images(project_id)
    return _queue_analysis(state, project_id, manifest, bool(body and body.recompute)).as_dict()


def _next_second() -> str:
    """The start of the next second, in the format of the times kept in the manifest.

    Returns:
        ISO 8601 UTC time to the second, after the current time.
    """
    return (datetime.now(UTC) + timedelta(seconds=1)).isoformat(timespec="seconds")


def _queue_analysis(
    state: AppState, project_id: int, manifest: Manifest, recompute: bool, since: str = ""
) -> Job:
    """Queue the curation analysis of a project on the processor lane.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        manifest: The image manifest of the project.
        recompute: Measure every image again, also those already measured.
        since: When that was asked (kept in the job, so a restart that queues it again goes on, #3437); empty:
            the next second, because the time an image was measured has no fraction: an image measured in the
            second this was asked is measured again, never skipped.

    Returns:
        The queued job, or the analysis of the project already waiting or running (asking twice does not
        queue the same work twice, #603).
    """
    since = (since or _next_second()) if recompute else ""
    job = partial(_analyze_job, manifest, state.store.dir(project_id), recompute, since)
    with state.jobs.admission(
        project_id
    ):  # the look and the queuing are one step: two requests queue one job
        waiting = [j for j in state.jobs.active(project_id) if j.kind == "analyze"]
        if waiting:
            return waiting[0]
        params = {"recompute": recompute, **({"since": since} if since else {})}
        return state.jobs.submit(project_id, "analyze", job, params, device=CPU)


def restore_analyze(state: AppState, entry: dict[str, Any]) -> None:
    """Queue again an analysis saved in ``queue.json`` (skipped when the project or its images are gone).

    Args:
        state: The shared state of the application.
        entry: The saved queue entry (``project_id`` and ``params`` with ``recompute`` and ``since``).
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
    params = params if isinstance(params, dict) else {}
    _queue_analysis(
        state, project_id, manifest, bool(params.get("recompute")), str(params.get("since") or "")
    )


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
    with state.idle(project_id):
        return {"reset": issues.reset_curation(manifest)}


@router.get("/projects/{project_id}/curation")
def curation_overview(project_id: int, task: int | None = None, state: AppState = STATE) -> dict[str, Any]:
    """Counts per issue, ids per issue, histograms and thresholds.

    Args:
        project_id: Id of the project.
        task: Only the images of this task (#2422); the whole project without it.
        state: The shared state of the application.

    Returns:
        The curation summary (see :func:`_curation`).
    """
    return _curation(state, project_id, task)


@router.post("/projects/{project_id}/curation/keep")
def keep_image(
    project_id: int, body: Keep, task: int | None = None, state: AppState = STATE
) -> dict[str, Any]:
    """Keep this image of its duplicate group instead of the one the rule chose.

    The choice is saved and applied again by every analysis; the images are flagged again at once (no new
    measuring), so the image kept has no ``near_duplicate`` and the one kept before may get it.

    Args:
        project_id: Id of the project.
        body: The image to keep.
        task: Return the summary of this task only (#2422).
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
    return _curation(state, project_id, task)


@router.post("/projects/{project_id}/curation/review")
def review_images(
    project_id: int, body: Review, task: int | None = None, state: AppState = STATE
) -> dict[str, Any]:
    """Keep flagged images as they are (``kept``), or count their problems again (``kept`` false) (#2939).

    A kept image is a reviewed one: its current problems stop counting in the summary, the filters and the
    steps of the project, so the curation is done when every flagged image was kept or excluded. A problem
    the image gets later counts again. Images with no problem are ignored.

    Args:
        project_id: Id of the project.
        body: The image ids and whether they are kept.
        task: Return the summary of this task only (#2422).
        state: The shared state of the application.

    Returns:
        The curation summary (see :func:`_curation`) and ``changed``, the images kept or counted again.
    """
    project_dir = state.store.dir(project_id)
    records = state.manifest(project_id).all_readonly()
    wanted = set(body.ids)
    changed = 0
    with curation_record.locked(project_dir):  # two reviews at once both stay (read, change, save)
        reviewed = dict(curation_record.load_reviewed(project_dir))
        for record in records:
            if record.id not in wanted:
                continue
            problems = [i for i in record.issues if i not in curation_record.INFORMATIVE]
            if not body.kept:
                changed += reviewed.pop(record.id, None) is not None
            elif problems and record.status == ACTIVE and reviewed.get(record.id) != problems:
                reviewed[record.id] = problems
                changed += 1
        curation_record.save_reviewed(project_dir, reviewed)
    return {**_curation(state, project_id, task), "changed": changed}


@router.get("/projects/{project_id}/summary")
def project_summary(project_id: int, state: AppState = STATE) -> dict[str, Any]:
    """Totals for the health cards of a project: images, issues by type, classes and annotation coverage.

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        See :func:`activelabel.curation.summary.project_summary`.
    """
    return _health_value(state, project_id, partial(_summary, state, project_id), "summary")


@router.get("/projects/{project_id}/curation/distributions")
def curation_distributions(
    project_id: int,
    dataset: int | None = None,
    part: str | None = None,
    fold: int | None = None,
    task: int | None = None,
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
        task: Only the images of this task (#2422); with ``dataset``, the images of both.
        state: The shared state of the application.

    Returns:
        The distributions (see :func:`activelabel.curation.checks.distributions.distributions`).
    """
    state.project(project_id)  # 404 for a project that does not exist
    project_dir = state.store.dir(project_id)
    if (part is not None or fold is not None) and dataset is None:
        raise ApiError(400, "dataset_required", "Give the dataset version of the part or fold.")
    members: Collection[str] | None = None
    if dataset is not None:
        try:
            members = DatasetStore(project_dir).kept_image_ids(dataset, part, fold)
        except ValueError as error:
            raise bad_request(error) from None
    scope = _scope(state, project_id, task)
    if scope is not None:
        members = scope if members is None else scope & set(members)
    if members is not None:
        return _distributions(state, project_id, members)
    return _health_value(state, project_id, partial(_distributions, state, project_id), "distributions")


def _health_files(state: AppState, project_id: int) -> tuple[Path, ...]:
    """The files the summary and the distributions are made of: kept until one changes (#1959).

    Args:
        state: The shared state of the application.
        project_id: Id of the project.

    Returns:
        ``project.json`` (classes and task), ``images.json`` and the annotations.
    """
    project_dir = state.store.dir(project_id)
    return project_dir / PROJECT_FILE, Manifest(project_dir).path, annotations_path(project_dir)


def _health_value(
    state: AppState, project_id: int, build: Callable[[], dict[str, Any]], name: str
) -> dict[str, Any]:
    """The summary or the distributions of a whole project: kept in memory, and in the index of the list.

    In memory the value is kept until one of :func:`_health_files` changes (#1959). It is also saved with the
    facet counts in the index of the image list, under the stamps of every file of the project, so the first
    request after a start of the server reads it there instead of parsing both JSON files (#3940).

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        build: Makes the value from the files.
        name: ``summary`` or ``distributions``.

    Returns:
        The value (shared: do not change it).
    """
    return cached_build(
        _health_files(state, project_id),
        partial(_saved_or_built, state.store.dir(project_id), build, name),
        name,
    )


def _saved_or_built(project_dir: Path, build: Callable[[], dict[str, Any]], name: str) -> dict[str, Any]:
    """A value saved in the index for the files of the project as they are now, or made and saved.

    Args:
        project_dir: Folder of the project.
        build: Makes the value from the files.
        name: What the value is (its key among the saved counts).

    Returns:
        The value.
    """
    stamps, saved = facet_cache.lookup(project_dir, (name,))
    if saved is not None:
        return saved
    value = build()
    facet_cache.keep(project_dir, (name,), stamps, value)
    return value


def _summary(state: AppState, project_id: int) -> dict[str, Any]:
    """The totals of :func:`project_summary`, read from the files.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.

    Returns:
        See :func:`activelabel.curation.summary.project_summary`.
    """
    project = state.project(project_id)
    annotations = load_annotations_readonly(state.store.dir(project_id))
    return curation_summary.project_summary(
        annotations, state.manifest(project_id), project.classes, project.task
    )


def _distributions(
    state: AppState, project_id: int, members: Collection[str] | None = None
) -> dict[str, Any]:
    """The distributions of :func:`curation_distributions`, read from the files.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        members: Only these images (of a dataset version), or every active image.

    Returns:
        See :func:`activelabel.curation.checks.distributions.distributions`.
    """
    project = state.project(project_id)
    annotations = load_annotations_readonly(state.store.dir(project_id))
    return distributions(annotations, state.manifest(project_id), project.classes, project.task, members)


@router.put("/projects/{project_id}/curation/thresholds")
def set_thresholds(
    project_id: int, body: dict[str, float], task: int | None = None, state: AppState = STATE
) -> dict[str, Any]:
    """Change thresholds and flag the images again (no new measuring).

    Args:
        project_id: Id of the project.
        body: The thresholds to change.
        task: Return the summary of this task only (#2422).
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
    return _curation(state, project_id, task)


@router.get("/projects/{project_id}/curation/limit-counts")
def curation_limit_counts(
    project_id: int,
    dark: float | None = None,
    bright: float | None = None,
    low_contrast: float | None = None,
    blur_floor: float | None = None,
    blur_relative: float | None = None,
    blur_ceiling: float | None = None,
    min_side: float | None = None,
    max_aspect: float | None = None,
    phash_distance: float | None = None,
    embedding_distance: float | None = None,
    task: int | None = None,
    state: AppState = STATE,
) -> dict[str, int]:
    """How many images each limit finds, trying the given values (nothing is saved or flagged).

    Each check of the step asks for its own limits (#4124): only the limits given are counted, and every
    limit but the hash distance when none is given.

    Args:
        project_id: Id of the project.
        dark: Brightness below this is dark (the saved limit when omitted).
        bright: Brightness above this is bright.
        low_contrast: Contrast below this is low contrast.
        blur_floor: Sharpness below this is blurry.
        blur_relative: Fraction of the typical sharpness below which an image can be blurry.
        blur_ceiling: Sharpness limit of the relative rule.
        min_side: Images whose shortest side is below this are small.
        max_aspect: Long side over short side above this is an odd shape.
        phash_distance: Hashes this close are near duplicates.
        embedding_distance: Images this close on the similarity map are near duplicates.
        task: Count only the images of this task (#2422).
        state: The shared state of the application.

    Returns:
        The number of active, measured images per limit counted.
    """
    manifest = state.manifest(project_id)
    tried = {
        "dark": dark,
        "bright": bright,
        "low_contrast": low_contrast,
        "blur_floor": blur_floor,
        "blur_relative": blur_relative,
        "blur_ceiling": blur_ceiling,
        "min_side": min_side,
        "max_aspect": max_aspect,
        "phash_distance": phash_distance,
        "embedding_distance": embedding_distance,
    }
    current = asdict(curation_record.load_thresholds(state.store.dir(project_id)))
    try:
        thresholds = curation_record.Thresholds(
            **{**current, **{k: v for k, v in tried.items() if v is not None}}
        )
    except (TypeError, ValueError) as exc:
        raise bad_request(exc) from exc
    given = [k for k, v in tried.items() if v is not None]
    return limit_counts(manifest, thresholds, _scope(state, project_id, task), given or None)


@router.get("/projects/{project_id}/curation/pair-histograms")
def curation_pair_histograms(
    project_id: int, task: int | None = None, state: AppState = STATE
) -> dict[str, Any]:
    """How many pairs of images lie at each distance, for the charts of the near duplicates (#4124).

    Args:
        project_id: Id of the project.
        task: Only the pairs of the images of this task (#2422).
        state: The shared state of the application.

    Returns:
        ``{"phash", "embedding"}``, each ``{"edges", "counts"}`` (see
        :func:`~activelabel.curation.checks.limit_counts.pair_histograms`).
    """
    return pair_histograms(state.manifest(project_id), _scope(state, project_id, task))


@router.get("/projects/{project_id}/curation/leaks")
def curation_leak_groups(
    project_id: int,
    task: int | None = None,
    version: int | None = None,
    offset: int = 0,
    limit: int = LEAK_PAGE,
    state: AppState = STATE,
) -> dict[str, Any]:
    """The groups of near-copies that sit in different parts of a split version, for the Leaks tile (#4117).

    Args:
        project_id: Id of the project.
        task: Only the images of this task (#2422).
        version: The version (the latest one when not given or unknown).
        offset: The first group of the page.
        limit: The most groups of the page.
        state: The shared state of the application.

    Returns:
        See :func:`~activelabel.datasets.leak_groups.curation_leaks`.
    """
    manifest = state.manifest(project_id)
    members = _scope(state, project_id, task)
    return curation_leaks(manifest.project_dir, manifest.load(), members, version, offset, limit)


@router.get("/projects/{project_id}/curation/duplicates")
def curation_duplicate_groups(
    project_id: int,
    task: int | None = None,
    offset: int = 0,
    limit: int = DUPLICATE_PAGE,
    state: AppState = STATE,
) -> dict[str, Any]:
    """A page of the groups of near duplicates, each image with its name and role (#3982).

    Args:
        project_id: Id of the project.
        task: Only the images of this task (#2422).
        offset: The first group of the page.
        limit: The most groups of the page.
        state: The shared state of the application.

    Returns:
        See :func:`~activelabel.curation.checks.duplicate_cards.duplicate_cards`.
    """
    manifest = state.manifest(project_id)
    return duplicate_cards(manifest, _scope(state, project_id, task), offset, limit)


@router.get("/projects/{project_id}/curation/duplicates/copies")
def curation_duplicate_copies(
    project_id: int, task: int | None = None, state: AppState = STATE
) -> dict[str, Any]:
    """The copies of every group of near duplicates, for "Select the copies of every group" (#3982).

    Args:
        project_id: Id of the project.
        task: Only the images of this task (#2422).
        state: The shared state of the application.

    Returns:
        ``{ids}``: each image but the one its group keeps.
    """
    return {"ids": copy_ids(state.manifest(project_id), _scope(state, project_id, task))}


@router.get("/projects/{project_id}/curation/suggested")
def suggested(
    project_id: int, count: bool = False, task: int | None = None, issue: str = "", state: AppState = STATE
) -> dict[str, Any]:
    """Images that are probably worth excluding (never excluded automatically).

    Args:
        project_id: Id of the project.
        count: Only the numbers (the step shows how many; the ids are read when the person acts, #1743).
        task: Only the images of this task (#2422).
        issue: Only the images of the check chosen in the step, as the grid filters them (``any``, a flag or
            several separated by commas; empty for every image): the suggestions stay inside the tile (#4115).
        state: The shared state of the application.

    Returns:
        ``{kinds}``: the images that are probably worth excluding by kind (``exact_duplicate``,
        ``near_duplicate``, ``blurry``) so each kind can be chosen apart; with ``count``, ``{total, kinds}``
        with how many images in all (each once) and in each kind.
    """
    manifest = state.manifest(project_id)
    members = _scope(state, project_id, task)
    if issue:
        reviewed = curation_record.load_reviewed(manifest.project_dir)
        shown = {r.id for r in image_query.flagged(manifest.active(), ACTIVE, issue, None, reviewed)}
        members = shown if members is None else shown & set(members)
    kinds = curation_summary.suggest_exclusions(manifest, members)
    if count:
        total = len({i for ids in kinds.values() for i in ids})
        return {"total": total, "kinds": {kind: len(ids) for kind, ids in kinds.items()}}
    return {"kinds": kinds}
