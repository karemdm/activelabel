"""Image endpoints: upload, import, list, files, exclude, restore and delete (see docs/DESIGN.md)."""

from __future__ import annotations

import mimetypes
from functools import partial
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Query, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from activelabel.core.storage import cached_read, read_json
from activelabel.curation.checks import issues
from activelabel.curation.similarity import index as similarity
from activelabel.curation.text_search import search as text_search
from activelabel.curation.uniqueness import scores as uniqueness
from activelabel.datasets.store import DatasetNotFound, DatasetStore
from activelabel.images import filters
from activelabel.images.ingest import check_folder, ingest_files, ingest_folder, thumbnail
from activelabel.images.manifest import ACTIVE, EXCLUDED, ImageRecord, Manifest
from activelabel.images.tags import forget_images
from activelabel.jobs.jobs import Progress
from activelabel.labels.model import (
    annotations_lock,
    image_values,
    load_annotations,
    load_annotations_readonly,
    save_annotations,
)
from activelabel.labels.tasks import Task
from activelabel.web.api.data.annotations import keep_uploaded_annotations
from activelabel.web.core.api_common import STATE, UPLOADS
from activelabel.web.core.errors import ApiError, bad_request
from activelabel.web.core.state import AppState
from activelabel.workspace.tasks_store import TaskNotFound, TaskStore
from activelabel.workspace.tasks_store import jobs as task_jobs

mimetypes.add_type("image/webp", ".webp")  # a system without the type would serve the original as binary
router = APIRouter(prefix="/api")
SIMILAR_COUNT = 24  # images shown by "Show similar" (#613)
TEXT_COUNT = 48  # images shown by a text search (#624)
MAX_PAGE = 500


class FolderImport(BaseModel):
    """Body of POST /projects/{id}/images/folder."""

    path: str


class ImageIds(BaseModel):
    """Body of the exclude / restore / delete calls."""

    ids: list[str] = Field(max_length=100_000)
    reason: str = Field("", max_length=500)
    confirm: bool = False


def _image_item(record: ImageRecord, labels: int) -> dict[str, Any]:
    """An image record as the image list shows it.

    Args:
        record: The image record.
        labels: How many labels the image has.

    Returns:
        The image as the interface lists it (without its file path).
    """
    item = record.as_dict()
    item.pop("file", None)
    item["labels"] = labels
    return item


# -- images -------------------------------------------------------------------
def ingest_uploads(manifest: Manifest, files: list[UploadFile]) -> tuple[dict[str, Any], list[str]]:
    """Store uploaded files with the ingest code; returns the report and the ids actually added, in order.

    Args:
        manifest: The image manifest of the project.
        files: The uploaded files.

    Returns:
        ``(report, ids)``: the ingest report and the ids actually added, in order.
    """
    report = ingest_files(manifest, [(f.filename or "image", f.file) for f in files])
    return report.as_dict(), report.ids


@router.post("/projects/{project_id}/images")
def upload_images(project_id: int, files: UPLOADS, state: AppState = STATE) -> dict[str, Any]:
    """Add uploaded images and .zip archives as a new task (the interface sends them in chunks).

    Args:
        project_id: Id of the project.
        files: The uploaded files.
        state: The shared state of the application.

    Returns:
        The ingest report; when annotation files came along, ``annotations_token`` is the token of the copy
        kept for step 2 (null when they could not be used).
    """
    manifest = state.manifest(project_id)
    tasks = TaskStore(state.store.dir(project_id))
    with tasks.locked():  # ingest and registration are atomic
        tasks.ensure()  # migrate before the new images exist, so they do not end up in "Task 1"
        report, added = ingest_uploads(manifest, files)
        if added:
            task = tasks.create(images=added)
            report["task"] = task.id
    if report["other_files_count"]:  # annotation files came with the images: step 2 opens with their report
        report["annotations_token"] = keep_uploaded_annotations(state, project_id, files)
    return report


def _import_folder_job(
    manifest: Manifest, tasks: TaskStore, folder: Path, root: Path | None, progress: Progress
) -> dict[str, Any]:
    """Body of the ``import_folder`` job: ingest the folder and put its images in a new task.

    Args:
        manifest: The image manifest of the project.
        tasks: The task store of the project.
        folder: The folder to import (already checked).
        root: The import root the folder must be inside of (``None`` when not restricted).
        progress: Where the job reports its progress.

    Returns:
        The ingest report, plus ``task`` (the new task id) when any image was added.
    """
    with tasks.locked():
        tasks.ensure()
        ingested = ingest_folder(manifest, folder, root, progress)
        result = ingested.as_dict()
        if ingested.ids:
            result["task"] = tasks.create(images=ingested.ids).id
        return result


@router.post("/projects/{project_id}/images/folder")
def import_folder(project_id: int, body: FolderImport, state: AppState = STATE) -> dict[str, Any]:
    """Import a folder of this machine (only inside ACTIVELABEL_IMPORT_ROOT) as a new task, as a job.

    A folder that is off limits or missing is refused at once (HTTP 400).

    Args:
        project_id: Id of the project.
        body: The folder to import.
        state: The shared state of the application.

    Returns:
        The queued job (id and state); its result is read from the job when it finishes.
    """
    manifest = state.manifest(project_id)
    root = state.settings.import_root
    try:
        folder = check_folder(Path(body.path).expanduser(), root)  # refused now, not later inside the job
    except ValueError as exc:
        raise bad_request(exc) from exc
    tasks = TaskStore(state.store.dir(project_id))
    job = partial(_import_folder_job, manifest, tasks, folder, root)
    return state.jobs.submit(project_id, "import_folder", job).as_dict()


def _uniqueness_scores(state: AppState, project_id: int) -> dict[str, float]:
    """The saved uniqueness scores of a project (empty before the first scoring).

    Args:
        state: The shared state of the application.
        project_id: Id of the project.

    Returns:
        Image id to score (0 to 1).
    """
    return cached_read(uniqueness.UniquenessStore(state.store.dir(project_id)).path, _scores_in)


def _scores_in(path: Path) -> dict[str, float]:
    """The uniqueness scores of a uniqueness file.

    Args:
        path: The file.

    Returns:
        Image id to score (shared by :func:`cached_read`: read-only).
    """
    data = read_json(path, {})
    scores = data.get("scores") if isinstance(data, dict) else None
    return dict(scores) if isinstance(scores, dict) else {}


def _map_group(state: AppState, project_id: int) -> dict[str, int]:
    """The group of each image on the similarity map (empty without a map).

    Args:
        state: The shared state of the application.
        project_id: Id of the project.

    Returns:
        Image id to group (``-1``: no group).
    """
    return cached_read(similarity.SimilarityStore(state.store.dir(project_id)).state_path, _groups_in)


def _groups_in(path: Path) -> dict[str, int]:
    """The group of each image in a similarity state file.

    Args:
        path: The file.

    Returns:
        Image id to group (shared by :func:`cached_read`: read-only).
    """
    data = read_json(path, {})
    points = data.get("points") if isinstance(data, dict) else None
    if not isinstance(points, dict):
        return {}
    return {str(i): int(g) for i, g in zip(points.get("ids", []), points.get("group", []), strict=False)}


@router.get("/projects/{project_id}/images")
def list_images(
    project_id: int,
    status: str = Query("active", pattern="^(active|excluded|all)$"),
    issue: str = "",
    ids: str = "",
    task: int | None = None,
    job: int | None = None,
    dataset: int | None = None,
    part: str | None = None,
    fold: int | None = None,
    sort: str = Query("", pattern="^(|uniqueness_desc|uniqueness_asc|name|added|objects)$"),
    unique_below: float | None = Query(None, ge=0, le=1),
    group: int | None = Query(None, ge=-1),
    similar_to: str = "",
    similar_count: int = Query(SIMILAR_COUNT, ge=1, le=MAX_PAGE),
    text_query: str = "",
    text_count: int = Query(TEXT_COUNT, ge=1, le=MAX_PAGE),
    zero_shot: str = "",
    annotated: str = "",
    classes: str = "",
    objects_min: int | None = Query(None, ge=0),
    objects_max: int | None = Query(None, ge=0),
    size: str = "",
    facets: bool = False,
    ids_only: bool = False,
    offset: int = Query(0, ge=0),
    limit: int = Query(60, ge=1, le=MAX_PAGE),
    state: AppState = STATE,
) -> dict[str, Any]:
    """A page of images, filtered by status, issue, task, job or a comma-separated list of ids.

    ``issue`` is one flag (blurry, dark, ...), several separated by commas (any of them) or ``any`` for every
    image with at least one flag. In a classification project every item also has ``classes``: the class names
    of its ground truth; in a regression project it has ``values``: its number per target
    (``{target: value}``).

    With ``task`` the items are in task order; ``job`` (1-based) needs ``task``. ``dataset`` keeps the
    images of a dataset version, of one ``part`` (train, val, test) or ``fold`` (0-based).

    Args:
        project_id: Id of the project.
        status: ``active``, ``excluded`` or ``all``.
        issue: Keep the images flagged with this issue (several separated by commas: with any of them).
        ids: Comma-separated image ids to keep, in this order (a ``sort`` or ``similar_to`` still wins).
        task: Keep the images of this task.
        job: Keep the images of this job (1-based; needs ``task``).
        dataset: Keep the images of this dataset version.
        part: With ``dataset``: ``train``, ``val`` or ``test``.
        fold: With ``dataset``: keep this fold (0-based).
        sort: ``uniqueness_desc`` (most unique first) or ``uniqueness_asc`` (most repeated first), by the
            saved uniqueness scores, images without a score last; ``name`` (by file name), ``added`` (oldest
            first) or ``objects`` (most labels first). Empty keeps the order of the project.
        unique_below: Keep the images whose uniqueness is below this value (0 to 1); images without a score
            are left out.
        group: Keep the images of this group of the similarity map (``-1``: the ones HDBSCAN left without a
            group); an image that is not on the map is left out.
        similar_to: Keep this image and the ``similar_count`` images whose embeddings (similarity map) are
            closest to it, nearest first (#613); each of them gets ``distance``.
        similar_count: With ``similar_to``: how many similar images.
        text_query: Keep the ``text_count`` images that the last text search (#624) found best for this
            description, best first; each of them gets ``text_score`` (the cosine). The search must have been
            made with this description.
        text_count: With ``text_query``: how many images.
        zero_shot: Keep the images the last zero-shot classification suggested this class for, the most
            confident first.
        annotated: ``yes`` (at least one label) or ``no`` (#901, :mod:`activelabel.images.filters`).
        classes: Comma-separated class names: keep the images with a label of any of them.
        objects_min: Keep the images with at least this many labels.
        objects_max: Keep the images with at most this many labels.
        size: Comma-separated object sizes (``tiny``, ``small``, ``medium``, ``large``): keep the images with
            a box of any of them.
        facets: Also answer ``facets``: images per value of each of these four filters, among the images
            the other filters keep.
        ids_only: Answer only ``{total, ids}``: the ids of every image the filters keep, in their order, with
            no page (``offset`` and ``limit`` are left aside). "Select all" of a filter asks this once (#855).
        offset: Items to skip.
        limit: Items to return.
        state: The shared state of the application.

    Returns:
        ``{total, ids}`` with ``ids_only``, else ``{total, items}`` (plus ``facets`` when asked, see
        :func:`activelabel.images.filters.facets`): how
        many images match and the requested page; an item has ``uniqueness`` when
        it was scored, ``distance`` with ``similar_to``, ``text_score`` with ``text_query``, ``zero_shot``
        (``{label, confidence}``: the class suggested without training, apart from the labels) when the
        image has one, and ``task`` (``{id, name}``) when a task holds it.

    Raises:
        ApiError: 409 ``similarity_map_needed`` without the embeddings of a similarity map, 404
            ``image_not_on_map`` when ``similar_to`` is not on it, 409 ``text_search_needed`` when the last
            text search is not one of ``text_query`` (plus the errors of the other filters).
    """
    manifest = state.manifest(project_id)
    try:
        wanted = filters.parse(annotated, classes, objects_min, objects_max, size)
    except filters.FilterError as error:
        raise bad_request(error) from None
    records = manifest.all_readonly()  # only read here, built once while the file does not change (#1009)
    if job is not None and task is None:
        raise ApiError(400, "task_required", "Give the task of the job.")
    if (part is not None or fold is not None) and dataset is None:
        raise ApiError(400, "dataset_required", "Give the dataset version of the part or fold.")
    if task is not None:
        try:
            chosen = TaskStore(state.store.dir(project_id)).get(task)
        except TaskNotFound:
            raise ApiError(404, "task_not_found", "This task does not exist.") from None
        order = chosen.images
        if job is not None:
            found = [j for j in task_jobs(chosen) if j.n == job]
            if not found:
                raise ApiError(404, "job_not_found", "This job does not exist.")
            order = found[0].image_ids
        by_id = {r.id: r for r in records}
        records = [by_id[i] for i in order if i in by_id]
    if dataset is not None:
        try:
            members = DatasetStore(state.store.dir(project_id)).image_ids(dataset, part, fold)
        except DatasetNotFound:
            raise ApiError(404, "dataset_not_found", "This dataset version does not exist.") from None
        except ValueError as error:
            raise bad_request(error) from None
        if task is None:
            by_id = {r.id: r for r in records}
            records = [by_id[i] for i in members if i in by_id]
        else:
            keep = set(members)
            records = [r for r in records if r.id in keep]
    if status != "all":
        records = [r for r in records if r.status == status]
    if issue == "any":
        records = [r for r in records if r.issues]
    elif issue:  # one flag, or several separated by commas: any of them (the dark-or-bright tile, #865)
        wanted_issues = set(issue.split(","))
        records = [r for r in records if wanted_issues.intersection(r.issues)]
    if ids:  # in the order given (the worst images of an evaluation, the next images to annotate)
        given = {image_id: k for k, image_id in enumerate(ids.split(","))}
        records = sorted((r for r in records if r.id in given), key=lambda r: given[r.id])
    if group is not None:
        in_group = _map_group(state, project_id)
        records = [r for r in records if in_group.get(r.id) == group]
    scores = _uniqueness_scores(state, project_id)
    if unique_below is not None:
        records = [r for r in records if r.id in scores and scores[r.id] < unique_below]
    suggested = _zero_shot(state, project_id)
    if zero_shot:  # the most confident first (a sort or a ranking below still wins)
        records = sorted(
            (r for r in records if r.id in suggested and suggested[r.id]["label"] == zero_shot),
            key=lambda r: -float(suggested[r.id]["confidence"]),
        )
    annotations = load_annotations_readonly(state.store.dir(project_id))
    facts: dict[str, filters.Facts] = {}
    if wanted.active or facets or sort == "objects":  # one pass over the labels of the images still kept
        facts = filters.facts_for(annotations, (r.id for r in records))  # worked out once per version (#1009)
    counted: dict[str, dict[str, int]] | None = None
    if facets:
        counted = filters.facets(wanted, facts, (r.id for r in records), state.project(project_id).classes)
    if wanted.active:
        records = [r for r in records if filters.keeps(wanted, facts[r.id])]
    distance: dict[str, float] = {}
    text_score: dict[str, float] = {}
    if similar_to:  # the order of the similarity map wins over the sort
        distance = _similar(state, project_id, similar_to, similar_count)
        by_id = {r.id: r for r in records}
        records = [by_id[i] for i in distance if i in by_id]
    elif text_query:  # the order of the search wins over the sort
        text_score = _text_matches(state, project_id, text_query, {r.id for r in records}, text_count)
        by_id = {r.id: r for r in records}
        records = [by_id[i] for i in text_score]
    elif sort == "name":
        records = sorted(records, key=lambda r: r.name.casefold())
    elif sort == "added":
        records = sorted(records, key=lambda r: r.added)
    elif sort == "objects":
        records = sorted(records, key=lambda r: -facts[r.id].objects)
    elif sort:
        sign = -1 if sort == "uniqueness_desc" else 1
        records = sorted(records, key=lambda r: (r.id not in scores, sign * scores.get(r.id, 0.0)))
    if ids_only:  # every id of the filter in one answer, a few bytes each (#855)
        return {"total": len(records), "ids": [r.id for r in records]}
    counts = {k: len(v) for k, v in annotations.images.items()} if annotations else {}
    classified = annotations is not None and annotations.task == Task.CLASSIFICATION
    measured = annotations is not None and annotations.task == Task.REGRESSION
    duplicate_of = issues.load_duplicate_of(state.store.dir(project_id))
    names = {r.id: r.name for r in manifest.all_readonly()} if duplicate_of else {}
    page = records[offset : offset + limit]
    wanted_on_page = {r.id for r in page}
    task_of = {  # the task of each image of the page, for the image window (#339)
        image_id: {"id": found.id, "name": found.name}
        for found in TaskStore(state.store.dir(project_id)).load()
        for image_id in found.images
        if image_id in wanted_on_page
    }
    items = []
    for record in page:
        item = _image_item(record, counts.get(record.id, 0))
        if classified and annotations:
            item["classes"] = sorted({lb.label for lb in annotations.images.get(record.id, [])})
        if record.id in scores:
            item["uniqueness"] = scores[record.id]
        if measured and annotations:  # the values, and the predicted ones waiting for review (#712)
            item["values"], item["suggested"] = image_values(annotations.images.get(record.id, []))
        original = duplicate_of.get(record.id)
        if original and "near_duplicate" in record.issues:
            item["duplicate_of"], item["duplicate_of_name"] = original, names.get(original, "")
        if record.id in distance:
            item["distance"] = distance[record.id]
        if record.id in text_score:
            item["text_score"] = text_score[record.id]
        if record.id in suggested:
            item["zero_shot"] = suggested[record.id]
        if record.id in task_of:
            item["task"] = task_of[record.id]
        items.append(item)
    answer: dict[str, Any] = {"total": len(records), "items": items}
    if counted is not None:
        answer["facets"] = counted
    return answer


def _similar(state: AppState, project_id: int, image_id: str, count: int) -> dict[str, float]:
    """An image and the images most similar to it on the similarity map, nearest first.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        image_id: The image to compare with.
        count: How many similar images.

    Returns:
        ``{image id: cosine distance}``, the image itself first (distance 0).

    Raises:
        ApiError: 409 ``similarity_map_needed`` without embeddings, 404 ``image_not_on_map``.
    """
    saved = similarity.SimilarityStore(state.store.dir(project_id)).load_map_vectors()
    if saved is None:
        raise ApiError(409, "similarity_map_needed", "Compute the similarity map first.")
    ids, vectors, _ = saved
    try:
        near = similarity.similar_to(ids, vectors, image_id, count)
    except KeyError:
        raise ApiError(404, "image_not_on_map", "This image is not on the similarity map.") from None
    return {image_id: 0.0, **dict(near)}


def _text_matches(
    state: AppState, project_id: int, query: str, kept: set[str], count: int
) -> dict[str, float]:
    """The images the last text search found best for a description (#624), best first.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        query: The description (as typed: it is cleaned like the search cleaned it).
        kept: The images the other filters keep.
        count: How many images at most.

    Returns:
        ``{image id: cosine}`` of the best ``count`` images of ``kept``.

    Raises:
        ApiError: 409 ``text_search_needed`` when the last finished search is not one of this description
            (a newer search may be running: the finished one is shown until it is done).
    """
    saved = text_search.search_store(state.store.dir(project_id)).read()
    scores = saved.get("scores")
    cleaned = " ".join(query.split())
    if saved.get("query") != cleaned or not isinstance(scores, dict):
        raise ApiError(409, "text_search_needed", "Search for this description first.")
    found = [(image_id, float(score)) for image_id, score in scores.items() if image_id in kept]
    return dict(found[:count])


def _zero_shot(state: AppState, project_id: int) -> dict[str, dict[str, Any]]:
    """The class each image got from the last zero-shot classification (#624), apart from its labels.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.

    Returns:
        ``{image id: {"label", "confidence"}}`` (empty without a classification).
    """
    return cached_read(text_search.zero_shot_store(state.store.dir(project_id)).path, _suggestions_in)


def _suggestions_in(path: Path) -> dict[str, dict[str, Any]]:
    """The class of each image in a zero-shot state file.

    Args:
        path: The file.

    Returns:
        ``{image id: {"label", "confidence"}}`` (shared by :func:`cached_read`: read-only).
    """
    data = read_json(path, {})
    predictions = data.get("predictions") if isinstance(data, dict) else None
    if not isinstance(predictions, dict):
        return {}
    return {
        image_id: {"label": label, "confidence": confidence}
        for image_id, (label, confidence) in predictions.items()
    }


def _record(state: AppState, project_id: int, image_id: str) -> tuple[Any, ImageRecord]:
    """The manifest and the record of an image, or HTTP 404.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        image_id: Id of the image.

    Returns:
        ``(manifest, record)`` of the image.
    """
    manifest = state.manifest(project_id)
    try:
        return manifest, manifest.get(image_id)
    except KeyError:
        raise ApiError(404, "image_not_found", "This image is not in the project.") from None


def _file_missing(record: ImageRecord) -> ApiError:
    """The HTTP 404 of an image whose original file is no longer on disk.

    Args:
        record: The image.

    Returns:
        ``ApiError`` 404 ``image_file_missing`` naming the image.
    """
    return ApiError(
        404, "image_file_missing", "The file of this image is missing from the project.", name=record.name
    )


def _original(manifest: Manifest, record: ImageRecord) -> Path:
    """Path of the original file of an image, checked to exist.

    Args:
        manifest: Images of the project.
        record: The image.

    Returns:
        The path of the original file.

    Raises:
        ApiError: 404 ``image_file_missing`` when the file is gone (deleted or moved outside the app).
    """
    path = manifest.file_path(record)
    if not path.is_file():
        raise _file_missing(record)
    return path


@router.get("/projects/{project_id}/images/{image_id}/thumb")
def image_thumb(project_id: int, image_id: str, state: AppState = STATE) -> FileResponse:
    """Thumbnail (JPEG, made on first request).

    Args:
        project_id: Id of the project.
        image_id: Id of the image.
        state: The shared state of the application.

    Returns:
        The thumbnail as a JPEG file response.

    Raises:
        ApiError: 404 ``image_not_found`` or ``image_file_missing``; 422 ``image_file_unreadable`` when the
            original cannot be decoded.
    """
    manifest, record = _record(state, project_id, image_id)
    _original(manifest, record)
    try:
        path = thumbnail(manifest, record)
    except FileNotFoundError:
        raise _file_missing(record) from None
    except OSError:
        raise ApiError(
            422, "image_file_unreadable", "The file of this image cannot be read.", name=record.name
        ) from None
    return FileResponse(path, headers={"Cache-Control": "max-age=86400"})


@router.get("/projects/{project_id}/images/{image_id}/file")
def image_file(project_id: int, image_id: str, state: AppState = STATE) -> FileResponse:
    """The original file.

    Args:
        project_id: Id of the project.
        image_id: Id of the image.
        state: The shared state of the application.

    Returns:
        The original file.

    Raises:
        ApiError: 404 ``image_not_found`` or ``image_file_missing``.
    """
    manifest, record = _record(state, project_id, image_id)
    return FileResponse(_original(manifest, record), filename=Path(record.name).name)


@router.post("/projects/{project_id}/images/exclude")
def exclude_images(project_id: int, body: ImageIds, state: AppState = STATE) -> dict[str, int]:
    """Leave images out of the project (reversible).

    Args:
        project_id: Id of the project.
        body: The image ids and the reason.
        state: The shared state of the application.

    Returns:
        ``{changed}``: how many images changed.
    """
    return {"changed": state.manifest(project_id).set_status(body.ids, EXCLUDED, body.reason)}


@router.post("/projects/{project_id}/images/restore")
def restore_images(project_id: int, body: ImageIds, state: AppState = STATE) -> dict[str, int]:
    """Bring excluded images back.

    Args:
        project_id: Id of the project.
        body: The image ids.
        state: The shared state of the application.

    Returns:
        ``{changed}``: how many images changed.
    """
    return {"changed": state.manifest(project_id).set_status(body.ids, ACTIVE)}


@router.post("/projects/{project_id}/images/delete")
def delete_images(project_id: int, body: ImageIds, state: AppState = STATE) -> dict[str, int]:
    """Delete images and their files for good (also their annotations and thumbnails).

    Args:
        project_id: Id of the project.
        body: The image ids and the confirmation.
        state: The shared state of the application.

    Returns:
        ``{deleted}``: how many images were deleted.
    """
    if not body.confirm:
        raise ApiError(400, "confirm_required", "Deleting cannot be undone: confirm it first.")
    return {"deleted": delete_image_files(state, project_id, body.ids)}


def delete_image_files(state: AppState, project_id: int, ids: list[str]) -> int:
    """Delete images for good: files, thumbnails, annotations, tags and their place in a task.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        ids: The images to delete.

    Returns:
        How many images were deleted.
    """
    state.busy(project_id, training=True)
    manifest = state.manifest(project_id)
    project_dir = state.store.dir(project_id)
    tasks = TaskStore(project_dir)
    with tasks.locked():
        tasks.load()  # migrate first, then take the images out
        known = manifest.load()
        ids = [i for i in dict.fromkeys(ids) if i in known]  # only this project's images reach the disk
        deleted = manifest.delete(ids)
        tasks.remove_images(ids)
    for image_id in ids:
        (project_dir / "thumbs" / f"{image_id}.jpg").unlink(missing_ok=True)
    with annotations_lock(project_dir):
        annotations = load_annotations(project_dir)
        if annotations and any(i in annotations.images for i in ids):
            for image_id in ids:
                annotations.images.pop(image_id, None)
            save_annotations(project_dir, annotations)
    forget_images(project_dir, ids)
    return deleted
