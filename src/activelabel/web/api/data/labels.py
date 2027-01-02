"""HTTP API of the labels of one image, edited inside ActiveLabel (see docs/ANNOTATION.md)."""

from __future__ import annotations

import logging
import re
from collections import Counter
from pathlib import Path
from typing import Any, Literal

from fastapi import APIRouter, BackgroundTasks, Depends
from pydantic import Field

from activelabel.annotations.edit import image_labels, labels_of_images, save_image_labels
from activelabel.core.errors import CodedError
from activelabel.fiftyone_bridge import app, views
from activelabel.fiftyone_bridge import datasets as bridge_datasets
from activelabel.fiftyone_bridge.names import recorded_name
from activelabel.labels.attributes import clean_label
from activelabel.labels.history import forget_rejection, image_history, load_history
from activelabel.labels.marks import item_marks, load_checks
from activelabel.labels.model import Label, annotations_lock
from activelabel.labels.tasks import Task
from activelabel.training.models.store import ModelStore
from activelabel.web.api.data.labels_bulk import router as bulk_router
from activelabel.web.api.data.labels_frame_range import router as frame_range_router
from activelabel.web.api.data.marks import router as marks_router
from activelabel.web.api.data.neighbours import router as neighbours_router
from activelabel.web.api.data.notes import router as notes_router
from activelabel.web.api.data.review import router as review_router
from activelabel.web.api.data.tracks import router as tracks_router
from activelabel.web.core.api_common import Body
from activelabel.web.core.errors import ApiError, bad_request
from activelabel.web.core.state import AppState, get_state
from activelabel.workspace.annotator_edits import record as record_edit

router = APIRouter(prefix="/api")
router.include_router(bulk_router)
router.include_router(frame_range_router)
router.include_router(review_router)
router.include_router(neighbours_router)
router.include_router(marks_router)
router.include_router(notes_router)
router.include_router(tracks_router)
STATE = Depends(get_state)
MAX_IMAGES = 200  # images of one GET /labels (a gallery page asks for its cards in view, 60 at a time)
MAX_LABELS = 10_000  # labels of one image (#3859): far above a dense import, far below a runaway client
SAVED_MODEL = re.compile(r"m(\d+)")  # the ``model`` of a pre-annotation made by a saved model (``m3``)
log = logging.getLogger(__name__)


class LabelIn(Body):
    """One label of the body of PUT ``/labels``: the class and the shape the project type needs.

    ``track``, ``score``, ``model``, ``tags`` and ``attributes`` are sent back as GET gave them, so a tracked
    object keeps its identity, an untouched pre-annotation stays one and a label keeps its attribute values
    (#702; cleaned with the project's attributes, see :func:`activelabel.labels.attributes.clean_label`).
    ``box_fixed`` marks the box of a pose adjusted by hand (#3373); ``interpolated`` is sent back as GET gave
    it (``false`` confirms an interpolated box, #4362). ``score`` is a confidence from 0 to 1
    and ``model`` a saved model of the project or the one the stored label already named (#3859).
    ``source`` is the origin GET gave (``confirmed`` for a suggestion accepted one by one, ``corrected`` for
    one changed); the server settles it against the stored labels (#4072, see
    :func:`activelabel.labels.provenance.settle_sources`).
    """

    label: str
    bbox: list[float] | None = None
    polygons: list[list[list[float]]] | None = None
    holes: list[list[list[float]]] | None = None
    keypoints: list[list[float]] | None = None
    track: int | None = None
    score: float | None = Field(None, ge=0, le=1)
    model: str | None = None
    tags: list[str] | None = None
    attributes: dict[str, str | float | bool] | None = None
    box_fixed: bool | None = None
    source: Literal["confirmed", "corrected", "accepted_batch"] | None = None
    interpolated: bool | None = None


class ForgetBody(Body):
    """Body of POST ``/projects/{id}/images/{image_id}/rejected/forget``: the class to take back."""

    label: str = Field(min_length=1, max_length=200)


class LabelsBody(Body):
    """Body of PUT ``/projects/{id}/images/{image_id}/labels``."""

    labels: list[LabelIn]
    revision: str
    add_classes: bool = False
    annotated: bool = True  # False with no labels: the image goes back to "not annotated" (#3522)
    complete: bool | None = None  # True: complete; False: in progress (#3563); None: unchanged


def _check_image(state: AppState, project_id: int, image_id: str) -> None:
    """HTTP 404 when the project or the image does not exist.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        image_id: Id of the image.
    """
    if not state.manifest(project_id).has(image_id):  # no record built per image (#2141)
        raise ApiError(404, "image_not_found", "This image is not in the project.")


def _check_labels_in(state: AppState, project_id: int, image_id: str, labels: list[LabelIn]) -> None:
    """Refuse labels a client could not have read from the app: too many, or naming a model that is not there.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        image_id: Id of the image.
        labels: The labels of the body.

    Raises:
        ApiError: 422 ``too_many_labels`` (more than :data:`MAX_LABELS`; ``limit``) or ``label_model_unknown``
            (a ``model`` that is neither a saved model of the project nor on a stored label of the image;
            ``index`` counted from 1 and ``model``).
    """
    if len(labels) > MAX_LABELS:
        raise ApiError(
            422,
            "too_many_labels",
            f"An image holds at most {MAX_LABELS} labels: remove some of them, then save again.",
            limit=MAX_LABELS,
        )
    project_dir = state.store.dir(project_id)
    models = ModelStore(project_dir)
    unknown = {
        item.model
        for item in labels
        if item.model
        and not ((match := SAVED_MODEL.fullmatch(item.model)) and models.has(int(match.group(1))))
    }
    if not unknown:
        return
    stored = labels_of_images(state.project(project_id), project_dir, [image_id])["images"][image_id]
    unknown -= {lb.get("model") for lb in stored}
    index, model = next(((i, lb.model) for i, lb in enumerate(labels, 1) if lb.model in unknown), (0, None))
    if model is not None:
        raise ApiError(
            422,
            "label_model_unknown",
            f"Label {index} names a model that is not in the project ({model}): remove its model and "
            "confidence, or pre-annotate again with a model of the project.",
            index=index,
            model=model,
        )


def _check_tracks_once(state: AppState, project_id: int, image_id: str, labels: list[LabelIn]) -> None:
    """Refuse two labels of one track on the same image: a track holds one shape per frame (#4493).

    A track the stored labels already give twice (an old import) is let through, so such an image can still be
    saved.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        image_id: Id of the image.
        labels: The labels of the body.

    Raises:
        ApiError: 400 ``track_twice_on_image`` (``index`` of the second label, counted from 1, and ``track``).
    """
    seen: set[int] = set()
    twice: list[tuple[int, int]] = []
    for index, item in enumerate(labels, 1):
        if item.track and item.track in seen:
            twice.append((index, item.track))
        elif item.track:
            seen.add(item.track)
    if not twice:
        return
    stored = labels_of_images(state.project(project_id), state.store.dir(project_id), [image_id])["images"][
        image_id
    ]
    counts = Counter(lb.get("track") for lb in stored if lb.get("track"))
    old = {track for track, count in counts.items() if count > 1}
    index, track = next(((i, track) for i, track in twice if track not in old), (0, None))
    if track is not None:
        raise ApiError(
            400,
            "track_twice_on_image",
            f"Label {index} is in track {track}, which already has a shape on this image: "
            "give it another track or none, then save again.",
            index=index,
            track=track,
        )


def refresh_fiftyone(
    project_dir: Path, project_id: int, image_id: str, task: Task, labels: list[Label]
) -> None:
    """Show the edited labels in the project's FiftyOne dataset, when the project has one (best effort).

    Runs after the answer was sent; a project never opened in FiftyOne is skipped without loading it. When the
    sample was rewritten, an App that shows the dataset is asked to read it again, so a person who came from
    the App (keypoints, #807) sees the edit there without pressing F5.

    Args:
        project_dir: Folder of the project.
        project_id: Id of the project.
        image_id: The image edited.
        task: Type of the project.
        labels: The labels of the image now.
    """
    if recorded_name(project_dir) is None:
        return
    try:
        dataset = bridge_datasets.existing_dataset(project_dir, project_id)
        if dataset is not None and views.show_project_labels(dataset, image_id, task, labels):
            app.refresh_app(dataset)
    except Exception:  # noqa: BLE001 - the edit is saved; the dataset is refreshed again when it is opened
        log.warning("Could not show the edited labels of %s in FiftyOne", image_id, exc_info=True)


@router.get("/projects/{project_id}/labels")
def get_page_labels(project_id: int, ids: str = "", state: AppState = STATE) -> dict[str, Any]:
    """The labels of several images in one answer, with the classes once (the gallery cards, #1957).

    Args:
        project_id: Id of the project.
        ids: The images, separated by commas (at most :data:`MAX_IMAGES`).
        state: The shared state of the application.

    Returns:
        ``{images: {image id: labels}, classes, class_colors, keypoints, attributes}``; an image not in the
        project gives an empty list.
    """
    project = state.project(project_id)
    wanted = list(dict.fromkeys(i for i in ids.split(",") if i))
    if len(wanted) > MAX_IMAGES:
        raise ApiError(
            400, "too_many_images", f"Ask for at most {MAX_IMAGES} images at a time.", limit=MAX_IMAGES
        )
    return labels_of_images(project, state.store.dir(project_id), wanted)


@router.get("/projects/{project_id}/images/{image_id}/labels")
def get_labels(
    project_id: int, image_id: str, schema: bool = True, state: AppState = STATE
) -> dict[str, Any]:
    """The labels and tags of one image, the revision to send back with an edit, and the classes.

    Args:
        project_id: Id of the project.
        image_id: Id of the image.
        schema: Whether to add the classes, colors, keypoints and attributes of the project (``false``: a
            reader that already has them, such as the annotator, #1957).
        state: The shared state of the application.

    Returns:
        ``{labels, revision, tags}`` (``tags``: the tags of the image itself) and ``history`` when there is
        one (who made each label, how and when, #4245), plus ``classes``,
        ``class_colors``, ``keypoints`` and ``attributes`` when ``schema`` is true.
    """
    project = state.project(project_id)
    _check_image(state, project_id, image_id)
    return image_labels(project, state.store.dir(project_id), image_id, schema)


@router.put("/projects/{project_id}/images/{image_id}/labels")
def put_labels(
    project_id: int, image_id: str, body: LabelsBody, background: BackgroundTasks, state: AppState = STATE
) -> dict[str, Any]:
    """Replace the labels of one image (all of them: the list sent is the new list).

    Args:
        project_id: Id of the project.
        image_id: Id of the image.
        body: The new labels, the revision they were read at, whether new classes may be added, with no
            labels whether the image stays annotated ("no objects") or goes back to "not annotated", and
            whether it is marked complete or saved while drawing (#3563).
        background: Where the refresh of the FiftyOne dataset is queued (after the answer).
        state: The shared state of the application.

    Returns:
        ``{labels, annotated, in_progress, revision, classes, checked_at}``: the labels saved, whether the
        image counts as annotated (#3522), whether it has shapes not yet marked complete (#3563), their new
        revision, the project's classes and when they were checked (None once changed, #4077); with
        ``history`` when there is one (#4245).
    """
    project = state.project(project_id)
    _check_image(state, project_id, image_id)
    _check_labels_in(state, project_id, image_id, body.labels)
    _check_tracks_once(state, project_id, image_id, body.labels)
    with state.labels_free(project_id):  # an analysis or an import does not stop the annotator (#3860)
        specs = project.attribute_specs()
        labels = [clean_label(specs, Label.from_dict(item.model_dump())) for item in body.labels]
        try:
            saved = save_image_labels(
                state.store,
                project_id,
                image_id,
                labels,
                body.revision,
                body.add_classes,
                body.annotated,
                body.complete,
            )
        except CodedError as exc:
            raise bad_request(exc) from None
        project_dir = state.store.dir(project_id)
        background.add_task(refresh_fiftyone, project_dir, project_id, image_id, project.task, saved.labels)
        background.add_task(record_edit, project_dir, image_id)
        answer = {
            "labels": [lb.as_dict() for lb in saved.labels],
            "annotated": saved.annotated,
            "in_progress": saved.in_progress,
            "revision": saved.revision,
            "classes": list(state.project(project_id).classes),
            "checked_at": item_marks(load_checks(project_dir), image_id, saved.labels).get("checked_at"),
        }
        told = image_history(load_history(project_dir).get(image_id), saved.labels)
        return {**answer, "history": told} if told else answer


@router.post("/projects/{project_id}/images/{image_id}/rejected/forget")
def post_forget_rejection(
    project_id: int, image_id: str, body: ForgetBody, state: AppState = STATE
) -> dict[str, Any]:
    """Take back the rejection of a class on an image (Info › Forget, #4245, as Continuous Learning).

    Args:
        project_id: Id of the project.
        image_id: Id of the image.
        body: The class.
        state: The shared state of the application.

    Returns:
        ``{forgotten, history}``: whether a live rejection was taken back (false: none, nothing
        changed) and the history of the image now (null when there is nothing to show).
    """
    state.project(project_id)
    _check_image(state, project_id, image_id)
    project_dir = state.store.dir(project_id)
    with annotations_lock(project_dir):
        forgotten = forget_rejection(project_dir, image_id, body.label)
        labels = [
            Label.from_dict(lb)
            for lb in labels_of_images(state.project(project_id), project_dir, [image_id])["images"][image_id]
        ]
        told = image_history(load_history(project_dir).get(image_id), labels)
    return {"forgotten": forgotten, "history": told}
