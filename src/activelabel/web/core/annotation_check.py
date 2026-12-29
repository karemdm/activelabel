"""Checking the annotation files an upload brought along: stage them and report what is in them."""

from __future__ import annotations

from typing import Any

from fastapi import UploadFile

from activelabel import annotations as ann
from activelabel.core.errors import CodedError
from activelabel.labels.model import load_annotations_readonly
from activelabel.web.core.errors import ApiError
from activelabel.web.core.state import AppState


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


def check_staged(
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
        ApiError: the format is not recognized or the files cannot be read, or a video format has no task.
    """
    project = state.project(project_id)
    manifest = state.manifest_with_images(project_id)
    project_dir = state.store.dir(project_id)
    staged = ann.load_staged(project_dir, token)
    try:
        fmt = ann.detect_format(staged, project.task)
    except (ValueError, ArithmeticError) as exc:  # a parser tripping on a malformed file
        ann.discard_staged(project_dir, token)
        raise _unreadable(str(exc)) from exc
    if fmt is None:
        broken = ann.unreadable_file(staged)
        mixed = sorted(ann.formats_found(staged, project.task))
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
            "The annotation format was not recognized. Supported: COCO JSON, YOLO txt (with data.yaml or "
            "classes.txt), Pascal VOC XML, CVAT for images or video XML, MOT txt, a CSV with a class per "
            "image (classification) and CSV or JSON values for regression.",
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
        images = target.images() if target else manifest.active_readonly()
        result = ann.parse(staged, fmt, images, target, manifest.excluded_readonly())
        report = ann.validate(result, project, {r.id: r.name for r in images})
    except (ValueError, ArithmeticError) as exc:  # a parser tripping on a malformed file
        ann.discard_staged(project_dir, token)
        raise _unreadable(str(exc)) from exc
    if not report.can_import:  # the only option left is to discard: nothing to keep aside
        ann.discard_staged(project_dir, token)
    existing = load_annotations_readonly(project_dir)  # only read (#1950)
    out = {
        **report.as_dict(),
        "token": token,
        "has_annotations": existing is not None,
        **ann.mode_previews(existing, ann.preview_labels(project, result, report)),  # no column mapped yet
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
        check_staged(state, project_id, token, None, None)
    except (ApiError, CodedError):  # the check discards files it cannot use
        return None
    return token
