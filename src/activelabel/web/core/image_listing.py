"""The image list as the API answers it: the query parameters and the page of images they select.

Shared by the image list endpoint and by the endpoints that act on "every image a filter keeps".
"""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass, fields, replace
from functools import cache
from pathlib import Path
from typing import Any, get_type_hints

from fastapi import Query
from fastapi.params import Query as QueryInfo
from pydantic import BaseModel, ConfigDict, ValidationError, create_model

from activelabel.active_learning.rounds import RoundStore
from activelabel.core.errors import CodedError
from activelabel.curation.similarity import scope
from activelabel.curation.text_search import search as text_search
from activelabel.curation.uniqueness import scores as uniqueness
from activelabel.datasets.store import DatasetNotFound, DatasetStore
from activelabel.images import curation_record, filters
from activelabel.images import query as images_query
from activelabel.images import tags as image_tags
from activelabel.images.list_source import ListSource, open_source
from activelabel.images.manifest import ImageRecord
from activelabel.labels.flags import load_flags
from activelabel.labels.geometry_checks import limits_of
from activelabel.labels.model import AnnotationSet, is_preannotation, load_annotations_readonly
from activelabel.labels.tasks import Task
from activelabel.web.core import facet_cache
from activelabel.web.core.api_common import OFFSET_MAX
from activelabel.web.core.errors import ApiError, bad_request, coded_error
from activelabel.web.core.state import AppState
from activelabel.workspace import task_images

SIMILAR_COUNT = 24  # images shown by "Show similar" (#613)
TEXT_COUNT = 48  # images shown by a text search (#624)
MAX_PAGE = 500
OUTSIDE = "none"  # the part of the images outside a dataset version (#4600)
GEOMETRY_TASKS = (Task.DETECTION, Task.SEGMENTATION)  # the types the geometry checks read (#4079)


@dataclass
class ImageQuery:
    """The query parameters of the image list.

    Attributes:
        status: ``active``, ``excluded`` or ``all``.
        issue: Keep the images flagged with this issue (several separated by commas: with any of them;
            ``any`` for any problem, ``exact_duplicate`` for the near duplicates that are exact copies).
        flagged: Keep only the images flagged for review in the annotator (#4078).
        ids: Comma-separated image ids to keep, in this order (a ``sort`` or ``similar_to`` still wins);
            absent keeps every image, an empty list keeps none (#4530).
        task: Keep the images of this task.
        job: Keep the images of this job (1-based; needs ``task``).
        round: Keep the images of this round of active learning, in the order they were chosen.
        dataset: Keep the images of this dataset version.
        part: With ``dataset``: ``train``, ``val`` or ``test``; ``none`` keeps the images outside the version
            (#4600).
        fold: With ``dataset``: keep this fold (0-based).
        parts_of: With ``facets``: also count the images per part of this dataset version
            (``facets.split``: ``train``, ``val``, ``test`` or ``fold0``, ``fold1``..., and ``none`` for the
            images outside it) among the images the other filters keep, the part in use left aside (#4583);
            empty for a version that no longer exists.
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
        zero_shot_diverges: Keep the images whose zero-shot class is not one of their labels' classes
            (#1741), the most confident first; with ``zero_shot``, only those suggested that class.
        name: Keep the images whose file name contains this text (case does not matter).
        annotated: Comma-separated states, any of them: ``yes`` (annotated), ``progress`` (in progress,
            #3671), ``no`` or ``pre`` (a pre-annotation to review; #901, #1806).
        classes: Comma-separated class names: keep the images with a label of any of them.
        objects_min: Keep the images with at least this many labels.
        objects_max: Keep the images with at most this many labels.
        size: Comma-separated object sizes (``tiny``, ``small``, ``medium``, ``large``): keep the images with
            a box of any of them.
        tags: Comma-separated tags (``Apply tag…``): keep the images with any of them.
        facets: Also answer ``facets``: images per value of each of these five filters, among the images
            the other filters keep.
            ``facets.issue.any`` has the images with a curation problem among those the label filters keep
            (0 until the Curation checks ran).
            ``facets.flagged.any`` has the images flagged for review among those the label filters keep.
            ``facets.scope`` has the images per scope of the similarity map (``all``, ``cluster:N``, ``none``,
            ``group:ID``) among the images the other filters keep, the scope in use left aside; it is empty
            without a map or drawn groups.
        ids_only: Answer only ``{total, ids}``: the ids of every image the filters keep, in their order, with
            no page (``offset`` and ``limit`` are left aside). "Select all" of a filter asks this once (#855).
        offset: Items to skip.
        limit: Items to return.
    """

    status: str = Query("active", pattern="^(active|excluded|all)$")
    issue: str = ""
    flagged: bool = False
    ids: str | None = None
    task: int | None = None
    job: int | None = None
    round: int | None = None
    dataset: int | None = None
    part: str | None = None
    fold: int | None = None
    parts_of: int | None = None
    sort: str = Query("", pattern="^(|uniqueness_desc|uniqueness_asc|name|added|added_desc|objects)$")
    unique_below: float | None = Query(None, ge=0, le=1)
    group: int | None = Query(None, ge=-1)
    drawn: str = ""
    similar_to: str = ""
    similar_count: int = Query(SIMILAR_COUNT, ge=1, le=MAX_PAGE)
    text_query: str = ""
    text_count: int = Query(TEXT_COUNT, ge=1, le=MAX_PAGE)
    zero_shot: str = ""
    zero_shot_diverges: bool = False
    name: str = ""
    annotated: str = ""
    classes: str = ""
    objects_min: int | None = Query(None, ge=0)
    objects_max: int | None = Query(None, ge=0)
    size: str = ""
    tags: str = ""
    facets: bool = False
    ids_only: bool = False
    offset: int = Query(0, ge=0, le=OFFSET_MAX)
    limit: int = Query(60, ge=1, le=MAX_PAGE)


def list_page(state: AppState, project_id: int, query: ImageQuery) -> dict[str, Any]:
    """A page of images (or the ids of all of them) as the image list answers it.

    Args:
        project_id: Id of the project.
        query: The filters, ranking, sort and page.
        state: The shared state of the application.

    Returns:
        ``{total, ids}`` with ``ids_only``, else ``{total, items}`` (plus ``facets`` when asked).

    Raises:
        ApiError: The errors of the image list (see ``list_images``).
    """
    project_dir = state.store.dir(project_id)
    try:
        wanted = filters.parse(
            query.annotated, query.classes, query.objects_min, query.objects_max, query.size, query.tags
        )
        source = open_source(project_dir, state.manifest(project_id), _index_ok(query))
        scores = uniqueness.saved_scores(project_dir)
        suggested = text_search.suggestions(project_dir)
        # the first page of the gallery (#3646), with its facet counts when they were saved (#3940), or of
        # some classes alone (#4044)
        counted = _saved_plain_counts(project_dir, source, query)
        if source.snapshot is not None and _windowed(query) and (not query.facets or counted is not None):
            ranks = images_query.Ranks(scores, suggested, tags=image_tags.load_tags(project_dir))
            return _answer(
                state,
                project_id,
                source.snapshot.window(query.status, query.offset, query.limit, wanted.classes),
                ranks,
                source,
                counted,
            )
        whole = _restricted(state, project_id, query, source)  # every part of a version (#4583)
        if query.unique_below is not None:
            whole = [r for r in whole if r.id in scores and scores[r.id] < query.unique_below]
        records = _in_version(project_dir, whole, query)
        if query.zero_shot or query.zero_shot_diverges:  # the most confident first (a sort below still wins)
            keep = _zero_shot_kept(project_dir, suggested, query)
            records = sorted(
                (r for r in records if r.id in keep), key=lambda r: -float(suggested[r.id]["confidence"])
            )
            whole = [r for r in whole if r.id in keep]
        return _ranked(
            state,
            project_id,
            query,
            wanted,
            (
                _in_scope(project_dir, records, query),
                records,
                whole if query.facets and query.parts_of is not None else None,
            ),
            images_query.Ranks(scores, suggested, tags=image_tags.load_tags(project_dir)),
            source,
        )
    except CodedError as error:
        raise coded_error(error) from None


def _zero_shot_kept(project_dir: Path, suggested: dict[str, dict[str, Any]], query: ImageQuery) -> set[str]:
    """The images a zero-shot filter keeps: of one class, whose suggestion differs from their labels, or both.

    Args:
        project_dir: Folder of the project.
        suggested: The suggestion per image (:func:`activelabel.curation.text_search.search.suggestions`).
        query: The query (``zero_shot`` and ``zero_shot_diverges``).

    Returns:
        The ids kept.
    """
    keep = {i for i, s in suggested.items() if not query.zero_shot or s["label"] == query.zero_shot}
    if query.zero_shot_diverges:
        keep &= text_search.diverging(suggested, reviewed_classes(project_dir))
    return keep


def reviewed_classes(project_dir: Path) -> dict[str, set[str]]:
    """The classes of the labels a person gave (or reviewed) each image, pre-annotations left out.

    Args:
        project_dir: Folder of the project.

    Returns:
        ``{image id: {class, ...}}`` for the images with such a label; empty without annotations.
    """
    annotations = load_annotations_readonly(project_dir)
    if annotations is None:
        return {}
    found = {
        i: {lb.label for lb in labels if not is_preannotation(lb)} for i, labels in annotations.images.items()
    }
    return {i: names for i, names in found.items() if names}


def _plain(query: ImageQuery) -> bool:
    """Whether a query asks only for a page of one status, in the order of the project (no filter, no count).

    Args:
        query: The query.

    Returns:
        True when every field but the status and the page keeps its default.
    """
    return all(getattr(query, name) == default for name, default in _PLAIN_DEFAULTS.items())


def _windowed(query: ImageQuery) -> bool:
    """Whether the index can answer a query with a window of its rows (#3940, #4044).

    Args:
        query: The query.

    Returns:
        True when the query is plain (see :func:`_plain`) but for its facet counts (those of the parts of a
        version too) and its classes.
    """
    return _plain(replace(query, facets=False, classes="", parts_of=None))


def _saved_plain_counts(project_dir: Path, source: ListSource, query: ImageQuery) -> dict[str, Any] | None:
    """The saved facet counts of a plain page that asks for them, read from the index (#3940).

    Such a page, also with some classes picked (#4044), is then a window of the index, as without counts:
    every image of the project is not read.

    Args:
        project_dir: Folder of the project.
        source: Where the images are read.
        query: The query.

    Returns:
        The counts, or None when the query is not plain but for its classes, does not ask for counts, the
        list reads the files, or no counts were kept for the files as they are now.
    """
    if source.snapshot is None or not query.facets or not _windowed(query):
        return None
    return facet_cache.lookup(project_dir, _facet_key(query))[1]


def _defaults() -> dict[str, Any]:
    """The default of every field of :class:`ImageQuery` that :func:`_plain` looks at.

    Returns:
        Field name to its default.
    """
    out = {}
    for item in fields(ImageQuery):
        if item.name not in {"status", "offset", "limit", "similar_count", "text_count"}:
            out[item.name] = item.default.default if isinstance(item.default, QueryInfo) else item.default
    return out


#: The fields a plain page leaves at their default (see :func:`_plain`).
_PLAIN_DEFAULTS = _defaults()


def _index_ok(query: ImageQuery) -> bool:
    """Whether a query can read the index of the list (#3646): not when it needs every full record or label.

    Args:
        query: The query.

    Returns:
        False for the exact copies (their sizes and hashes) and the zero-shot classes that differ from the
        labels (every label).
    """
    return query.issue != curation_record.EXACT_DUPLICATE and not query.zero_shot_diverges


def _restricted(state: AppState, project_id: int, query: ImageQuery, source: ListSource) -> list[ImageRecord]:
    """The images of the project that the scope filters of a query keep (task, round, status, name).

    The part of a dataset version is kept apart (:func:`_in_version`): its facet counts every part.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        query: The query.
        source: Where the images are read (the files or the index).

    Returns:
        The images kept, in the order the filters give.

    Raises:
        ApiError: 404 ``al_round_not_found``, or 400 ``dataset_required`` for a part or fold alone.
        CodedError: The errors of :func:`activelabel.images.query.in_task`.
    """
    project_dir = state.store.dir(project_id)
    # only read here, built once while the file does not change (#1009), or from the index (#3646)
    records = source.records()
    records = task_images.in_task(project_dir, records, query.task, query.job)
    if query.round is not None:
        found = next((r for r in RoundStore(project_dir).list() if r["number"] == query.round), None)
        if found is None:
            raise ApiError(404, "al_round_not_found", "This round does not exist.", number=query.round)
        records = images_query.among(records, found["images"])
    if (query.part is not None or query.fold is not None) and query.dataset is None:
        raise ApiError(400, "dataset_required", "Give the dataset version of the part or fold.")
    exact = query.issue == curation_record.EXACT_DUPLICATE  # near duplicates that are exact copies (#1735)
    issue = curation_record.NEAR_DUPLICATE if exact else query.issue
    reviewed = curation_record.load_reviewed(project_dir)
    records = images_query.flagged(records, query.status, issue, query.ids, reviewed)
    if query.flagged:  # flagged for review in the annotator (#4078)
        marks = load_flags(project_dir)
        records = [r for r in records if r.id in marks]
    if exact:
        copies = curation_record.exact_copies(
            curation_record.load_duplicate_of(project_dir), state.manifest(project_id).active_readonly()
        )
        records = [r for r in records if r.id in copies]
    return images_query.named(records, query.name)


def _in_version(project_dir: Path, records: list[ImageRecord], query: ImageQuery) -> list[ImageRecord]:
    """The images of the part of a dataset version a query names (every image without one).

    Args:
        project_dir: Folder of the project.
        records: The images the other filters keep.
        query: The query (``dataset``, ``part`` and ``fold``; part ``none``: the images outside the version).

    Returns:
        The images kept, in the order of the version unless a task or a list of ids gives one.

    Raises:
        ApiError: 400 for a bad part or fold.
        CodedError: 404 ``dataset_not_found``.
    """
    if query.dataset is None:
        return records
    store = DatasetStore(project_dir)
    try:
        if query.part == OUTSIDE:  # not in the version: imported after it, or left out (#4600)
            inside = set(store.image_ids(query.dataset))
            return [r for r in records if r.id not in inside]
        members = store.image_ids(query.dataset, query.part, query.fold)
    except ValueError as error:
        raise bad_request(error) from None
    return images_query.among(records, members, reorder=query.task is None and query.ids is None)


def split_sizes(project_dir: Path, number: int, ids: Iterable[str]) -> dict[str, int]:
    """Images per part of a dataset version among some images (the ``split`` facet, #4583).

    Args:
        project_dir: Folder of the project.
        number: The version.
        ids: The images to count.

    Returns:
        ``{train, val, test}`` or ``{fold0, fold1, ..., test}``, plus ``none`` for the images outside the
        version; empty when the version does not exist.
    """
    try:
        data = DatasetStore(project_dir).read(number)
    except DatasetNotFound:
        return {}
    parts, folds = data["parts"], data.get("folds")
    if folds is None:
        groups = {p: set(parts.get(p, [])) for p in ("train", "val")}
    else:
        groups = {f"fold{i}": set(f) for i, f in enumerate(folds)}
    groups["test"] = set(parts.get("test", []))
    out = dict.fromkeys([*groups, OUTSIDE], 0)
    for image_id in ids:
        out[next((k for k, members in groups.items() if image_id in members), OUTSIDE)] += 1
    return out


def _in_scope(project_dir: Path, records: list[ImageRecord], query: ImageQuery) -> list[ImageRecord]:
    """The images of the scope of the similarity map a query names (every image without one).

    Args:
        project_dir: Folder of the project.
        records: The images the other filters keep.
        query: The query (``group`` and ``drawn``).

    Returns:
        The images of the scope, in the order given.
    """
    if query.group is None and not query.drawn:
        return records
    keep = set(scope.scope_ids(project_dir, [r.id for r in records], query.group, query.drawn))
    return [r for r in records if r.id in keep]


def _ranked(
    state: AppState,
    project_id: int,
    query: ImageQuery,
    wanted: filters.ImageFilter,
    scoped: tuple[list[ImageRecord], list[ImageRecord], list[ImageRecord] | None],
    ranks: images_query.Ranks,
    source: ListSource,
) -> dict[str, Any]:
    """Apply the label filters and the order, then answer the ids or the requested page.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        query: The query.
        wanted: The label filters.
        scoped: The images the scope filters keep, the same before the scope of the similarity map (its
            facet counts the images of every scope), and, when the parts of a version are counted, the same
            before the part of the version and the scope (None otherwise).
        ranks: The scores and suggestions to show.
        source: Where the images and labels are read (the files or the index).

    Returns:
        The answer of :func:`list_images`.
    """
    records, unscoped, unsplit = scoped
    project_dir = state.store.dir(project_id)
    facts: dict[str, filters.Facts] = {}
    counted = None
    if query.facets:  # the counts of the same filters, kept while no file of the project changed (#3243)
        stamps, counted = facet_cache.lookup(project_dir, _facet_key(query))
    to_count = query.facets and counted is None
    if wanted.active or to_count or query.sort == "objects":  # one pass over the labels of the images kept
        # worked out once per version (#1009); with facets, also for the images of the other scopes
        # in progress: neither annotated nor not annotated (#3671)
        read = (unsplit or unscoped) if to_count else records  # every part of a version too (#4583)
        facts = filters.with_tags(source.facts(r.id for r in read), ranks.tags)
    if to_count:
        counted = _counted(state, project_id, query, wanted, facts, scoped)
        facet_cache.keep(project_dir, _facet_key(query), stamps, counted)
    if wanted.active:
        records = [r for r in records if filters.keeps(wanted, facts[r.id])]
    if query.similar_to:  # the order of the similarity map wins over the query.sort
        ranks.distance = images_query.similar(project_dir, query.similar_to, query.similar_count)
        by_id = {r.id: r for r in records}
        records = [by_id[i] for i in ranks.distance if i in by_id]
    elif query.text_query:  # the order of the search wins over the query.sort
        kept = {r.id for r in records}
        ranks.text_score = text_search.matches(project_dir, query.text_query, kept, query.text_count)
        by_id = {r.id: r for r in records}
        records = [by_id[i] for i in ranks.text_score]
    elif query.sort:
        records = images_query.sort_records(records, query.sort, ranks.scores, facts)
    if query.ids_only:  # every id of the filter in one answer, a few bytes each (#855)
        return {"total": len(records), "ids": [r.id for r in records]}
    return _answer(
        state,
        project_id,
        (len(records), records[query.offset : query.offset + query.limit]),
        ranks,
        source,
        counted,
    )


def _answer(
    state: AppState,
    project_id: int,
    window: tuple[int, list[ImageRecord]],
    ranks: images_query.Ranks,
    source: ListSource,
    counted: dict[str, Any] | None,
) -> dict[str, Any]:
    """The answer of a page: the items of its images, the total and the facet counts.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        window: How many images the filters keep, and the images of the page (light ones from the index).
        ranks: The scores and suggestions to show.
        source: Where the images and labels are read (the files or the index).
        counted: The facet counts, or None when not asked.

    Returns:
        ``{total, items}``, plus ``facets`` with the counts.
    """
    project_dir = state.store.dir(project_id)
    project = state.project(project_id)
    total, page = window
    page, annotations = source.page(page)
    if annotations is None and project.task is Task.REGRESSION:
        annotations = AnnotationSet(
            Task.REGRESSION, [], {}, {}
        )  # no value yet: the cards still get a revision (#2643)
    items = images_query.page_items(
        project_dir,
        source.names,
        page,
        annotations,
        ranks,
        task_images.task_of(project_dir, {r.id for r in page}),
        limits_of(project.geometry_limits) if project.task in GEOMETRY_TASKS else None,
    )
    answer: dict[str, Any] = {"total": total, "items": items}
    if counted is not None:
        answer["facets"] = counted
    return answer


def _facet_key(query: ImageQuery) -> tuple[Any, ...]:
    """What tells apart the facet counts of two queries: every field but the page and the order.

    Args:
        query: The query.

    Returns:
        The values of the fields that choose the images counted.
    """
    return tuple(getattr(query, f.name) for f in fields(ImageQuery) if f.name not in _NOT_COUNTED)


#: Fields of :class:`ImageQuery` that do not change the facet counts.
_NOT_COUNTED = frozenset({"offset", "limit", "sort", "ids_only"})


def _counted(
    state: AppState,
    project_id: int,
    query: ImageQuery,
    wanted: filters.ImageFilter,
    facts: dict[str, filters.Facts],
    scoped: tuple[list[ImageRecord], list[ImageRecord], list[ImageRecord] | None],
) -> dict[str, Any]:
    """The facet counts of the images a query keeps (the ``facets`` of :func:`list_page`).

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        query: The query (the scope of the similarity map and the version whose parts are counted).
        wanted: The label filters.
        facts: The facts of every image of ``scoped`` (every list).
        scoped: The images the scope filters keep, the same before the scope of the similarity map, and the
            same before the part of a version and the scope (None when the parts are not counted).

    Returns:
        The counts of :func:`activelabel.images.filters.facets`, with ``issue``, ``flagged`` and ``scope``,
        and ``split`` (:func:`split_sizes`) when the parts of a version are counted.
    """
    records, unscoped, unsplit = scoped
    project_dir = state.store.dir(project_id)
    counted: dict[str, Any] = filters.facets(
        wanted, facts, (r.id for r in records), state.project(project_id).classes
    )
    reviewed = curation_record.load_reviewed(project_dir)
    flagged = (r for r in records if curation_record.has_open_problem(r, reviewed))
    counted["issue"] = {"any": sum(1 for r in flagged if filters.keeps(wanted, facts[r.id]))}  # #2516
    marks = load_flags(project_dir)  # flagged for review in the annotator (#4078)
    counted["flagged"] = {
        "any": sum(1 for r in records if r.id in marks and filters.keeps(wanted, facts[r.id]))
    }
    counted["scope"] = scope.scope_sizes(
        project_dir, (r.id for r in unscoped if filters.keeps(wanted, facts[r.id]))
    )
    if unsplit is not None and query.parts_of is not None:  # the other filters, the map scope too (#4583)
        kept = (r.id for r in _in_scope(project_dir, unsplit, query) if filters.keeps(wanted, facts[r.id]))
        counted["split"] = split_sizes(project_dir, query.parts_of, kept)
    return counted


@cache
def _filter_model() -> type[BaseModel]:
    """The model that checks the values of a filter as the query parameters of the list are checked.

    Returns:
        A model with every field of :class:`ImageQuery` (same types, patterns and bounds).
    """
    hints = get_type_hints(ImageQuery)
    return create_model(
        "ImageFilter",
        __config__=ConfigDict(extra="forbid"),
        **{f.name: (hints[f.name], f.default) for f in fields(ImageQuery)},  # type: ignore[call-overload]
    )


def _as_text(wanted: dict[str, Any]) -> dict[str, Any]:
    """The filter with the numbers and lists of the text fields written as text (what a query string carries).

    Args:
        wanted: query parameters of the image list.

    Returns:
        A copy with those values as text.
    """
    hints = get_type_hints(ImageQuery)
    out = dict(wanted)
    for name, value in wanted.items():
        if (
            hints.get(name) in (str, str | None)
            and isinstance(value, (int, float, list, tuple))
            and not isinstance(value, bool)
        ):
            out[name] = ",".join(map(str, value)) if isinstance(value, (list, tuple)) else str(value)
    return out


def filtered_ids(state: AppState, project_id: int, wanted: dict[str, Any]) -> list[str]:
    """The ids of the images an image-list filter keeps (all pages, active images unless ``status`` says).

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        wanted: query parameters of the image list.

    Returns:
        The ids, in the order of the list.

    Raises:
        ApiError: 400 ``filter_invalid`` for an unknown parameter or a value the list would refuse (plus the
            errors of the list).
    """
    known = {
        f.name: f.default.default if isinstance(f.default, QueryInfo) else f.default
        for f in fields(ImageQuery)
    }
    unknown = sorted(set(wanted) - set(known))
    if unknown:
        raise ApiError(400, "filter_invalid", f"Unknown filter: {', '.join(unknown)}.", filters=unknown)
    wanted = _as_text(wanted)
    try:
        _filter_model().model_validate(wanted)
    except ValidationError as err:
        bad = sorted({str(e["loc"][0]) for e in err.errors() if e["loc"]})
        raise ApiError(400, "filter_invalid", f"Invalid filter: {', '.join(bad)}.", filters=bad) from err
    query = ImageQuery(**{**known, **wanted, "ids_only": True, "facets": False})
    return list_page(state, project_id, query)["ids"]
