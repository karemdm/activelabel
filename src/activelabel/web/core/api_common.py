"""Dependencies and helpers shared by the image, activity, annotation, curation and FiftyOne routers."""

from __future__ import annotations

from typing import Annotated

from fastapi import Depends, File, UploadFile

from activelabel.core.errors import CodedError
from activelabel.web.core.errors import query_error
from activelabel.web.core.state import AppState, get_state
from activelabel.workspace import task_images

STATE = Depends(get_state)
UPLOADS = Annotated[list[UploadFile], File()]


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
        raise query_error(error) from None
