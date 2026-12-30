"""Dependencies and helpers shared by the image, activity, annotation, curation and FiftyOne routers."""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from typing import Annotated

from fastapi import Depends, File, Request, UploadFile
from fastapi.dependencies.models import Dependant
from fastapi.exceptions import RequestValidationError
from pydantic import BaseModel, ConfigDict

from activelabel.core.errors import CodedError
from activelabel.web.core.errors import ApiError, coded_error
from activelabel.web.core.state import AppState, get_state
from activelabel.workspace import task_images

STATE = Depends(get_state)
UPLOADS = Annotated[list[UploadFile], File()]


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


def page_window(
    limit: int | None, offset: int | None, older_limit: int | None, older_offset: int | None, default: int
) -> tuple[int, int]:
    """The size and the start of a page asked with ``limit``/``offset`` or with the older names of a route.

    Every list says ``limit`` and ``offset``; a route that once used its own names (``runs``/``runs_offset``,
    ``rounds_limit``/``rounds_offset``) still takes them, and the new names win when both come.

    Args:
        limit: The ``limit`` of the request (None when absent).
        offset: The ``offset`` of the request (None when absent).
        older_limit: The older name of the size (None when absent).
        older_offset: The older name of the start (None when absent).
        default: The size of a page when no name gives one.

    Returns:
        ``(size, start)``.
    """
    size = limit if limit is not None else older_limit
    start = offset if offset is not None else older_offset
    return (default if size is None else size), (start or 0)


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
