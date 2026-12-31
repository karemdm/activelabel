"""HTTP API of the similarity map of the curation (embeddings, 2-D map and groups)."""

from __future__ import annotations

import logging
from functools import partial
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Query

from activelabel.core.constants import UNFINISHED
from activelabel.core.errors import CodedError
from activelabel.curation.checks import similar
from activelabel.curation.similarity import class_pairs, clustering_job, embedding_models
from activelabel.curation.similarity import job as similarity_job
from activelabel.curation.similarity import summary as cluster_summary
from activelabel.images import curation_record
from activelabel.images import similarity_index as similarity
from activelabel.labels.model import load_annotations_readonly
from activelabel.labels.tasks import Task
from activelabel.training.environment import devices
from activelabel.training.environment.setup import TrainingEnvironment
from activelabel.web.core.api_common import STATE, Body, OffsetQuery, task_image_ids
from activelabel.web.core.errors import ApiError, bad_request
from activelabel.web.core.features_report import installed_packages
from activelabel.web.core.state import AppState
from activelabel.workspace.projects import Project, ProjectNotFound

LOG = logging.getLogger(__name__)
router = APIRouter(prefix="/api")


class ClusteringBody(Body):
    """Body of POST /projects/{id}/curation/similarity/clustering."""

    method: str = "auto"
    groups: int = 0
    min_size: int = 5


class StartBody(Body):
    """Body of POST /projects/{id}/curation/similarity."""

    device: str = "auto"
    model: str = embedding_models.DEFAULT
    grouping: ClusteringBody | None = None


def _active_ids(state: AppState, project_id: int) -> set[str]:
    """Ids of the active images of a project.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.

    Returns:
        The ids.
    """
    return set(state.manifest(project_id).active_ids())  # no record built per image (#2142)


@router.get("/projects/{project_id}/curation/similarity/requirements")
def similarity_requirements(
    project_id: int, model: str = embedding_models.DEFAULT, state: AppState = STATE
) -> dict[str, Any]:
    """What the map needs before it is asked for (#664): packages to install, devices and images.

    The interface reads it before starting a map: it confirms the first install of PyTorch with the same text
    as the training dialog, offers the devices and refuses a project with too few images.

    Args:
        project_id: Id of the project.
        model: The embedding model asked for (its packages are the ones listed).
        state: The shared state of the application.

    Returns:
        ``{packages, missing, install_needed, devices, images, min_images, models, default_model}``:
        ``missing`` are the packages of ``model`` the training environment lacks (all of them before it
        exists); ``devices`` the device choices of this computer; ``images`` the active images; ``models``
        the embedding models (key, label, license, download size, packages; see
        :mod:`activelabel.curation.similarity.embedding_models`).

    Raises:
        ApiError: 400 ``embedding_model_unknown`` for a model that is not offered.
    """
    try:
        needed = list(embedding_models.packages(model))
    except CodedError as exc:
        raise bad_request(exc) from None
    images = len(_active_ids(state, project_id))
    env = TrainingEnvironment(state.settings.workspace)
    missing = env.missing(needed, installed_packages(env.path, env) or {})  # no environment: all of them
    return {
        "packages": needed,
        "missing": missing,
        "install_needed": bool(missing),
        "devices": devices.available(env),
        "images": images,
        "min_images": similarity_job.MIN_IMAGES,
        "models": embedding_models.listing(),
        "default_model": embedding_models.DEFAULT,
    }


def of_task(data: dict[str, Any], task: int, keep: set[str]) -> dict[str, Any]:
    """The map of one task: the same coordinates and clusters, only the points of its images (#1293).

    Args:
        data: The saved state of a finished map.
        task: Id of the task.
        keep: The ids of its images.

    Returns:
        The state with the points of the task, each cluster's ``size`` counted in the task (a cluster with
        none stays, with size 0), ``task`` and a ``points_version`` of its own.
    """
    points, groups = similarity.points_of(data, keep)
    version = f"{data.get('points_version') or ''}:task{task}"
    return {**data, "points": points, "groups": groups, "task": task, "points_version": version}


@router.get("/projects/{project_id}/curation/similarity")
def similarity_state(
    project_id: int,
    points: bool = True,
    model: str | None = None,
    task: int | None = None,
    state: AppState = STATE,
) -> dict[str, Any]:
    """The similarity map of a project: state of the computation and, once done, the map and its groups.

    The interface polls this while a map is computed; with ``points=0`` the answer leaves the (large) points
    out and says which version of them the map has, so the points are read once per map (#814).

    An outdated map (images added or left, another network chosen, a computation canceled) stays on screen,
    without the images that left the project: its clusters and drawn outlines stay valid (#1535, #3969).
    Only while there is no finished map to show and embeddings are kept, the points are an instant layout
    (PCA, no clusters) marked ``provisional``; the job replaces it when it is done. It is never saved and
    its ``points_version`` is its map key, so the groups drawn on the saved map are not outdated by it.

    Args:
        project_id: Id of the project.
        points: ``False`` leaves ``points`` out of the answer.
        model: The embedding model chosen now; the map is outdated when it was made by another one.
        task: Show the map of this task (see :func:`of_task`); None shows every image.
        state: The shared state of the application.

    Returns:
        The saved state (``{}`` when there is nothing to show) with ``outdated``, ``points_count`` (images
        on the map), ``points_version`` (changes when the points do: a new map, a regrouping or another
        task) and ``provisional`` (the points are the instant layout, ``method`` ``pca``); without the
        ``near_pairs`` of the map.

    Raises:
        ApiError: 404 ``task_not_found``.
    """
    active = _active_ids(state, project_id)
    keep = task_image_ids(state, project_id, task) if task is not None else set()
    project_dir = state.store.dir(project_id)
    data = similarity_job.state(state.runner, project_dir, active, model)
    version = str(data.get("points_version") or "")
    shown = data.get("points") or {}
    instant_wanted = not shown.get("ids")
    if shown.get("ids") and data.get("outdated"):
        kept = similarity.on_active(data, active)  # the finished map stays, without the images that left
        if kept is None:
            instant_wanted = True
        else:
            data, shown, version = kept, kept["points"], kept["points_version"]
    if instant_wanted:
        instant = similarity.provisional_map(similarity.SimilarityStore(project_dir), active)
        if instant is not None:
            shown = instant["points"]
            data = {**data, **instant}
            version = "provisional-" + similarity.map_key(data.get("backbone") or "", shown["ids"])
    if not data:
        return data
    if task is not None:
        data = of_task({**data, "points": shown, "points_version": version}, task, keep)
        shown, version = data["points"], data["points_version"]
    data = {**data, "points_count": len(shown.get("ids") or []), "points_version": version}
    data.pop("near_pairs", None)  # the curation reads them from the file: the interface never did (#1743)
    if not points:
        data.pop("points", None)
    return data


@router.get("/projects/{project_id}/curation/similarity/clusters")
def cluster_stats_of(project_id: int, task: int | None = None, state: AppState = STATE) -> dict[str, Any]:
    """How annotated and how mixed each cluster is (#1404, #1412), from the stored labels.

    Args:
        project_id: Id of the project.
        task: Sum up the clusters in the map of this task (see :func:`of_task`); None: every image.
        state: The shared state of the application.

    Returns:
        ``{"clusters": []}`` without a finished map, else ``{"clusters": [...]}`` (see
        :func:`activelabel.curation.similarity.summary.cluster_stats`).

    Raises:
        ApiError: 404 ``task_not_found``.
    """
    project_dir = state.store.dir(project_id)
    data = similarity_job.state(state.runner, project_dir, set())
    if task is not None and data:
        data = of_task(data, task, task_image_ids(state, project_id, task))
    if not (data.get("points") or {}).get("ids"):
        return {"clusters": []}
    annotations = load_annotations_readonly(project_dir)
    project = state.project(project_id)
    found = cluster_summary.cluster_stats(data, _active_ids(state, project_id), annotations, project.task)
    return {"clusters": found}


@router.get("/projects/{project_id}/curation/similarity/clusters/{group}")
def cluster_summary_of(
    project_id: int, group: int, task: int | None = None, state: AppState = STATE
) -> dict[str, Any]:
    """The summary of one cluster of the map (#1289): size, share, annotations, typical image and a sample.

    Args:
        project_id: Id of the project.
        group: The cluster (``-1``: the images without one).
        task: Sum up the cluster in the map of this task (see :func:`of_task`); None: every image.
        state: The shared state of the application.

    Returns:
        ``{"ready": False}`` without a finished map, else ``{"ready": True, ...}`` with the summary (see
        :func:`activelabel.curation.similarity.summary.cluster_summary`), worked out once per version of the
        points of the map, and ``typical_image`` (``{id, name, status, width, height}`` of the typical image,
        for the lightbox; None without one).

    Raises:
        ApiError: 404 ``cluster_not_found`` for a cluster that is not on the map, 404 ``task_not_found``.
    """
    project = state.project(project_id)
    project_dir = state.store.dir(project_id)
    data = similarity_job.state(state.runner, project_dir, set())
    if task is not None and data:
        data = of_task(data, task, task_image_ids(state, project_id, task))
    if not (data.get("points") or {}).get("ids"):
        return {"ready": False}
    known = {int(g.get("group", -2)) for g in data.get("groups") or []} | {similarity.NOISE}
    if group not in known:
        raise ApiError(404, "cluster_not_found", "That cluster is not on the map.")
    active = _active_ids(state, project_id)
    annotations = load_annotations_readonly(project_dir)
    found = cluster_summary.cached_summary(str(project_dir), data, group, active, annotations, project.task)
    record = state.manifest(project_id).load().get(found["typical"] or "")
    image = {k: getattr(record, k) for k in ("id", "name", "status", "width", "height")} if record else None
    return {"ready": True, **found, "typical_image": image}


@router.get("/projects/{project_id}/curation/similarity/marks")
def similarity_marks(
    project_id: int, model: str | None = None, task: int | None = None, state: AppState = STATE
) -> dict[str, Any]:
    """Which images are annotated and the class of each, to color the dots of the map (#1403).

    One small number per point of the map the same ``model`` and ``task`` show (see
    :func:`similarity_state`), not the ids again (#1743).

    Args:
        project_id: Id of the project.
        model: The embedding model chosen now (as in :func:`similarity_state`).
        task: The task whose map is shown; None: every image.
        state: The shared state of the application.

    Returns:
        ``{"points_version", "classes", "codes"}``: the version of the points the codes follow (see
        :func:`activelabel.curation.similarity.summary.point_marks`).

    Raises:
        ApiError: 404 ``task_not_found``.
    """
    project = state.project(project_id)
    shown = similarity_state(project_id, True, model, task, state)
    ids = (shown.get("points") or {}).get("ids") or []
    annotations = load_annotations_readonly(state.store.dir(project_id))
    marks = cluster_summary.image_marks(annotations, _active_ids(state, project_id), list(project.classes))
    version = str(shown.get("points_version") or "")
    return {"points_version": version, **cluster_summary.point_marks(marks, ids)}


@router.get("/projects/{project_id}/curation/similarity/class-pairs")
def confusable_classes(project_id: int, state: AppState = STATE) -> dict[str, Any]:
    """The pairs of classes the embeddings of the map mix up the most (#969), classification only.

    Worked out from the saved embeddings on each call (no job: a nearest-neighbor search of the active
    images, a block of rows at a time).

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        ``{"ready": False}`` without the embeddings of a map (the interface offers to compute it), else
        ``{"ready": True, "images", "classes", "pairs"}`` (see
        :func:`activelabel.curation.similarity.class_pairs.confusable_pairs`), over the active images on the
        map and the labels of the annotated ones (pre-annotations left out).

    Raises:
        ApiError: 400 ``class_pairs_classification_only`` in a project of another type.
    """
    project = state.project(project_id)
    if project.task is not Task.CLASSIFICATION:
        raise ApiError(400, "class_pairs_classification_only", "Class pairs are for classification.")
    project_dir = state.store.dir(project_id)
    saved = similarity.SimilarityStore(project_dir).load_map_vectors()
    if saved is None:
        return {"ready": False}
    ids, vectors, _ = saved
    active = _active_ids(state, project_id)
    rows = [k for k, image_id in enumerate(ids) if image_id in active]
    annotations = load_annotations_readonly(project_dir)
    images = annotations.images if annotations else {}
    # the labels of the annotated images: a pre-annotation waiting for review is not a label yet (#1744)
    labelled = cluster_summary.annotated_labels(images, [ids[k] for k in rows])
    label_sets = {ids[k]: [lb.label for lb in labelled.get(ids[k], [])] for k in rows}
    found = class_pairs.confusable_pairs([ids[k] for k in rows], vectors[rows], label_sets)
    return {"ready": True, **found}


@router.get("/projects/{project_id}/curation/similarity/similar-groups")
def similar_image_groups(
    project_id: int,
    distance: float | None = Query(None, allow_inf_nan=False),
    offset: OffsetQuery = 0,
    limit: int = Query(similar.PAGE, ge=1, le=100),
    state: AppState = STATE,
) -> dict[str, Any]:
    """One page of the groups of similar images of the map (#1738), with the cut-off and its range.

    Args:
        project_id: Id of the project.
        distance: The cut-off asked for (None: the map's default, see
            :mod:`activelabel.curation.checks.similar`).
        offset: The first group of the page (0 or more).
        limit: Groups per page (1 to 100; anything else is a 422).
        state: The shared state of the application.

    Returns:
        See :func:`activelabel.curation.checks.similar.similar_groups`.
    """
    project_dir = state.store.dir(project_id)
    near = curation_record.load_thresholds(project_dir).embedding_distance
    active = _active_ids(state, project_id)
    return similar.similar_groups(project_dir, near, active, distance, offset, limit)


@router.post("/projects/{project_id}/curation/similarity")
def start_similarity(
    project_id: int, body: StartBody | None = None, state: AppState = STATE
) -> dict[str, Any]:
    """Queue the computation of the map (global queue, in the lane of its device).

    Args:
        project_id: Id of the project.
        body: Where the network runs, which model makes the embeddings and, optionally, how to group the map
            (the job applies it and saves it with the map). A map made with another model than the one asked
            for is replaced by the new one (the two are never mixed).
        state: The shared state of the application.

    Returns:
        The saved state, queued.

    Raises:
        ApiError: 409 ``similarity_running`` when the map is queued or running, 409 ``clustering_running``
            while a regrouping is, 400 ``similarity_too_few_images`` below ``MIN_IMAGES`` active images and
            400 ``embedding_model_unknown`` for a model that is not offered, 400 ``cluster_method_unknown``,
            ``cluster_groups_range`` or ``cluster_min_size_small`` for a grouping out of range and 400 for a
            device this computer does not have.
    """
    project = state.project(project_id)
    manifest = state.manifest_with_images(project_id)
    project_dir = state.store.dir(project_id)
    active = {r.id for r in manifest.active()}
    with similarity.SimilarityStore(project_dir).lock:  # checked and queued at once (#1744)
        _refuse_running(state, project_dir, active)
        return _queue_map(state, project, project_dir, active, body)


@router.post("/projects/{project_id}/curation/similarity/resume")
def resume_similarity(project_id: int, state: AppState = STATE) -> dict[str, Any]:
    """Go on with a canceled or interrupted map, with the model, device and grouping it had (#3437).

    The embeddings it kept are read again: only the images left are embedded.

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        The saved state, queued.

    Raises:
        ApiError: 409 ``similarity_not_resumable`` for a map that is not stopped or kept nothing, and as
            :func:`start_similarity` says.
    """
    return _queue_again(state, project_id, kept_only=True)


def restore_similarity(state: AppState, entry: dict[str, Any]) -> None:
    """Queue again a map a stop of the app cut (``queue.json``), skipped when it cannot go on (#3437).

    Args:
        state: The shared state of the application.
        entry: The saved queue entry (``project_id``).
    """
    try:
        _queue_again(state, int(entry.get("project_id", 0)), kept_only=False)
    except (ApiError, CodedError, ProjectNotFound):
        LOG.info("The saved similarity map of project %s cannot go on", entry.get("project_id"))


def _queue_again(state: AppState, project_id: int, kept_only: bool) -> dict[str, Any]:
    """Queue a stopped map again with what it was asked with.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        kept_only: Refuse a map that kept no embedding (Retomar); a restart queues it again anyway.

    Returns:
        The saved state, queued.

    Raises:
        ApiError: 409 ``similarity_not_resumable`` and as :func:`start_similarity` says.
    """
    project = state.project(project_id)
    manifest = state.manifest_with_images(project_id)
    project_dir = state.store.dir(project_id)
    active = {r.id for r in manifest.active()}
    with similarity.SimilarityStore(project_dir).lock:
        _refuse_running(state, project_dir, active)
        data = similarity_job.state(state.runner, project_dir, active)
        if not similarity_job.resumable(data) or (kept_only and not data.get("left")):
            raise ApiError(
                409, "similarity_not_resumable", "Only a stopped map that kept embeddings goes on."
            )
        body = StartBody.model_validate({k: v for k, v in data["asked"].items() if v})
        return _queue_map(state, project, project_dir, active, body)


@router.post("/projects/{project_id}/curation/similarity/fiftyone")
def republish_similarity(project_id: int, state: AppState = STATE) -> dict[str, Any]:
    """Write the saved map to FiftyOne again, after its database did not take it (#3453).

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        The queued job (or the same one already queued or running); the map's ``fiftyone_error`` says how it
        went once it finished.

    Raises:
        ApiError: 409 ``similarity_running`` or ``clustering_running`` while the map changes (it is sent to
            FiftyOne at its end anyway), 409 ``similarity_map_needed`` without a map.
    """
    project = state.project(project_id)
    project_dir = state.store.dir(project_id)
    with similarity.SimilarityStore(project_dir).lock:
        _refuse_running(state, project_dir, _active_ids(state, project_id))
        if not isinstance(similarity.SimilarityStore(project_dir).read().get("points"), dict):
            raise ApiError(409, "similarity_map_needed", "Compute the similarity map first.")
        job = partial(similarity_job.republish, project, project_dir)
        return state.jobs.submit_once(project_id, "similarity_fiftyone", job).as_dict()


def _refuse_running(state: AppState, project_dir: Path, active: set[str]) -> None:
    """Refuse a new map or regrouping while either is queued or running (#1744).

    The caller holds the lock of ``similarity.json``: the check and the start are one step, so a regrouping
    never runs beside a new map and never writes its groups over it.

    Args:
        state: The shared state of the application.
        project_dir: Folder of the project.
        active: Ids of the active images.

    Raises:
        ApiError: 409 ``clustering_running`` or ``similarity_running``.
    """
    if clustering_job.state(state.runner, project_dir).get("status") in UNFINISHED:
        raise ApiError(409, "clustering_running", "The map is being regrouped.")
    if similarity_job.state(state.runner, project_dir, active).get("status") in UNFINISHED:
        raise ApiError(409, "similarity_running", "The similarity map is being computed.")


def _queue_map(
    state: AppState, project: Project, project_dir: Path, active: set[str], body: StartBody | None
) -> dict[str, Any]:
    """Queue the map once nothing else of the map runs (see :func:`start_similarity`).

    Args:
        state: The shared state of the application.
        project: The project.
        project_dir: Folder of the project.
        active: Ids of the active images.
        body: The device, the model and the grouping asked for.

    Returns:
        The saved state, queued.

    Raises:
        ApiError: 400 as :func:`start_similarity` says.
    """
    if len(active) < similarity_job.MIN_IMAGES:
        raise ApiError(
            400,
            "similarity_too_few_images",
            f"A map needs at least {similarity_job.MIN_IMAGES} images.",
            min=similarity_job.MIN_IMAGES,
            images=len(active),
        )
    try:
        device = devices.check_here(body.device if body else "auto", state.settings.workspace)
        with state.starting(project.id):  # a write of the project waits or is waited for
            return similarity_job.start(
                state.runner,
                project,
                project_dir,
                device,
                body.model if body else embedding_models.DEFAULT,
                body.grouping.model_dump() if body and body.grouping else None,
            )
    except (devices.DeviceError, CodedError) as exc:
        raise bad_request(exc) from None


@router.get("/projects/{project_id}/curation/similarity/clustering")
def clustering_state(project_id: int, state: AppState = STATE) -> dict[str, Any]:
    """The regrouping of the map: method asked for and state of the job.

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        The ``clustering`` entry (``{}`` when the map was never regrouped).
    """
    state.project(project_id)
    return clustering_job.state(state.runner, state.store.dir(project_id))


@router.post("/projects/{project_id}/curation/similarity/clustering")
def start_clustering(project_id: int, body: ClusteringBody, state: AppState = STATE) -> dict[str, Any]:
    """Queue the regrouping of the map (CPU lane of the global queue; the points stay, the groups change).

    Args:
        project_id: Id of the project.
        body: The method and its number (``groups`` for ``kmeans``, ``min_size`` for ``hdbscan``).
        state: The shared state of the application.

    Returns:
        The ``clustering`` entry, queued.

    Raises:
        ApiError: 409 ``clustering_running`` while a regrouping is queued or running, 409
            ``similarity_running`` while the map is, 409 ``similarity_map_needed`` without a map, 400
            ``cluster_method_unknown``, ``cluster_groups_range`` or ``cluster_min_size_small`` for a method or
            number out of range.
    """
    project = state.project(project_id)
    project_dir = state.store.dir(project_id)
    active = _active_ids(state, project_id)
    try:
        # the admission lock before the map's lock, as every write of the project takes it first
        with (
            state.starting(project.id),
            similarity.SimilarityStore(project_dir).lock,
        ):  # checked and queued at once (#1744)
            _refuse_running(state, project_dir, active)
            return clustering_job.start(
                state.runner, project, project_dir, body.method, body.groups, body.min_size
            )
    except CodedError as exc:
        raise bad_request(exc) from exc
