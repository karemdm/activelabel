"""The image list endpoint: a page of images, filtered, ranked and sorted (see docs/DESIGN.md).

The query and the page are :mod:`activelabel.web.core.image_listing`; the images are
:mod:`activelabel.images.query` and the filters of the labels :mod:`activelabel.images.filters`.
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends
from pydantic import Field

from activelabel.web.core.api_common import ID_LIST_MAX, QUERY_ONLY_KNOWN, STATE, Body
from activelabel.web.core.image_listing import ImageQuery, list_page
from activelabel.web.core.state import AppState

router = APIRouter(prefix="/api")
QUERY = Depends(ImageQuery)


@router.get("/projects/{project_id}/images", dependencies=[QUERY_ONLY_KNOWN])
def list_images(project_id: int, query: ImageQuery = QUERY, state: AppState = STATE) -> dict[str, Any]:
    """A page of images, filtered by status, issue, task, job or a comma-separated list of ids.

    ``issue`` is one flag (blurry, dark, ...), several separated by commas (any of them) or ``any`` for every
    image with at least one flag. In every project but regression each item also has ``classes``: the class
    names of its ground truth, boxes, masks or keypoints (a pre-annotation waiting for review is not one);
    in a regression project it has ``values``: its number per target (``{target: value}``).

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
    return list_page(state, project_id, query)


class IdList(Body):
    """Body of POST /projects/{id}/images/list: the images to keep, in their order."""

    ids: list[str] = Field(max_length=ID_LIST_MAX)


@router.post("/projects/{project_id}/images/list", dependencies=[QUERY_ONLY_KNOWN])
def list_images_among(
    project_id: int, body: IdList, query: ImageQuery = QUERY, state: AppState = STATE
) -> dict[str, Any]:
    """The image list of GET /projects/{id}/images among a list of ids too long for an address (#4533).

    The other filters, the order and the page stay in the query string; the ids go in the body (an empty
    list keeps no image).

    Args:
        project_id: Id of the project.
        body: The ids to keep, in this order.
        query: The other filters, ranking, sort and page (:class:`ImageQuery`; its ``ids`` is left aside).
        state: The shared state of the application.

    Returns:
        What :func:`list_images` answers.
    """
    query.ids = ",".join(body.ids)
    return list_page(state, project_id, query)
