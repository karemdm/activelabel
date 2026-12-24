"""HTTP API of the values of a regression project: one image's numbers are edited here (#619)."""

from __future__ import annotations

import math
from typing import Any

from fastapi import APIRouter, Depends

from activelabel.annotations.edit import revision
from activelabel.labels.model import (
    AnnotationSet,
    Label,
    annotations_lock,
    image_values,
    load_annotations,
    save_annotations,
)
from activelabel.labels.tasks import Task
from activelabel.web.core.api_common import Body
from activelabel.web.core.errors import ApiError
from activelabel.web.core.state import AppState, get_state

router = APIRouter(prefix="/api")
STATE = Depends(get_state)


class ImageValues(Body):
    """The values to set on one image.

    Attributes:
        values: ``{target: number}``; ``null`` clears the value of that target. Targets not named stay
            as they are.
        revision: the revision of the labels of the image when the person read them (``revision`` of the
            image in the list, or of ``GET .../labels``).
    """

    values: dict[str, float | None]
    revision: str


@router.put("/projects/{project_id}/images/{image_id}/values")
def set_values(project_id: int, image_id: str, body: ImageValues, state: AppState = STATE) -> dict[str, Any]:
    """Set (or clear) the values of some targets of one image of a regression project.

    A value set here is a person's value: it replaces the model's predicted value of that target, if any
    (#712); the predicted values of the other targets stay as suggestions.

    Args:
        project_id: Id of the project.
        image_id: Id of the image.
        body: The values to set.
        state: The shared state of the application.

    Returns:
        ``{image_id, values, suggested, revision}``: the values of the image after the change,
        ``{target: number}``, the predicted values still waiting for review, ``{target: {value, model}}``,
        and the new revision.

    Raises:
        ApiError: ``values_not_regression`` (the project has no values), ``image_not_found``,
            ``target_unknown`` (not a target of the project), ``value_invalid`` (not a finite number) or
            ``labels_changed`` (409: the image changed since ``revision``; its current revision is in
            the params).
    """
    project = state.project(project_id)
    if project.task is not Task.REGRESSION:
        raise ApiError(400, "values_not_regression", "Only a regression project has values per image.")
    try:
        state.manifest(project_id).get(image_id)
    except KeyError:
        raise ApiError(404, "image_not_found", "This image is not in the project.") from None
    for target, value in body.values.items():
        if target not in project.classes:
            raise ApiError(
                400, "target_unknown", f"'{target}' is not a target of this project.", target=target
            )
        if value is not None and not math.isfinite(value):
            raise ApiError(400, "value_invalid", "A value must be a finite number.", target=target)
    project_dir = state.store.dir(project_id)
    with annotations_lock(project_dir):
        found = load_annotations(project_dir) or AnnotationSet(Task.REGRESSION, list(project.classes), {}, {})
        current = found.images.get(image_id, [])
        if revision(current) != body.revision:
            raise ApiError(
                409,
                "labels_changed",
                "The labels of this image changed since you opened it: reload them and edit again.",
                revision=revision(current),
            )
        kept = [lb for lb in current if lb.label not in body.values]
        kept += [Label(t, value=v) for t, v in body.values.items() if v is not None]
        order = {name: i for i, name in enumerate(project.classes)}
        kept.sort(key=lambda lb: order.get(lb.label, len(order)))
        found.images[image_id] = kept
        found.classes = list(project.classes)
        save_annotations(project_dir, found)
    values, suggested = image_values(kept)
    return {"image_id": image_id, "values": values, "suggested": suggested, "revision": revision(kept)}
