"""HTTP API of the images that changed after a dataset version was made (#4134).

A version warns that some images changed since it was made (its ``stale`` counts). This lists them, each with
how it changed, so the person can see them.
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter

from activelabel.datasets.stale import FRESH
from activelabel.datasets.store import DatasetStore
from activelabel.labels.model import load_annotations_readonly, revision
from activelabel.web.core.api_common import STATE
from activelabel.web.core.state import AppState

router = APIRouter()  # included by the datasets router, which carries the /api prefix
#: The order the kinds of change are listed in.
KINDS = tuple(FRESH)


def change_rows(state: AppState, project_id: int, number: int) -> list[dict[str, Any]]:
    """The images that differ from a version, with their name, how they differ and their labels' revision.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        number: Number of the dataset version.

    Returns:
        ``{id, name, kind, revision}`` per image, ordered by kind (see :data:`KINDS`) then name;
        ``revision`` is the one of the labels now, the one a change sent back must name.

    Raises:
        DatasetNotFound: unknown number.
    """
    state.project(project_id)
    project_dir = state.store.dir(project_id)
    found = DatasetStore(project_dir).changes(number)
    records = {r.id: r for r in state.manifest(project_id).all_readonly() if r.id in found}
    annotations = load_annotations_readonly(project_dir)
    labels = annotations.images if annotations else {}
    rows = [
        {
            "id": image_id,
            "name": records[image_id].name if image_id in records else image_id,
            "kind": kind,
            "revision": revision(labels.get(image_id, [])),
        }
        for image_id, kind in found.items()
    ]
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
