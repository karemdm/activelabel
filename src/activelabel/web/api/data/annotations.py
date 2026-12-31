"""Annotation import endpoints: check, apply, discard and summary (see docs/DESIGN.md)."""

from __future__ import annotations

from collections import Counter
from functools import partial
from pathlib import Path
from typing import Annotated, Any

from fastapi import APIRouter, Form

from activelabel import annotations as ann
from activelabel.core.storage import now
from activelabel.images.manifest import Manifest
from activelabel.labels.attributes import as_text, effective_values
from activelabel.labels.derived import derived
from activelabel.labels.in_progress import in_progress_ids
from activelabel.labels.marks import not_checked
from activelabel.labels.model import AnnotationSet, load_annotations_readonly
from activelabel.labels.tasks import Task
from activelabel.preannotate.run import image_state
from activelabel.web.core.annotation_check import check_staged
from activelabel.web.core.api_common import STATE, UPLOADS, Body
from activelabel.web.core.errors import ApiError, bad_request
from activelabel.web.core.state import AppState
from activelabel.workspace.projects import Project

router = APIRouter(prefix="/api")


# -- annotations ----------------------------------------------------------------
class ApplyAnnotations(Body):
    """Body of POST /projects/{id}/annotations/{token}/apply."""

    action: str
    mode: str = "replace"
    targets: dict[str, str] = {}  # regression: {target of the file: target of the project}
    classes: dict[str, str] = {}  # the other tasks: {class of the file: class of the project}
    names: dict[str, str] = {}  # the other tasks: {class the file left unnamed: name typed}


@router.post("/projects/{project_id}/annotations")
def check_annotations(
    project_id: int,
    files: UPLOADS,
    task: Annotated[int | None, Form()] = None,
    class_name: Annotated[str, Form()] = "",
    state: AppState = STATE,
) -> dict[str, Any]:
    """Keep the uploaded annotation files aside and say what is in them (nothing is imported yet).

    ``task`` is a video task: its images are then matched by frame number (docs/VIDEO.md). Without it,
    the project's only video task is used by the formats made for video (CVAT for video, MOT).
    ``class_name`` names the objects of MOT files that come without a labels file. When the files cannot be
    imported at all (``can_import`` false) they are not kept: the report still comes back, and discarding
    its token is harmless.

    Args:
        project_id: Id of the project.
        files: The uploaded files.
        task: Id of the video task the files belong to, when they are for a video.
        class_name: Name of the class of the objects, for formats without class names.
        state: The shared state of the application.

    Returns:
        The report of what is in the files, with the ``token`` that identifies them and whether the
        project already has annotations.
    """
    state.project(project_id)
    manifest = state.manifest_with_images(project_id)
    project_dir = state.store.dir(project_id)
    try:
        target = ann.build_target(project_dir, manifest, task, class_name)
    except ValueError as exc:
        raise bad_request(exc) from exc
    if task is not None and target is None:
        raise bad_request(ValueError("Choose a task made from a video."))
    try:
        token = ann.stage(project_dir, [(f.filename or "annotations", f.file) for f in files])
    except ValueError as exc:
        raise bad_request(exc) from exc
    return check_staged(state, project_id, token, target, task)


@router.post("/projects/{project_id}/images/class-folders")
def check_class_folders(project_id: int, state: AppState = STATE) -> dict[str, Any]:
    """Read the class folders in the names of the project's images and say what would be imported (#568).

    For a classification project whose images came in class folders (a folder or a zip with one folder
    per class; ``train``, ``val`` and ``test`` folders are not classes). The names are the ones stored by
    the upload, so nothing is sent again: the answer is the report of the annotation check (format
    ``folders``) and its ``token`` is applied or discarded with the annotation routes (apply with
    ``merge``: images that already have a class keep it).

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        ``{found: false}`` when the images are not in class folders, else ``{found: true}`` plus the
        report of the check and ``split_folders`` (the train/val/test folders that were left out).

    Raises:
        ApiError: the project is not a classification project (``class_folders_not_classification``).
    """
    project = state.project(project_id)
    if project.task is not Task.CLASSIFICATION:
        raise ApiError(
            400,
            "class_folders_not_classification",
            "Folder names can only be used as classes in a classification project.",
        )
    names = [r.name for r in state.manifest_with_images(project_id).active()]
    if ann.folder_classes(names) is None:
        return {"found": False}
    token = ann.stage_folders(state.store.dir(project_id), names)
    report = check_staged(state, project_id, token, None, None)
    return {**report, "found": True, "split_folders": ann.split_folders(names)}


@router.get("/projects/{project_id}/annotations/pending")
def pending_annotations_report(project_id: int, state: AppState = STATE) -> dict[str, Any]:
    """The report of the last annotation check that was neither applied nor discarded.

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        ``{report: <the report as POST /annotations returned it, or null>}``.
    """
    state.project(project_id)
    project_dir = state.store.dir(project_id)
    report = ann.pending_report(project_dir)
    if report is not None:  # the answer of the check is old: the project may have gained annotations since
        report = {**report, "has_annotations": load_annotations_readonly(project_dir) is not None}
    return {"report": report}


@router.post("/projects/{project_id}/annotations/{token}/apply")
def apply_annotations(
    project_id: int, token: str, body: ApplyAnnotations, state: AppState = STATE
) -> dict[str, Any]:
    """Import (or discard) staged annotation files as the user decided.

    Args:
        project_id: Id of the project.
        token: Token of the staged files.
        body: What to do (action, mode and the classes, for regression the targets, of the files mapped
            to the project's).
        state: The shared state of the application.

    Returns:
        The counts of what was imported.
    """
    manifest = state.manifest(project_id)
    started = now()
    with state.idle(project_id):
        try:
            summary = ann.apply(
                state.store,
                project_id,
                manifest,
                token,
                body.action,
                body.mode,
                body.targets,
                body.classes,
                body.names,
            )
        except FileNotFoundError as exc:  # unknown, discarded or expired staging
            raise ApiError(404, "staging_not_found", str(exc)) from exc
        except ValueError as exc:
            raise bad_request(exc) from exc
    if summary.get("action") != "discard":  # an import of labels is on the Activity (#3577)
        state.jobs.note_done(
            project_id,
            "annotations_import",
            {"format": summary["format"], "mode": summary["mode"]},
            {key: summary[key] for key in ("images_imported", "labels_imported", "backup")},
            started,
        )
    return summary


class PreviewAnnotations(Body):
    """Body of POST /projects/{id}/annotations/{token}/previews."""

    targets: dict[str, str] = {}  # regression: {target of the file: target of the project}
    classes: dict[str, str] = {}  # the other tasks: {class of the file: class of the project}


@router.post("/projects/{project_id}/annotations/{token}/previews")
def preview_annotations(
    project_id: int, token: str, body: PreviewAnnotations, state: AppState = STATE
) -> dict[str, Any]:
    """What the three modes would do with staged files once their classes (columns) are mapped.

    The report of the check counts the classes under the names of the file; with a class (a regression
    target) mapped to one of the project, "Add objects", "Complete" and "Replace" count differently.
    Nothing is written.

    Args:
        project_id: Id of the project.
        token: Token of the staged files.
        body: The classes (targets) the person mapped (see :class:`ApplyAnnotations`).
        state: The shared state of the application.

    Returns:
        ``{completion, addition, replacement}``, as the report of the check has them.

    Raises:
        ApiError: 404 ``staging_not_found`` for unknown, discarded or expired files; 400 for a target the
            project does not have, or a class mapped to one it does not have.
    """
    manifest = state.manifest(project_id)
    try:
        return ann.mapped_previews(state.store, project_id, manifest, token, body.targets, body.classes)
    except FileNotFoundError as exc:
        raise ApiError(404, "staging_not_found", str(exc)) from exc
    except ValueError as exc:
        raise bad_request(exc) from exc


@router.delete("/projects/{project_id}/annotations/{token}")
def discard_annotations(project_id: int, token: str, state: AppState = STATE) -> dict[str, bool]:
    """Throw away staged annotation files.

    Args:
        project_id: Id of the project.
        token: Token of the staged files.
        state: The shared state of the application.

    Returns:
        ``{discarded: true}``.
    """
    state.project(project_id)
    try:
        ann.discard_staged(state.store.dir(project_id), token)
    except ValueError as exc:
        raise bad_request(exc) from exc
    return {"discarded": True}


@router.get("/projects/{project_id}/annotations")
def annotations_summary(project_id: int, state: AppState = STATE) -> dict[str, Any]:
    """What the project ground truth has: task, classes, labels per class and per attribute value.

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        The task, classes and counts of the ground truth, or ``{loaded: false}``.
        ``images_per_class`` is how many images have each class (#1391). ``attribute_counts`` is
        ``{attribute: {value: labels}}`` over the reviewed labels of the classes each attribute is for, a
        label without a value counted under the default (#702; empty when the project has no attributes).
        Made again only when the labels, the images or the project changed (#2142): shared, not to be
        changed. ``images_not_checked`` is read each time (the checks of Check labels, #4077): the labeled
        images whose labels nobody checked yet.
    """
    project = state.project(project_id)
    project_dir = state.store.dir(project_id)
    summary = derived(project_dir, "annotations_summary", partial(_summary, project, project_dir))
    return {**summary, "images_not_checked": _not_checked(project_dir)} if summary.get("loaded") else summary


def _not_checked(project_dir: Path) -> int:
    """How many labeled images wait for a check (the images in progress are not labeled yet).

    Args:
        project_dir: Folder of the project.

    Returns:
        The count; 0 without labels.
    """
    annotations = load_annotations_readonly(project_dir)
    if annotations is None:
        return 0
    active = Manifest(project_dir).active_ids()
    drawing = in_progress_ids(project_dir, annotations.images, set(active))
    return not_checked(project_dir, annotations.images, (i for i in active if i not in drawing))


def _summary(project: Project, project_dir: Path, ground_truth: AnnotationSet | None) -> dict[str, Any]:
    """The counts of :func:`annotations_summary`, read from the shared cached files (nothing copied).

    Args:
        project: The project (its attributes).
        project_dir: Its folder.
        ground_truth: The shared labels of the project, or None.

    Returns:
        The summary, or ``{loaded: false}`` when the project has no ground truth.
    """
    if ground_truth is None:
        return {"loaded": False}
    active = set(Manifest(project_dir).active_ids())
    per_class: dict[str, int] = {}
    class_images: dict[str, set[str]] = {}
    specs = project.attribute_specs()
    per_value: dict[str, Counter[str]] = {s.name: Counter() for s in specs}
    images = 0
    waiting = 0
    empty = 0
    drawing = in_progress_ids(project_dir, ground_truth.images, active)
    for image_id, labels in ground_truth.images.items():
        if image_id not in active or image_id in drawing:  # in progress: counted apart (#3671)
            continue
        if image_state(ground_truth.images, image_id) == "pre":
            waiting += 1  # pre-annotations: not counted until reviewed
            continue
        if not labels:
            empty += 1  # reviewed with no objects: counted apart
            continue
        images += 1
        for label in labels:
            per_class[label.label] = per_class.get(label.label, 0) + 1
            class_images.setdefault(label.label, set()).add(image_id)
            for name, value in effective_values(specs, label.label, label.attributes).items():
                per_value[name][as_text(value)] += 1
    return {
        "loaded": True,
        "task": ground_truth.task.value,
        "task_matches": ground_truth.task is project.task,
        "class_names": ground_truth.classes,
        "images_annotated": images,
        "images_empty": empty,
        "images_preannotated": waiting,
        "images_in_progress": len(drawing),
        "labels_total": sum(per_class.values()),
        "labels_per_class": dict(sorted(per_class.items(), key=lambda kv: -kv[1])),
        "images_per_class": {name: len(ids) for name, ids in class_images.items()},
        "attribute_counts": {name: dict(counts.most_common()) for name, counts in per_value.items()},
        "source": {
            k: v for k, v in ground_truth.source.items() if k in ("format", "saved", "files", "last_session")
        },
    }
