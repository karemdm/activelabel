"""The image list endpoint: a page of images, filtered, ranked and sorted (see docs/DESIGN.md).

The filters of the labels are in :mod:`activelabel.images.filters`; the uniqueness scores, the similarity map,
the text search and the zero-shot suggestions are read from the files the curation jobs wrote.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, Query

from activelabel.active_learning.rounds import RoundStore
from activelabel.core.storage import cached_read, read_json
from activelabel.curation.checks import issues
from activelabel.curation.similarity import drawn_groups
from activelabel.curation.similarity import index as similarity
from activelabel.curation.text_search import search as text_search
from activelabel.curation.uniqueness import scores as uniqueness
from activelabel.datasets.store import DatasetNotFound, DatasetStore
from activelabel.images import filters
from activelabel.images.manifest import ImageRecord
from activelabel.labels.model import AnnotationSet, image_values, is_preannotation, load_annotations_readonly
from activelabel.labels.tasks import Task
from activelabel.web.core.api_common import STATE
from activelabel.web.core.errors import ApiError, bad_request
from activelabel.web.core.state import AppState
from activelabel.workspace.tasks_store import TaskNotFound, TaskStore
from activelabel.workspace.tasks_store import jobs as task_jobs

router = APIRouter(prefix="/api")


SIMILAR_COUNT = 24  # images shown by "Show similar" (#613)
TEXT_COUNT = 48  # images shown by a text search (#624)
MAX_PAGE = 500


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


def task_image_ids(state: AppState, project_id: int, task: int) -> set[str]:
    """The images of one task.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        task: Id of the task.

    Returns:
        Their ids.

    Raises:
        ApiError: 404 ``task_not_found``.
    """
    try:
        return set(TaskStore(state.store.dir(project_id)).get(task).images)
    except TaskNotFound:
        raise ApiError(404, "task_not_found", "This task does not exist.") from None


def scope_ids(
    state: AppState, project_id: int, group: int | None, drawn: str, task: int | None = None
) -> list[str]:
    """The images of one scope of the similarity map, as ``group=`` and ``drawn=`` filter the gallery.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        group: Keep the images of this group of the map (``-1``: the ones left without a group); None
            keeps all.
        drawn: Keep the images of this group drawn on the map (its id); empty keeps all.
        task: Keep the images of this task (the map of a task, #1293); None keeps all.

    Returns:
        The ids, active and excluded, in the order of the project.

    Raises:
        ApiError: 404 ``task_not_found``.
    """
    ids = state.manifest(project_id).ids()
    if task is not None:
        in_task = task_image_ids(state, project_id, task)
        ids = [i for i in ids if i in in_task]
    if group is not None:
        in_group = _map_group(state, project_id)
        ids = [i for i in ids if in_group.get(i) == group]
    if drawn:
        in_drawn = drawn_groups.GroupStore(state.store.dir(project_id)).ids_of(drawn)
        ids = [i for i in ids if i in in_drawn]
    return ids


@dataclass
class ImageQuery:
    """The query parameters of the image list.

    Attributes:
        status: ``active``, ``excluded`` or ``all``.
        issue: Keep the images flagged with this issue (several separated by commas: with any of them).
        ids: Comma-separated image ids to keep, in this order (a ``sort`` or ``similar_to`` still wins).
        task: Keep the images of this task.
        job: Keep the images of this job (1-based; needs ``task``).
        round: Keep the images of this round of active learning, in the order they were chosen.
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
        drawn: Keep the images of this group drawn on the map (its id, #1290).
        similar_to: Keep this image and the ``similar_count`` images whose embeddings (similarity map) are
            closest to it, nearest first (#613); each of them gets ``distance``.
        similar_count: With ``similar_to``: how many similar images.
        text_query: Keep the ``text_count`` images that the last text search (#624) found best for this
            description, best first; each of them gets ``text_score`` (the cosine). The search must have been
            made with this description.
        text_count: With ``text_query``: how many images.
        zero_shot: Keep the images the last zero-shot classification suggested this class for, the most
            confident first.
        name: Keep the images whose file name contains this text (case does not matter).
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
    """

    status: str = Query("active", pattern="^(active|excluded|all)$")
    issue: str = ""
    ids: str = ""
    task: int | None = None
    job: int | None = None
    round: int | None = None
    dataset: int | None = None
    part: str | None = None
    fold: int | None = None
    sort: str = Query("", pattern="^(|uniqueness_desc|uniqueness_asc|name|added|objects)$")
    unique_below: float | None = Query(None, ge=0, le=1)
    group: int | None = Query(None, ge=-1)
    drawn: str = ""
    similar_to: str = ""
    similar_count: int = Query(SIMILAR_COUNT, ge=1, le=MAX_PAGE)
    text_query: str = ""
    text_count: int = Query(TEXT_COUNT, ge=1, le=MAX_PAGE)
    zero_shot: str = ""
    name: str = ""
    annotated: str = ""
    classes: str = ""
    objects_min: int | None = Query(None, ge=0)
    objects_max: int | None = Query(None, ge=0)
    size: str = ""
    facets: bool = False
    ids_only: bool = False
    offset: int = Query(0, ge=0)
    limit: int = Query(60, ge=1, le=MAX_PAGE)


QUERY = Depends(ImageQuery)


@router.get("/projects/{project_id}/images")
def list_images(project_id: int, query: ImageQuery = QUERY, state: AppState = STATE) -> dict[str, Any]:
    """A page of images, filtered by status, issue, task, job or a comma-separated list of ids.

    ``issue`` is one flag (blurry, dark, ...), several separated by commas (any of them) or ``any`` for every
    image with at least one flag. In a classification project every item also has ``classes``: the class names
    of its ground truth (a pre-annotation
    waiting for review is not one); in a regression project it has ``values``: its number per target
    (``{target: value}``).

    With ``round`` the items are the round's, in the order they were chosen.
    With ``task`` the items are in task order; ``job`` (1-based) needs ``task``. ``dataset`` keeps the
    images of a dataset version, of one ``part`` (train, val, test) or ``fold`` (0-based).

    Args:
        project_id: Id of the project.
        query: The filters, ranking, sort and page (:class:`ImageQuery`).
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
        wanted = filters.parse(
            query.annotated, query.classes, query.objects_min, query.objects_max, query.size
        )
    except filters.FilterError as error:
        raise bad_request(error) from None
    records = manifest.all_readonly()  # only read here, built once while the file does not change (#1009)
    records = _in_task(state, project_id, records, query.task, query.job)
    records = _in_round(state, project_id, records, query.round)
    records = _in_dataset(
        state, project_id, records, query.dataset, query.part, query.fold, query.task is None
    )
    records = _flagged(records, query.status, query.issue, query.ids)
    records = _named(records, query.name)
    if query.group is not None:
        in_group = _map_group(state, project_id)
        records = [r for r in records if in_group.get(r.id) == query.group]
    if query.drawn:
        in_drawn = drawn_groups.GroupStore(state.store.dir(project_id)).ids_of(query.drawn)
        records = [r for r in records if r.id in in_drawn]
    scores = _uniqueness_scores(state, project_id)
    if query.unique_below is not None:
        records = [r for r in records if r.id in scores and scores[r.id] < query.unique_below]
    suggested = _zero_shot(state, project_id)
    if query.zero_shot:  # the most confident first (a query.sort or a ranking below still wins)
        records = sorted(
            (r for r in records if r.id in suggested and suggested[r.id]["label"] == query.zero_shot),
            key=lambda r: -float(suggested[r.id]["confidence"]),
        )
    annotations = load_annotations_readonly(state.store.dir(project_id))
    facts: dict[str, filters.Facts] = {}
    if (
        wanted.active or query.facets or query.sort == "objects"
    ):  # one pass over the labels of the images still kept
        facts = filters.facts_for(annotations, (r.id for r in records))  # worked out once per version (#1009)
    counted: dict[str, dict[str, int]] | None = None
    if query.facets:
        counted = filters.facets(wanted, facts, (r.id for r in records), state.project(project_id).classes)
    if wanted.active:
        records = [r for r in records if filters.keeps(wanted, facts[r.id])]
    ranks = _Ranks(scores=scores, suggested=suggested)
    if query.similar_to:  # the order of the similarity map wins over the query.sort
        ranks.distance = _similar(state, project_id, query.similar_to, query.similar_count)
        by_id = {r.id: r for r in records}
        records = [by_id[i] for i in ranks.distance if i in by_id]
    elif query.text_query:  # the order of the search wins over the query.sort
        ranks.text_score = _text_matches(
            state, project_id, query.text_query, {r.id for r in records}, query.text_count
        )
        by_id = {r.id: r for r in records}
        records = [by_id[i] for i in ranks.text_score]
    elif query.sort:
        records = _sorted(records, query.sort, scores, facts)
    if query.ids_only:  # every id of the filter in one answer, a few bytes each (#855)
        return {"total": len(records), "ids": [r.id for r in records]}
    items = _page_items(
        state, project_id, records[query.offset : query.offset + query.limit], annotations, ranks
    )
    answer: dict[str, Any] = {"total": len(records), "items": items}
    if counted is not None:
        answer["facets"] = counted
    return answer


def _in_task(
    state: AppState, project_id: int, records: list[ImageRecord], task: int | None, job: int | None
) -> list[ImageRecord]:
    """The images of a task, or of one job of it, in task order (all of them without a task).

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        records: the images of the project.
        task: the task to keep (None: no filter).
        job: the job of the task to keep (1-based; needs ``task``).

    Returns:
        The images kept.

    Raises:
        ApiError: 400 ``task_required`` for a job without its task, 404 ``task_not_found``, 404
            ``job_not_found``.
    """
    if job is not None and task is None:
        raise ApiError(400, "task_required", "Give the task of the job.")
    if task is None:
        return records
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
    return [by_id[i] for i in order if i in by_id]


def _in_round(
    state: AppState, project_id: int, records: list[ImageRecord], number: int | None
) -> list[ImageRecord]:
    """The images of a round of active learning, in the order they were chosen (all of them without a round).

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        records: the images kept so far.
        number: the round to keep (None: no filter).

    Returns:
        The images kept.

    Raises:
        ApiError: 404 ``al_round_not_found``.
    """
    if number is None:
        return records
    found = next((r for r in RoundStore(state.store.dir(project_id)).list() if r["number"] == number), None)
    if found is None:
        raise ApiError(404, "al_round_not_found", "This round does not exist.", number=number)
    by_id = {r.id: r for r in records}
    return [by_id[i] for i in found["images"] if i in by_id]


def _in_dataset(
    state: AppState,
    project_id: int,
    records: list[ImageRecord],
    dataset: int | None,
    part: str | None,
    fold: int | None,
    reorder: bool,
) -> list[ImageRecord]:
    """The images of a dataset version, or of one part or fold of it (all of them without a version).

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        records: the images kept so far.
        dataset: the dataset version to keep (None: no filter).
        part: ``train``, ``val`` or ``test`` (needs ``dataset``).
        fold: the fold to keep (0-based; needs ``dataset``).
        reorder: put the images in the order of the version (False keeps the order of ``records``: a task's).

    Returns:
        The images kept.

    Raises:
        ApiError: 400 ``dataset_required`` for a part or fold without its version, 404 ``dataset_not_found``,
            400 for a part or fold the version does not have.
    """
    if (part is not None or fold is not None) and dataset is None:
        raise ApiError(400, "dataset_required", "Give the dataset version of the part or fold.")
    if dataset is None:
        return records
    try:
        members = DatasetStore(state.store.dir(project_id)).image_ids(dataset, part, fold)
    except DatasetNotFound:
        raise ApiError(404, "dataset_not_found", "This dataset version does not exist.") from None
    except ValueError as error:
        raise bad_request(error) from None
    if reorder:
        by_id = {r.id: r for r in records}
        return [by_id[i] for i in members if i in by_id]
    keep = set(members)
    return [r for r in records if r.id in keep]


def _flagged(records: list[ImageRecord], status: str, issue: str, ids: str) -> list[ImageRecord]:
    """The images of a status, with an issue flag, or among the given ids (in their order).

    Args:
        records: the images kept so far.
        status: ``active``, ``excluded`` or ``all``.
        issue: a flag, several separated by commas (any of them), ``any`` or empty.
        ids: comma-separated image ids, or empty.

    Returns:
        The images kept.
    """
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
    return records


def _named(records: list[ImageRecord], name: str) -> list[ImageRecord]:
    """The images whose file name (or an alias of it) contains a text, ignoring case.

    Args:
        records: the images kept so far.
        name: the text to look for; empty keeps every image.

    Returns:
        The images kept.
    """
    needle = name.strip().casefold()
    if not needle:
        return records
    return [r for r in records if any(needle in n.casefold() for n in (r.name, *r.aliases))]


def _sorted(
    records: list[ImageRecord], sort: str, scores: dict[str, float], facts: dict[str, filters.Facts]
) -> list[ImageRecord]:
    """The images in the order of ``sort``.

    Args:
        records: the images kept.
        sort: ``name``, ``added``, ``objects``, ``uniqueness_desc`` or ``uniqueness_asc``.
        scores: uniqueness per image id (images without one go last).
        facts: the label facts per image id (``objects`` sorts by their count).

    Returns:
        The images sorted.
    """
    if sort == "name":
        return sorted(records, key=lambda r: r.name.casefold())
    if sort == "added":
        return sorted(records, key=lambda r: r.added)
    if sort == "objects":
        return sorted(records, key=lambda r: -facts[r.id].objects)
    sign = -1 if sort == "uniqueness_desc" else 1
    return sorted(records, key=lambda r: (r.id not in scores, sign * scores.get(r.id, 0.0)))


@dataclass
class _Ranks:
    """The per-image values a page of images shows next to each item.

    Attributes:
        scores: uniqueness per image id.
        suggested: the zero-shot suggestion per image id.
        distance: distance to the image of ``similar_to``.
        text_score: cosine of the text search.
    """

    scores: dict[str, float]
    suggested: dict[str, dict[str, Any]]
    distance: dict[str, float] = field(default_factory=dict)
    text_score: dict[str, float] = field(default_factory=dict)


def _page_items(
    state: AppState,
    project_id: int,
    page: list[ImageRecord],
    annotations: AnnotationSet | None,
    ranks: _Ranks,
) -> list[dict[str, Any]]:
    """The items of a page of images, with what :func:`list_images` says each one has.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        page: the images of the page.
        annotations: the labels of the project (None when it has none).
        ranks: the per-image values to show.

    Returns:
        One item per image of the page.
    """
    counts = {k: len(v) for k, v in annotations.images.items()} if annotations else {}
    classified = annotations is not None and annotations.task == Task.CLASSIFICATION
    measured = annotations is not None and annotations.task == Task.REGRESSION
    duplicate_of = issues.load_duplicate_of(state.store.dir(project_id))
    names = {r.id: r.name for r in state.manifest(project_id).all_readonly()} if duplicate_of else {}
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
            confirmed = (lb for lb in annotations.images.get(record.id, []) if not is_preannotation(lb))
            item["classes"] = sorted(
                {lb.label for lb in confirmed}
            )  # a model's guess waits for review (#1463)
        if record.id in ranks.scores:
            item["uniqueness"] = ranks.scores[record.id]
        if measured and annotations:  # the values, and the predicted ones waiting for review (#712)
            item["values"], item["suggested"] = image_values(annotations.images.get(record.id, []))
        original = duplicate_of.get(record.id)
        if original and "near_duplicate" in record.issues:
            item["duplicate_of"], item["duplicate_of_name"] = original, names.get(original, "")
        if record.id in ranks.distance:
            item["distance"] = ranks.distance[record.id]
        if record.id in ranks.text_score:
            item["text_score"] = ranks.text_score[record.id]
        if record.id in ranks.suggested:
            item["zero_shot"] = ranks.suggested[record.id]
        if record.id in task_of:
            item["task"] = task_of[record.id]
        items.append(item)
    return items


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
