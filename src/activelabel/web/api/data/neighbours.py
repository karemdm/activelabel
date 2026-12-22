"""HTTP API of the class suggestions from neighbours (see ``active_learning.neighbours``)."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter

from activelabel.active_learning import neighbours
from activelabel.core.errors import CodedError
from activelabel.web.core.api_common import STATE, Body
from activelabel.web.core.errors import bad_request
from activelabel.web.core.image_listing import filtered_ids
from activelabel.web.core.state import AppState

router = APIRouter()  # included by the labels router, which carries the /api prefix


class NeighboursBody(Body):
    """Body of POST ``/projects/{id}/suggest/neighbours``.

    Attributes:
        task: only the images of this task.
        job: with ``task``: only this job.
        round: only the images of this round of active learning.
    """

    task: int | None = None
    job: int | None = None
    round: int | None = None


@router.post("/projects/{project_id}/suggest/neighbours")
def post_neighbours(project_id: int, body: NeighboursBody, state: AppState = STATE) -> dict[str, Any]:
    """Give every unlabelled image of a scope a pre-annotation voted by its labelled neighbours.

    Args:
        project_id: Id of the project.
        body: The scope (task, job or round); the whole project when empty.
        state: The shared state of the application.

    Returns:
        ``{images, considered, no_embedding, classes, short, skipped, backup}`` (see
        :class:`activelabel.active_learning.neighbours.Suggested`).

    Raises:
        ApiError: 400 with the code of the refusal (another project type, no similarity map, too few
            labelled images per class).
    """
    state.project(project_id)
    wanted = {
        k: v for k, v in (("task", body.task), ("job", body.job), ("round", body.round)) if v is not None
    }
    ids = filtered_ids(state, project_id, wanted)
    with state.idle(project_id):
        try:
            done = neighbours.suggest(state.store, project_id, ids)
        except CodedError as exc:
            raise bad_request(exc) from None
        return {
            "images": done.images,
            "considered": done.considered,
            "no_embedding": done.no_embedding,
            "classes": done.classes,
            "short": done.short,
            "skipped": done.skipped,
            "backup": done.backup,
        }
