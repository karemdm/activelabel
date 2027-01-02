"""Dependencies and helpers shared by the image, activity, annotation, curation and FiftyOne routers."""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from typing import Annotated

from fastapi import Depends, File, Query, Request, UploadFile
from fastapi.dependencies.models import Dependant
from fastapi.exceptions import RequestValidationError
from pydantic import BaseModel, ConfigDict

from activelabel.core.errors import CodedError
from activelabel.web.core.errors import ApiError, coded_error
from activelabel.web.core.state import AppState, get_state
from activelabel.workspace import task_images

STATE = Depends(get_state)
UPLOADS = Annotated[list[UploadFile], File()]
OFFSET_MAX = 2**31 - 1  # the largest offset of a page: more is a 422, as every list is far shorter
#: The most image ids one request carries, the same in every body and in the interface (``ID_LIST_MAX`` of
#: ``cv/images/id_lists.js``), which sends a longer list in parts (#4533).
ID_LIST_MAX = 200_000
OffsetQuery = Annotated[int, Query(ge=0, le=OFFSET_MAX)]  # the ``offset`` query of a paged route


class Body(BaseModel):
    """The base of every request body of the API: a field the route does not know is a 422, never ignored.

    Without it a misspelled field (``{"trian": 50}``) is dropped and the route answers 200 with the default.
    ``NaN`` and ``Infinity`` (which Python's JSON reader accepts) are a 422 too: saved, they made files that
    are not JSON and pages that failed on them (a label score of ``NaN`` broke the review list).
    """

    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)


@contextmanager
def project_files_free() -> Iterator[None]:
    """Answer 409 ``project_file_in_use`` when another program keeps a project file open as its folder moves.

    On Windows a folder cannot be renamed while any file inside is open (an antivirus, a viewer, the FiftyOne
    App). The folder is left where it was, whole, so the same request works once the file is released.

    Raises:
        ApiError: 409 ``project_file_in_use``.
    """
    try:
        yield
    except PermissionError:
        raise ApiError(
            409,
            "project_file_in_use",
            "A file of this project is in use by another program: close it and try again.",
        ) from None


def _query_names(dependant: Dependant) -> set[str]:
    """The names of the query parameters of a route and of its dependencies (``Depends(ImageQuery)``).

    Args:
        dependant: What FastAPI built for the route.

    Returns:
        The names the caller may send.
    """
    names = {param.alias for param in dependant.query_params}
    for sub in dependant.dependencies:
        names |= _query_names(sub)
    return names


def refuse_unknown_query(request: Request) -> None:
    """Dependency of the list routes: a query parameter the route does not declare is a 422, never ignored.

    A misspelled filter (``?class=a`` for ``classes``) would otherwise answer 200 with the whole list, which
    the caller takes for "the result of the filter". Only the lists carry it: a route that is also opened by
    addresses with extra parameters (cache busters, ``lang``) keeps ignoring them.

    Args:
        request: The request; its route says which parameters exist.

    Raises:
        RequestValidationError: 422 ``validation_error``, one ``extra_forbidden`` problem per unknown name.
    """
    route = request.scope.get("route")
    if route is None:
        return
    known = _query_names(route.dependant)
    unknown = sorted(set(request.query_params) - known)
    if unknown:
        raise RequestValidationError(
            [
                {
                    "type": "extra_forbidden",
                    "loc": ("query", name),
                    "msg": "Extra inputs are not permitted",
                    "input": None,
                }
                for name in unknown
            ]
        )


QUERY_ONLY_KNOWN = Depends(refuse_unknown_query)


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
        return task_images.task_image_ids(state.store.dir(project_id), task)
    except CodedError as error:
        raise coded_error(error) from None
