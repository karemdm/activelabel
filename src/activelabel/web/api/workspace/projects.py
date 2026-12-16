"""Project endpoints: list, create, read, change and delete (see docs/DESIGN.md)."""

from __future__ import annotations

import threading
from pathlib import Path
from typing import Any, Literal

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from activelabel import annotations as ann
from activelabel.core.optional import FIFTYONE
from activelabel.core.storage import DamagedFile
from activelabel.fiftyone_bridge import datasets as bridge_datasets
from activelabel.fiftyone_bridge.names import recorded_name
from activelabel.images.manifest import ACTIVE, Manifest
from activelabel.labels.model import (
    AnnotationSet,
    annotations_lock,
    annotations_path,
    load_annotations,
    load_annotations_readonly,
    save_annotations,
)
from activelabel.labels.tasks import Task
from activelabel.preannotate.run import annotated_ids, empty_ids, image_state
from activelabel.training.models.store import ModelStore
from activelabel.web.core.api_common import STATE
from activelabel.web.core.errors import ApiError, bad_request
from activelabel.web.core.state import AppState
from activelabel.workspace.backups import make_backup
from activelabel.workspace.class_merge import merge_project_classes
from activelabel.workspace.origin import read_origin
from activelabel.workspace.projects import (
    Project,
    ProjectNotFound,
    check_class_spelling,
    check_classes,
    check_new_project_needs,
    clean_classes,
)
from activelabel.workspace.renames import case_renames, rename_classes, rename_project_classes
from activelabel.workspace.tasks_store import TaskStore

router = APIRouter(prefix="/api")


# -- bodies -------------------------------------------------------------------
class NewProject(BaseModel):
    """Body of POST /projects."""

    name: str
    description: str = ""
    task: Task
    classes: list[str] = Field(default_factory=list)
    keypoint_names: list[str] = Field(default_factory=list)
    keypoint_flip_pairs: list[list[int]] | None = None
    keypoint_skeleton: list[list[int]] = Field(default_factory=list)
    attributes: list[dict[str, Any]] = Field(default_factory=list)  # see activelabel.labels.attributes (#702)
    segmentation_mode: str | None = None  # instance (default) or semantic, segmentation projects only (#986)


class ProjectChanges(BaseModel):
    """Body of PATCH /projects/{id}; only the given fields change."""

    name: str | None = None
    description: str | None = None
    task: Task | None = None
    classes: list[str] | None = None
    keypoint_names: list[str] | None = None
    keypoint_flip_pairs: list[list[int]] | None = (
        None  # None given explicitly: the pairs are not defined (again)
    )
    keypoint_skeleton: list[list[int]] | None = None
    attributes: list[dict[str, Any]] | None = None
    segmentation_mode: str | None = None  # instance or semantic (#986)
    class_colors: dict[str, str] | None = None  # the colour of each class (#1391)
    annotations: Literal["convert", "discard"] | None = (
        None  # what to do with the ground truth on a task change
    )
    classes_action: Literal["remove_annotations"] | None = None  # when removed classes are still in use


class ClassRename(BaseModel):
    """Body of POST /projects/{id}/classes/rename."""

    old: str
    new: str


class ClassMerge(BaseModel):
    """Body of POST /projects/{id}/classes/merge."""

    source: str
    target: str


class DeleteProject(BaseModel):
    """Body of DELETE /projects/{id}: the project name, typed again."""

    confirm_name: str


def project_overview(state: AppState, project: Project) -> dict[str, Any]:
    """Project with counts and the status of each step (what the stepper shows).

    Args:
        state: The shared state of the application.
        project: The project.

    Returns:
        The project with its origin, counts and the status of each step.
    """
    project_dir = state.store.dir(project.id)
    records = Manifest(project_dir).all()
    active = [r for r in records if r.status == ACTIVE]
    annotations = load_annotations_readonly(project_dir)
    ids = {r.id for r in active}
    # "annotated" = at least one reviewed label, as in the tasks and jobs; an image reviewed with no
    # objects is counted apart (empty) and an image with only pre-annotations waits for review
    images_map = annotations.images if annotations else {}
    labelled = annotated_ids(images_map, ids)
    empty = empty_ids(images_map, ids)
    preannotated = {i for i in ids if image_state(images_map, i) == "pre"}
    measured = [r for r in active if r.metrics]
    with_issues = [r for r in active if r.issues]
    if not measured:
        curation = "not_analyzed"
    elif len(measured) < len(active):
        curation = "outdated"  # images added after the last analysis
    else:
        curation = "analyzed"
    return {
        **project.as_dict(),
        "segmentation_mode": project.effective_segmentation_mode(),  # the default shows for an old project
        "origin": read_origin(project_dir),  # where an imported project came from (None otherwise)
        "counts": {
            "images": len(records),
            "active": len(active),
            "excluded": len(records) - len(active),
            "annotated": len(labelled),
            "empty": len(empty),
            "preannotated": len(preannotated),
            "labels": sum(len(annotations.images[i]) for i in labelled) if annotations else 0,
            "with_issues": len(with_issues),
            "analyzed": len(measured),
            "tasks": len(TaskStore(project_dir).load()),
        },
        "steps": {
            "images": "done" if active else "empty",
            "annotations": "loaded" if labelled or empty or preannotated else "none",
            "curation": curation,
        },
    }


# -- projects -----------------------------------------------------------------
@router.get("/projects")
def list_projects(state: AppState = STATE) -> list[dict[str, Any]]:
    """Every project with its counts, newest first.

    A project with a damaged file is still listed, with ``damaged`` (a readable message) and empty counts,
    so one bad file does not hide the others.

    Args:
        state: The shared state of the application.

    Returns:
        The overview of every project, newest first.
    """
    items = [_safe_overview(state, p) for p in state.store.list()]
    items += [_damaged_overview(i, message) for i, message in state.store.damaged().items()]
    return sorted(items, key=lambda item: item["id"], reverse=True)


def _damaged_overview(project_id: int, message: str, project: Project | None = None) -> dict[str, Any]:
    """Stand-in for a project that cannot be read: right shape, empty counts, ``damaged`` set.

    Args:
        project_id: Id of the project.
        message: The readable message about the damaged file.
        project: The project, when it could still be read.

    Returns:
        A project overview with empty counts and ``damaged`` set.
    """
    base = (
        project.as_dict()
        if project
        else {
            "id": project_id,
            "name": f"Project {project_id}",
            "description": "",
            "task": Task.CLASSIFICATION.value,
            "classes": [],
            "created": "",
            "updated": "",
        }
    )
    counts = dict.fromkeys(
        (
            "images",
            "active",
            "excluded",
            "annotated",
            "preannotated",
            "labels",
            "with_issues",
            "analyzed",
            "tasks",
        ),
        0,
    )
    steps = {"images": "empty", "annotations": "none", "curation": "not_analyzed"}
    return {**base, "origin": None, "counts": counts, "steps": steps, "damaged": message}


def _safe_overview(state: AppState, project: Project) -> dict[str, Any]:
    """The overview of a project, even when one of its files is damaged.

    Args:
        state: The shared state of the application.
        project: The project.

    Returns:
        The overview, or a stand-in with ``damaged`` set when a file of the project cannot be read.
    """
    try:
        return project_overview(state, project)
    except DamagedFile as exc:
        return _damaged_overview(project.id, str(exc), project)


@router.post("/projects")
def create_project(body: NewProject, state: AppState = STATE) -> dict[str, Any]:
    """Create a project (the id is automatic).

    Args:
        body: Name, description, task, classes, keypoint schema, label attributes and, for a segmentation
            project, the ``segmentation_mode`` (``instance`` when absent) of the new project. A keypoints
            project needs point names and a regression project needs targets (its classes).
        state: The shared state of the application.

    Returns:
        The project (see :func:`project_overview`).
    """
    try:
        check_class_spelling(body.classes)
        check_new_project_needs(body.task, body.classes, body.keypoint_names)
        project = state.store.create(
            body.name,
            body.description,
            body.task,
            body.classes,
            body.keypoint_names,
            body.keypoint_flip_pairs,
            body.keypoint_skeleton,
            body.attributes,
            body.segmentation_mode,
        )
    except DamagedFile:
        raise  # a damaged file is not the caller's mistake: answered by the error handler
    except ValueError as exc:
        raise bad_request(exc) from exc
    return project_overview(state, project)


@router.get("/projects/{project_id}")
def get_project(project_id: int, state: AppState = STATE) -> dict[str, Any]:
    """One project with counts and step status.

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        The project (see :func:`project_overview`).
    """
    return project_overview(state, state.project(project_id))


def _counts(annotations: AnnotationSet) -> tuple[int, int]:
    """Images with labels and labels of a ground truth.

    Args:
        annotations: The ground truth.

    Returns:
        ``(images with labels, labels)``.
    """
    return sum(1 for v in annotations.images.values() if v), sum(len(v) for v in annotations.images.values())


def _classes_used(annotations: AnnotationSet, keep: set[str]) -> dict[str, dict[str, Any]]:
    """Classes of the ground truth that are not in ``keep`` (lower case): name -> labels and image ids.

    Args:
        annotations: The ground truth.
        keep: Class names to keep (lower case).

    Returns:
        The other classes the labels use, each with its label count and image ids.
    """
    used: dict[str, dict[str, Any]] = {}
    for image_id, labels in annotations.images.items():
        for lb in labels:
            if lb.label.lower() not in keep:
                entry = used.setdefault(lb.label, {"labels": 0, "ids": set()})
                entry["labels"] += 1
                entry["ids"].add(image_id)
    return used


def _with_classes(annotations: AnnotationSet, project: Project) -> AnnotationSet:
    """The ground truth with the class list of the project (so ``class_names`` never lags behind).

    Labels whose class differs from a project class only in case take the project's spelling: a class
    renamed that way (``cat`` -> ``Cat``) keeps its labels, and a version never gets both names.

    Args:
        annotations: The ground truth; changed in place.
        project: The project, with its class list already updated.

    Returns:
        ``annotations``, with the project's class list and spelling.
    """
    annotations.classes = list(project.classes)
    spelling = {c.lower(): c for c in project.classes}
    for labels in annotations.images.values():
        for label in labels:
            label.label = spelling.get(label.label.lower(), label.label)
    return annotations


@router.patch("/projects/{project_id}")
def update_project(project_id: int, body: ProjectChanges, state: AppState = STATE) -> dict[str, Any]:
    """Change name, description, task, classes, keypoint schema (names, pairs, skeleton) or label attributes.

    Changing the task of a project whose ground truth is of another task needs ``annotations``:
    ``convert`` (when possible) or ``discard`` (a backup copy is kept). Without it the answer is
    HTTP 409 with ``detail`` describing the options, and nothing changes.

    Removing classes that the ground truth still uses needs ``classes_action: "remove_annotations"``
    (a backup copy is kept); otherwise HTTP 409 ``classes_in_use``. Adding or reordering classes never
    needs a decision. The task decision is checked first; the class names are validated before both
    (``class_name_too_long``, ``class_name_invalid``, ``too_many_classes``).

    ``segmentation_mode`` (``instance`` or ``semantic``) changes how a segmentation project trains: to
    ``semantic`` is refused (HTTP 409 ``segmentation_mode_has_instance_models``) while the project has
    instance models; to ``instance`` is allowed and the answer has ``warnings`` with
    ``segmentation_mode_overlap`` (regions that touch become separate objects only after they are redrawn).

    The change waits for no running job (HTTP 409). Changing the task or the classes also waits for
    training, ONNX export and pre-annotation of the project (HTTP 409 ``busy_training``): they read both.
    It holds the annotations lock from reading
    ``annotations.json`` to writing it (backup included), so no other writer is lost.

    Args:
        project_id: Id of the project.
        body: The fields to change (name, description, task, classes, keypoint schema, label attributes and
            what to do with the annotations).
        state: The shared state of the application.

    Returns:
        The project (see :func:`project_overview`).
    """
    project = state.project(project_id)
    if body.classes is not None:
        try:
            check_class_spelling(body.classes, project.classes)
            check_classes(
                body.classes
            )  # the names are valid before the annotations that use them are asked about
        except ValueError as exc:
            raise bad_request(exc) from exc
    changes_labels = (
        (body.task is not None and body.task is not project.task)
        or (body.classes is not None and clean_classes(body.classes) != project.classes)
        or _mode_changes(project, body)
    )
    state.busy(project_id, training=changes_labels)  # a run or pre-annotation reads the type and classes
    _check_mode_change(state, project, body)
    with annotations_lock(state.store.dir(project_id)):
        return _update_project_locked(project_id, body, state)


def _mode_changes(project: Project, body: ProjectChanges) -> bool:
    """Whether a change asks for another segmentation mode than the project has.

    Args:
        project: The project as it is.
        body: The changes asked for.

    Returns:
        ``True`` when ``segmentation_mode`` is given and differs from the project's mode.
    """
    return bool(body.segmentation_mode) and body.segmentation_mode != project.effective_segmentation_mode()


def _check_mode_change(state: AppState, project: Project, body: ProjectChanges) -> None:
    """Refuse the change of a segmentation project to the semantic mode while it has instance models.

    A semantic project cannot train or use instance models, so they would be left without a project
    that can retrain them. The way out is to delete those models first.

    Args:
        state: The shared state of the application.
        project: The project as it is.
        body: The changes asked for.

    Raises:
        ApiError: 409 ``segmentation_mode_has_instance_models`` (params ``count``).
    """
    if body.segmentation_mode != "semantic" or project.effective_segmentation_mode() != "instance":
        return
    models = [m for m in ModelStore(state.store.dir(project.id)).list() if m.get("task_kind") == "instance"]
    if models:
        raise ApiError(
            409,
            "segmentation_mode_has_instance_models",
            f"This project has {len(models)} instance models: delete them before changing to semantic.",
            count=len(models),
            models=[m["number"] for m in models],
        )


def _update_project_locked(project_id: int, body: ProjectChanges, state: AppState) -> dict[str, Any]:
    """Change a project while the annotations lock is held (see :func:`update_project`).

    Args:
        project_id: Id of the project.
        body: The fields to change.
        state: The shared state of the application.

    Returns:
        The project (see :func:`project_overview`).
    """
    project = state.project(project_id)
    changes = body.model_dump(exclude_none=True, exclude={"annotations", "classes_action"})
    if "keypoint_flip_pairs" in body.model_fields_set:  # null is a value here: the pairs are not defined
        changes["keypoint_flip_pairs"] = body.keypoint_flip_pairs
    project_dir = state.store.dir(project_id)
    ground_truth = load_annotations(project_dir) if "task" in changes else None
    result: dict[str, Any] | None = None
    converted: AnnotationSet | None = None
    if ground_truth and ground_truth.images and ground_truth.task is not body.task and body.task is not None:
        images, labels = _counts(ground_truth)
        old, new = ground_truth.task, body.task
        possible = ann.conversion_possible(old, new)
        if body.annotations is None:
            raise HTTPException(
                409,
                {
                    "code": "task_change_annotations",
                    "message": (
                        f"This project has annotations for {old.value.capitalize()} ({images} images). "
                        f"Changing the task to {new.value.capitalize()} needs a decision about them."
                    ),
                    "from_task": old.value,
                    "to_task": new.value,
                    "images": images,
                    "labels": labels,
                    "options": ["convert", "discard"] if possible else ["discard"],
                },
            )
        if body.annotations == "convert":
            converted = ann.convert_annotations(ground_truth, new)
            if converted is None:
                raise ApiError(
                    400,
                    "annotations_not_convertible",
                    f"Annotations for {old.value} cannot be converted to {new.value}.",
                    from_task=old.value,
                    to_task=new.value,
                )
            result = dict(zip(("images", "labels"), _counts(converted), strict=True))
        else:
            result = {"images": images, "labels": labels}
        result = {"action": body.annotations, **result}
    classes_result: dict[str, int] | None = None
    cleaned: AnnotationSet | None = None
    if body.classes is not None and not (result is not None and converted is None):  # not after a discard
        current = converted or load_annotations(project_dir)
        keep = {c.lower() for c in body.classes}
        used = _classes_used(current, keep) if current else {}
        if used:
            if body.classes_action is None:
                names = ", ".join(used)
                n_labels = sum(u["labels"] for u in used.values())
                n_images = len({i for u in used.values() for i in u["ids"]})
                raise HTTPException(
                    409,
                    {
                        "code": "classes_in_use",
                        "message": (
                            f"The classes {names} are used by {n_labels} annotations in {n_images} images."
                            if len(used) > 1
                            else f"The class {names} is used by {n_labels} annotations in {n_images} images."
                        ),
                        "classes": [
                            {"name": n, "labels": u["labels"], "images": len(u["ids"])}
                            for n, u in used.items()
                        ],
                        "options": ["remove_annotations"],
                    },
                )
            assert current is not None
            kept_images = {k: [lb for lb in v if lb.label.lower() in keep] for k, v in current.images.items()}
            removed = sum(len(v) for v in current.images.values()) - sum(len(v) for v in kept_images.values())
            touched = sum(1 for k, v in kept_images.items() if len(v) != len(current.images[k]))
            cleaned = AnnotationSet(current.task, current.classes, kept_images, current.source)
            classes_result = {"removed_labels": removed, "images": touched}
    old_classes = list(project.classes)
    before = project.effective_segmentation_mode()
    try:
        project = state.store.update(project_id, **changes)
    except ValueError as exc:
        raise bad_request(exc) from exc
    rename_classes(project_dir, case_renames(old_classes, project.classes))  # ``cat`` to ``Cat``
    if converted is not None:
        save_annotations(project_dir, _with_classes(cleaned or converted, project))
    elif result is not None:
        make_backup(project_dir, "task")
        annotations_path(project_dir).unlink()
    elif cleaned is not None:
        make_backup(project_dir, "classes")
        save_annotations(project_dir, _with_classes(cleaned, project))
    elif body.classes is not None or body.task is not None:
        current = load_annotations(project_dir)  # one without images needed no decision: it just follows
        if current is not None and (current.classes != project.classes or current.task is not project.task):
            current.task = project.task
            save_annotations(project_dir, _with_classes(current, project))
    overview = project_overview(state, project)
    if before == "semantic" and project.effective_segmentation_mode() == "instance":
        overview["warnings"] = [{"code": "segmentation_mode_overlap", "params": {}}]
    if result is not None:
        overview["annotations_result"] = result
    if classes_result is not None:
        overview["classes_result"] = classes_result
    return overview


@router.post("/projects/{project_id}/classes/rename")
def rename_class(project_id: int, body: ClassRename, state: AppState = STATE) -> dict[str, Any]:
    """Rename one class everywhere: the project, its labels, colour, saved models and runs (#1391).

    A backup of the annotations is kept. It waits for running jobs and for training (HTTP 409).

    Args:
        project_id: Id of the project.
        body: The class and its new name.
        state: The shared state of the application.

    Returns:
        The project (see :func:`project_overview`).

    Raises:
        ApiError: 404 ``class_not_found``; 409 ``class_exists`` (another class has the name, apart from
            its letter case); 400 for a bad name.
    """
    project = state.project(project_id)
    new = body.new.strip()
    if body.old not in project.classes:
        raise ApiError(
            404, "class_not_found", f"The class '{body.old[:30]}' does not exist.", name=body.old[:30]
        )
    try:
        check_classes([new])
        check_class_spelling([new], project.classes)
    except ValueError as exc:
        raise bad_request(exc) from exc
    if not new:
        raise ApiError(400, "class_name_empty", "Give the class a name.")
    taken = [c for c in project.classes if c != body.old and c.lower() == new.lower()]
    if taken:
        raise ApiError(
            409, "class_exists", f"A class named '{taken[0][:30]}' already exists.", name=taken[0][:30]
        )
    if new != body.old:
        state.busy(project_id, training=True)
        rename_project_classes(state.store, project_id, [{"from": body.old, "to": new}])
    return project_overview(state, state.project(project_id))


@router.post("/projects/{project_id}/classes/merge")
def merge_classes(project_id: int, body: ClassMerge, state: AppState = STATE) -> dict[str, Any]:
    """Merge one class into another: its labels take the target name, the source class goes (#1504).

    A backup of the annotations is kept; an image that ends up with the target as image class twice keeps one.
    Saved models and runs are not rewritten (see :mod:`activelabel.workspace.class_merge`). It waits for
    running jobs and for training (HTTP 409).

    Args:
        project_id: Id of the project.
        body: The class that goes away and the class that receives its labels.
        state: The shared state of the application.

    Returns:
        The project (see :func:`project_overview`) with ``merge``: ``{backup, moved, duplicates}``.

    Raises:
        ApiError: 404 ``class_not_found``; 400 ``class_merge_same`` when both are the same class.
    """
    project = state.project(project_id)
    for name in (body.source, body.target):
        if name not in project.classes:
            raise ApiError(404, "class_not_found", f"The class '{name[:30]}' does not exist.", name=name[:30])
    if body.source == body.target:
        raise ApiError(400, "class_merge_same", "Choose another class to merge with.")
    state.busy(project_id, training=True)
    result = merge_project_classes(state.store, project_id, body.source, body.target)
    return {**project_overview(state, state.project(project_id)), "merge": result}


@router.delete("/projects/{project_id}")
def delete_project(project_id: int, body: DeleteProject, state: AppState = STATE) -> dict[str, Any]:
    """Delete a project with all its files. The name must be typed again.

    FiftyOne is only touched when the project has a recorded dataset (``fiftyone.json``).

    Args:
        project_id: Id of the project.
        body: The project name, typed again to confirm.
        state: The shared state of the application.

    Returns:
        ``{deleted: project_id}``.

    Raises:
        ApiError: 400 ``name_mismatch``; 404 ``project_not_found``, also when another request deleted the
            project meanwhile (a double click, two tabs: #989); 409 ``busy``.
    """
    project = state.project(project_id)
    if body.confirm_name.strip() != project.name:
        raise ApiError(400, "name_mismatch", "The name does not match; nothing was deleted.")
    state.busy(project_id, training=True)
    project_dir = state.store.dir(project_id)
    recorded = recorded_name(project_dir)
    try:
        state.store.delete(project_id)
    except ProjectNotFound:  # another request deleted it after the check above
        state.project(project_id)  # raises the same 404 as an unknown project
        raise
    if recorded and FIFTYONE:  # a project that never used FiftyOne has nothing there: do not start it
        drop_fiftyone_dataset(project_dir, project_id, recorded)
    return {"deleted": project_id}


def drop_fiftyone_dataset(project_dir: Path, project_id: int, recorded: str) -> None:
    """Delete the project's recorded FiftyOne dataset in the background (starting it can take seconds).

    Args:
        project_dir: Folder of the project.
        project_id: Id of the project.
        recorded: Name of the FiftyOne dataset recorded for the project.
    """
    threading.Thread(
        target=bridge_datasets.delete_dataset,
        args=(project_dir, project_id, recorded),
        name="activelabel-drop-dataset",
        daemon=True,
    ).start()
