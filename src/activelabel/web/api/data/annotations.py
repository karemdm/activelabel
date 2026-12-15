"""Annotation import endpoints: check, apply, discard and summary (see docs/DESIGN.md)."""

from __future__ import annotations

from collections import Counter
from typing import Annotated, Any

from fastapi import APIRouter, Form, UploadFile
from pydantic import BaseModel

from activelabel import annotations as ann
from activelabel.core.errors import CodedError
from activelabel.labels.attributes import as_text, effective_values
from activelabel.labels.model import (
    load_annotations,
)
from activelabel.labels.tasks import Task
from activelabel.preannotate.run import image_state
from activelabel.web.core.api_common import STATE, UPLOADS
from activelabel.web.core.errors import ApiError, bad_request
from activelabel.web.core.state import AppState

router = APIRouter(prefix="/api")


def _unreadable(reason: str) -> ApiError:
    """HTTP 400: an annotation file does not follow its format.

    Args:
        reason: The parser's English text (kept in ``params`` for the log, not shown translated).

    Returns:
        The HTTP 400 error to raise (code ``annotation_unreadable``).
    """
    return ApiError(
        400, "annotation_unreadable", f"The annotation file could not be read: {reason}", reason=reason
    )


def _malformed(found: ann.Unreadable) -> ApiError:
    """HTTP 400 for a file that is not well-formed JSON or XML or not UTF-8 text, with where it went wrong.

    Args:
        found: What the parser found wrong (file, kind, line and column).

    Returns:
        The HTTP 400 error to raise: ``annotation_not_json``, ``annotation_not_xml`` or
        ``annotation_not_text``.
    """
    detail = f"The annotation file could not be read: {found.file}: {found.reason}"
    if found.kind == "json":
        return ApiError(
            400, "annotation_not_json", detail, file=found.file, line=found.line, column=found.column
        )
    if found.kind == "xml":
        return ApiError(
            400, "annotation_not_xml", detail, file=found.file, line=found.line, column=found.column
        )
    return ApiError(400, "annotation_not_text", detail, file=found.file)


# -- annotations ----------------------------------------------------------------
class ApplyAnnotations(BaseModel):
    """Body of POST /projects/{id}/annotations/{token}/apply."""

    action: str
    mode: str = "replace"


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
    return _check_staged(state, project_id, token, target, task)


def _check_staged(
    state: AppState, project_id: int, token: str, target: ann.VideoTarget | None, task: int | None
) -> dict[str, Any]:
    """Read staged annotation files and report what is in them (the part of the check after staging).

    Files that cannot be imported at all (``can_import`` false) are discarded; otherwise the report is
    kept beside them until they are applied or discarded.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        token: Token of the staged files.
        target: The video task the files belong to, or None.
        task: Id of the video task the user chose, or None.

    Returns:
        The report of what is in the files, with the ``token`` and whether the project has annotations.

    Raises:
        ApiError: the format is not recognised or the files cannot be read, or a video format has no task.
    """
    project = state.project(project_id)
    manifest = state.manifest_with_images(project_id)
    project_dir = state.store.dir(project_id)
    staged = ann.load_staged(project_dir, token)
    try:
        fmt = ann.detect_format(staged)
    except (ValueError, ArithmeticError) as exc:  # a parser tripping on a malformed file
        ann.discard_staged(project_dir, token)
        raise _unreadable(str(exc)) from exc
    if fmt is None:
        broken = ann.unreadable_file(staged)
        mixed = sorted(ann.formats_found(staged))
        ann.discard_staged(project_dir, token)
        if broken is not None:
            raise _malformed(broken)
        if len(mixed) > 1:
            raise ApiError(
                400,
                "annotation_formats_mixed",
                f"The files hold more than one annotation format ({', '.join(mixed)}): send one at a time.",
                formats=", ".join(mixed),
            )
        raise ApiError(
            400,
            "annotation_format_unknown",
            "The annotation format was not recognised. Supported: COCO JSON, YOLO txt (with data.yaml or "
            "classes.txt), Pascal VOC XML, CVAT for images or video XML, MOT txt and CSV or JSON values for "
            "regression.",
        )
    if target is not None and task is None and fmt not in ann.VIDEO_ONLY:
        target = None  # image files are matched by name unless the task was chosen
    if fmt in ann.VIDEO_ONLY and target is None:
        ann.discard_staged(project_dir, token)
        raise ApiError(
            400,
            "video_task_required",
            "This file is made for a video: choose the video task it belongs to (none or several found).",
        )
    if target is not None:
        ann.set_target(project_dir, token, {"task": target.task, "class_name": target.class_name})
    try:
        result = ann.parse(
            staged, fmt, target.images() if target else manifest.active(), target, manifest.excluded()
        )
        report = ann.validate(result, project)
    except (ValueError, ArithmeticError) as exc:  # a parser tripping on a malformed file
        ann.discard_staged(project_dir, token)
        raise _unreadable(str(exc)) from exc
    if not report.can_import:  # the only option left is to discard: nothing to keep aside
        ann.discard_staged(project_dir, token)
    existing = load_annotations(project_dir)
    out = {
        **report.as_dict(),
        "token": token,
        "has_annotations": existing is not None,
        "completion": ann.completion_preview(existing, result.labels),
        "addition": ann.addition_preview(existing, result.labels),
        "task": target.task if target else None,
    }
    if report.can_import:  # the files are kept aside: the report stays until they are applied or discarded
        ann.set_report(project_dir, token, out)
    return out


def keep_uploaded_annotations(state: AppState, project_id: int, files: list[UploadFile]) -> str | None:
    """Keep the annotation files of an image upload (loose or inside a zip) for step 2, with their report.

    The images were stored already, so the report matches the files against them. The upload itself never
    fails because of this: files that cannot be read are simply not kept.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        files: The uploaded files (images, zips, annotation files).

    Returns:
        The token of the kept files (step 2 shows their report, see ``pending``), or None when nothing
        could be kept.
    """
    for item in files:
        item.file.seek(0)  # the image ingest has read the streams
    try:
        token = ann.stage(state.store.dir(project_id), [(f.filename or "annotations", f.file) for f in files])
    except (CodedError, ValueError):
        return None
    try:
        _check_staged(state, project_id, token, None, None)
    except ApiError:  # the check discards files it cannot use
        return None
    return token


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
    report = _check_staged(state, project_id, token, None, None)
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
        report = {**report, "has_annotations": load_annotations(project_dir) is not None}
    return {"report": report}


@router.post("/projects/{project_id}/annotations/{token}/apply")
def apply_annotations(
    project_id: int, token: str, body: ApplyAnnotations, state: AppState = STATE
) -> dict[str, Any]:
    """Import (or discard) staged annotation files as the user decided.

    Args:
        project_id: Id of the project.
        token: Token of the staged files.
        body: What to do (action and mode).
        state: The shared state of the application.

    Returns:
        The counts of what was imported.
    """
    manifest = state.manifest(project_id)
    state.busy(project_id)
    try:
        return ann.apply(state.store, project_id, manifest, token, body.action, body.mode)
    except FileNotFoundError as exc:  # unknown, discarded or expired staging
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
    """
    project = state.project(project_id)
    ground_truth = load_annotations(state.store.dir(project_id))
    if ground_truth is None:
        return {"loaded": False}
    active = {r.id for r in state.manifest(project_id).active()}
    per_class: dict[str, int] = {}
    class_images: dict[str, set[str]] = {}
    specs = project.attribute_specs()
    per_value: dict[str, Counter[str]] = {s.name: Counter() for s in specs}
    images = 0
    waiting = 0
    empty = 0
    for image_id, labels in ground_truth.images.items():
        if image_id not in active:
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
        "labels_total": sum(per_class.values()),
        "labels_per_class": dict(sorted(per_class.items(), key=lambda kv: -kv[1])),
        "images_per_class": {name: len(ids) for name, ids in class_images.items()},
        "attribute_counts": {name: dict(counts.most_common()) for name, counts in per_value.items()},
        "source": {
            k: v for k, v in ground_truth.source.items() if k in ("format", "saved", "files", "last_session")
        },
    }
