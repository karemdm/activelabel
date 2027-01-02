"""The query of the image list: restrict, filter, sort and describe the images of a project (docs/DESIGN.md).

The routers resolve what lives in other packages (a dataset version, a round, the curation files) and hand
it here; the filters of the labels are in :mod:`activelabel.images.filters`. Errors are
:class:`~activelabel.core.errors.CodedError`, the web layer gives each code its HTTP status.
"""

from __future__ import annotations

from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from activelabel.core.errors import ConflictError, NotFoundError
from activelabel.images import curation_record, filters
from activelabel.images import similarity_index as similarity
from activelabel.images.manifest import ImageRecord
from activelabel.labels.flags import item_flag, load_flags
from activelabel.labels.geometry_checks import Limits, geometry_count
from activelabel.labels.geometry_ignores import load_ignored
from activelabel.labels.in_progress import is_in_progress, load_in_progress
from activelabel.labels.marks import item_marks, load_checks
from activelabel.labels.model import AnnotationSet, image_values, is_preannotation, revision
from activelabel.labels.tasks import Task

#: The filter of the images kept as they are in Curation (#2939).
KEPT = "kept"


def among(records: list[ImageRecord], members: Iterable[str], reorder: bool = True) -> list[ImageRecord]:
    """The images that are among some ids (a round, a dataset version).

    Args:
        records: the images kept so far.
        members: the ids to keep, in the order to show them.
        reorder: put the images in the order of ``members`` (False keeps the order of ``records``).

    Returns:
        The images kept.
    """
    if reorder:
        by_id = {r.id: r for r in records}
        return [by_id[i] for i in members if i in by_id]
    keep = set(members)
    return [r for r in records if r.id in keep]


def flagged(
    records: list[ImageRecord],
    status: str,
    issue: str,
    ids: str | None,
    reviewed: Mapping[str, list[str]] | None = None,
) -> list[ImageRecord]:
    """The images of a status, with an issue flag, or among the given ids (in their order).

    Args:
        records: the images kept so far.
        status: ``active``, ``excluded`` or ``all``.
        issue: a flag, several separated by commas (any of them), ``any`` (any problem, see
            :func:`~activelabel.images.curation_record.has_problem`), ``kept`` (the images kept as they
            are, :data:`KEPT`) or empty.
        ids: comma-separated image ids, or None for no such filter; an empty text keeps no image (#4530).
        reviewed: the flagged images a person kept (``load_reviewed`` of ``curation_record``):
            their kept problems no longer match ``any`` or a flag (#2939).

    Returns:
        The images kept.
    """
    left = reviewed or {}
    if status != "all":
        records = [r for r in records if r.status == status]
    if issue == KEPT:  # the images a person kept as they are, with the problems they were kept with (#2939)
        records = [r for r in records if len(curation_record.open_issues(r, left)) < len(r.issues)]
    elif issue == "any":  # a problem: the informative checks alone do not count (#1735)
        records = [r for r in records if curation_record.has_open_problem(r, left)]
    elif issue:  # one flag, or several separated by commas: any of them (the dark-or-bright tile, #865)
        wanted_issues = set(issue.split(","))
        records = [r for r in records if wanted_issues.intersection(curation_record.open_issues(r, left))]
    if ids is not None:  # in the order given (the worst images of an evaluation, the next images to annotate)
        given = {image_id: k for k, image_id in enumerate(ids.split(",")) if image_id}
        records = sorted((r for r in records if r.id in given), key=lambda r: given[r.id])
    return records


def named(records: list[ImageRecord], name: str) -> list[ImageRecord]:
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


def sort_records(
    records: list[ImageRecord], sort: str, scores: dict[str, float], facts: dict[str, filters.Facts]
) -> list[ImageRecord]:
    """The images in the order of ``sort``.

    Args:
        records: the images kept.
        sort: ``name``, ``added``, ``added_desc``, ``objects``, ``uniqueness_desc`` or ``uniqueness_asc``.
        scores: uniqueness per image id (images without one go last).
        facts: the label facts per image id (``objects`` sorts by their count).

    Returns:
        The images sorted.
    """
    if sort == "name":
        return sorted(records, key=lambda r: r.name.casefold())
    if sort == "added":
        return sorted(records, key=lambda r: r.added)
    if sort == "added_desc":
        return sorted(records, key=lambda r: r.added)[::-1]  # the exact reverse: a batch added together too
    if sort == "objects":
        return sorted(records, key=lambda r: -facts[r.id].objects)
    sign = -1 if sort == "uniqueness_desc" else 1
    return sorted(records, key=lambda r: (r.id not in scores, sign * scores.get(r.id, 0.0)))


@dataclass
class Ranks:
    """The per-image values a page of images shows next to each item.

    Attributes:
        scores: uniqueness per image id.
        suggested: the zero-shot suggestion per image id.
        distance: distance to the image of ``similar_to``.
        text_score: cosine of the text search.
        tags: the tags of each image that has some (``Apply tag…``).
    """

    scores: dict[str, float]
    suggested: dict[str, dict[str, Any]]
    distance: dict[str, float] = field(default_factory=dict)
    text_score: dict[str, float] = field(default_factory=dict)
    tags: dict[str, list[str]] = field(default_factory=dict)


def page_items(
    project_dir: Path,
    names_of: Callable[[Iterable[str]], Mapping[str, str]],
    page: list[ImageRecord],
    annotations: AnnotationSet | None,
    ranks: Ranks,
    task_of: dict[str, dict[str, Any]],
    limits: Limits | None = None,
) -> list[dict[str, Any]]:
    """The items of a page of images, with what the image list says each one has.

    Args:
        project_dir: Folder of the project.
        names_of: The file names of some images of the project (a duplicate is named after its original):
            :meth:`~activelabel.images.manifest.Manifest.names`, or the index of the list.
        page: the images of the page.
        annotations: the labels of the project (None when it has none).
        ranks: the per-image values to show.
        task_of: the task of each image of the page (``{id, name}``), for the image window (#339).
        limits: the thresholds of the geometry checks of a detection or segmentation project (None: no check).

    Returns:
        One item per image of the page (``in_progress``: shapes drawn in the annotator, not yet marked
        complete, #3563; ``checked_at`` while its labels are checked and unchanged, #4077; ``flag`` with its
        note and time when flagged for review, #4078; ``geometry``, the findings of the geometry checks of its
        labels, with ``limits``, #4079, and ``geometry_ignored``, those ignored on the strip, which do not
        count); an image kept
        as it is in Curation lists only the issues that still count in ``issues`` and the kept ones in
        ``kept``.
    """
    every = annotations.images if annotations else {}
    named = annotations is not None and annotations.task != Task.REGRESSION  # classes of the labels, any type
    measured = annotations is not None and annotations.task == Task.REGRESSION
    duplicate_of = curation_record.load_duplicate_of(project_dir)
    originals = {duplicate_of[r.id] for r in page if r.id in duplicate_of}
    names = names_of(originals) if originals else {}
    reviewed = curation_record.load_reviewed(project_dir)
    drawing = load_in_progress(project_dir)
    checks = load_checks(project_dir)
    flagged = load_flags(project_dir)
    ignores = load_ignored(project_dir) if limits is not None else {}
    items = []
    for record in page:
        mine = every.get(record.id, [])
        pending = sum(1 for lb in mine if is_preannotation(lb))
        item = image_item(record, len(mine) - pending, pending, record.id in every and not mine)
        item["in_progress"] = is_in_progress(drawing, record.id, mine)  # shapes not marked complete (#3563)
        item.update(item_marks(checks, record.id, every.get(record.id)))  # checked in Check labels (#4077)
        item.update(item_flag(flagged, record.id))  # flagged for review (#4078)
        if limits is not None:  # the geometry checks of the annotator, for the chip of the queue (#4079)
            ignored = ignores.get(record.id, [])
            item["geometry"] = (
                geometry_count(mine, (record.width or 0, record.height or 0), limits, ignored) if mine else 0
            )
            item["geometry_ignored"] = ignored
        if record.id in reviewed:  # a problem a person kept is no longer a tag of the card (#2939)
            item["issues"] = curation_record.open_issues(record, reviewed)
            item["kept"] = [i for i in record.issues if i not in item["issues"]]
        if named and annotations:
            confirmed = (lb for lb in annotations.images.get(record.id, []) if not is_preannotation(lb))
            item["classes"] = sorted(
                {lb.label for lb in confirmed}
            )  # a model's guess waits for review (#1463)
        if record.id in ranks.scores:
            item["uniqueness"] = ranks.scores[record.id]
        if record.id in ranks.tags:
            item["tags"] = ranks.tags[record.id]
        if measured and annotations:  # the values, and the predicted ones waiting for review (#712)
            mine_all = annotations.images.get(record.id, [])
            item["values"], item["suggested"] = image_values(mine_all)
            item["revision"] = revision(mine_all)  # to send back with an edit of the values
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


def similar(project_dir: Path, image_id: str, count: int) -> dict[str, float]:
    """An image and the images most similar to it on the similarity map, nearest first.

    Args:
        project_dir: Folder of the project.
        image_id: The image to compare with.
        count: How many similar images.

    Returns:
        ``{image id: cosine distance}``, the image itself first (distance 0).

    Raises:
        CodedError: ``similarity_map_needed`` without embeddings, ``image_not_on_map``.
    """
    saved = similarity.SimilarityStore(project_dir).load_map_vectors()
    if saved is None:
        raise ConflictError("similarity_map_needed", "Compute the similarity map first.")
    ids, vectors, _ = saved
    try:
        near = similarity.similar_to(ids, vectors, image_id, count)
    except KeyError:
        raise NotFoundError("image_not_on_map", "This image is not on the similarity map.") from None
    return {image_id: 0.0, **dict(near)}


def image_item(
    record: ImageRecord, labels: int, suggestions: int = 0, reviewed: bool = False
) -> dict[str, Any]:
    """An image record as the image list shows it.

    Args:
        record: The image record.
        labels: How many labels a person made or accepted the image has.
        suggestions: How many pre-annotations of the image wait for review (#1806).
        reviewed: Whether the image is in the annotations with no objects (confirmed empty, #2720).

    Returns:
        The image as the interface lists it (no file path), plus ``labels``, ``suggestions``, ``reviewed``.
    """
    item = record.as_dict()
    item.pop("file", None)
    item["labels"] = labels
    item["suggestions"] = suggestions
    item["reviewed"] = reviewed
    return item
