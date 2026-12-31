"""HTTP API of the images that changed after a dataset version was made (#4134).

A version warns that some images changed since it was made (its ``stale`` counts). This lists them, each with
how it changed, so the person can see them, and puts them back as the version froze them, with an undo (see
:mod:`activelabel.datasets.revert`).
"""

from __future__ import annotations

from collections import Counter
from collections.abc import Iterable
from typing import Any

from fastapi import APIRouter
from pydantic import Field

from activelabel.core.errors import CodedError
from activelabel.datasets.revert import LABEL_KINDS, revert_images, undo_revert
from activelabel.datasets.stale import FRESH
from activelabel.datasets.store import DatasetStore
from activelabel.labels.model import Label, is_preannotation, load_annotations_readonly, revision
from activelabel.web.core.api_common import STATE, Body
from activelabel.web.core.errors import bad_request
from activelabel.web.core.fiftyone_follow import follow_images
from activelabel.web.core.state import AppState

router = APIRouter()  # included by the datasets router, which carries the /api prefix
#: The order the kinds of change are listed in.
KINDS = tuple(FRESH)
MAX_IMAGES = 100_000


class RevertBody(Body):
    """Body of POST ``/projects/{id}/datasets/{n}/revert``.

    Attributes:
        ids: the images to put back as the version froze them.
        revisions: the revision of each image as listed (an image edited since is refused).
    """

    ids: list[str] = Field(min_length=1, max_length=MAX_IMAGES)
    revisions: dict[str, str] = {}


class RevertUndoBody(Body):
    """Body of POST ``/projects/{id}/datasets/revert/undo``."""

    token: str = Field(min_length=1, max_length=64)


def tally(names: Iterable[str]) -> list[dict[str, Any]]:
    """How many labels of each class, the most common first.

    Args:
        names: the class of each label.

    Returns:
        ``{label, count}`` per class, by count (descending) then name.
    """
    counts = Counter(names)
    return [{"label": name, "count": n} for name, n in sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))]


def compare(frozen: list[dict[str, Any]], now: list[Label]) -> dict[str, list[dict[str, Any]]]:
    """The classes of an image in the version next to the ones it has now (suggestions left out).

    Args:
        frozen: the labels the version kept for the image, as dicts.
        now: the labels of the image now.

    Returns:
        ``{version, now}``: each a :func:`tally`.
    """
    return {
        "version": tally(str(d.get("label", "")) for d in frozen),
        "now": tally(lb.label for lb in now if not is_preannotation(lb)),
    }


def change_rows(state: AppState, project_id: int, number: int) -> list[dict[str, Any]]:
    """The images that differ from a version, with their name, how they differ and their labels' revision.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        number: Number of the dataset version.

    Returns:
        ``{id, name, kind, revision}`` per image, ordered by kind (see :data:`KINDS`) then name;
        ``revision`` is the one of the labels now, the one a change sent back must name. An image whose
        labels changed also has ``version`` and ``now``: its classes in each (see :func:`compare`).

    Raises:
        DatasetNotFound: unknown number.
    """
    state.project(project_id)
    project_dir = state.store.dir(project_id)
    versions = DatasetStore(project_dir)
    found = versions.changes(number)
    frozen = (versions.read(number).get("labels") or {}) if LABEL_KINDS.intersection(found.values()) else {}
    records = {r.id: r for r in state.manifest(project_id).all_readonly() if r.id in found}
    annotations = load_annotations_readonly(project_dir)
    labels = annotations.images if annotations else {}
    rows = []
    for image_id, kind in found.items():
        now = labels.get(image_id, [])
        row: dict[str, Any] = {
            "id": image_id,
            "name": records[image_id].name if image_id in records else image_id,
            "kind": kind,
            "revision": revision(now),
        }
        if kind in LABEL_KINDS:
            row.update(compare(frozen.get(image_id) or [], now))
        rows.append(row)
    rows.sort(key=lambda row: (KINDS.index(row["kind"]), row["name"].lower(), row["id"]))
    return rows


@router.get("/projects/{project_id}/datasets/{number}/changes")
def dataset_changes(project_id: int, number: int, state: AppState = STATE) -> dict[str, Any]:
    """The images that changed after a version was made: the ones its ``stale`` counts count.

    Args:
        project_id: Id of the project.
        number: Number of the dataset version.
        state: The shared state of the application.

    Returns:
        ``{count, kinds, images}``: how many images, how many of each kind (the keys of the ``stale`` counts:
        ``changed_images``, ``added``, ``removed``, ``excluded``, ``restored``, ``outside``) and the images
        (see :func:`change_rows`).
    """
    rows = change_rows(state, project_id, number)
    kinds = dict.fromkeys(KINDS, 0)
    for row in rows:
        kinds[row["kind"]] += 1
    return {"count": len(rows), "kinds": kinds, "images": rows}


@router.post("/projects/{project_id}/datasets/{number}/revert")
def revert_to_version(
    project_id: int, number: int, body: RevertBody, state: AppState = STATE
) -> dict[str, Any]:
    """Put images back as a version froze them, all or none, keeping a safety copy and a token to undo it.

    Args:
        project_id: Id of the project.
        number: Number of the dataset version.
        body: The images and the revisions listed.
        state: The shared state of the application.

    Returns:
        ``{labels, restored, excluded, unchanged, backup, undo}`` (see
        :class:`~activelabel.datasets.revert.RevertResult`).

    Raises:
        ApiError: 404 for an unknown version, 409 ``busy_labels`` (a job rewrites the labels) or
            ``revert_conflicts`` (an image was edited since it was listed: nothing was written).
    """
    state.project(project_id)
    with state.labels_free(project_id):
        try:
            result = revert_images(state.store, project_id, number, body.ids, body.revisions)
        except CodedError as exc:
            raise bad_request(exc) from None
    if result.restored or result.excluded:
        follow_images(state, project_id)  # an open FiftyOne shows the images back or out at once
    return {
        "labels": result.labels,
        "restored": result.restored,
        "excluded": result.excluded,
        "unchanged": result.unchanged,
        "backup": result.backup,
        "undo": result.undo,
    }


@router.post("/projects/{project_id}/datasets/revert/undo")
def undo_revert_to_version(project_id: int, body: RevertUndoBody, state: AppState = STATE) -> dict[str, int]:
    """Take back the last revert to a version: each image gets what it had, unless it changed since.

    Args:
        project_id: Id of the project.
        body: The ``undo`` token the revert answered.
        state: The shared state of the application.

    Returns:
        ``{undone, kept}``.

    Raises:
        ApiError: 404 ``undo_not_found``, 409 ``busy_labels``.
    """
    state.project(project_id)
    with state.labels_free(project_id):
        try:
            found = undo_revert(state.store, project_id, body.token)
        except CodedError as exc:
            raise bad_request(exc) from None
    follow_images(state, project_id)
    return found
