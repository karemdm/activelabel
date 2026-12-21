"""Annotation files that come with a project's images: parse, check and import them as ground truth."""

from __future__ import annotations

from activelabel.annotations.convert import conversion_possible, convert_annotations
from activelabel.annotations.folders import folder_classes, split_folders
from activelabel.annotations.importer import (
    addition_preview,
    apply,
    completion_preview,
    mapped_previews,
    mode_previews,
    preview_labels,
    replacement_preview,
)
from activelabel.annotations.models import ParseResult, Problem, ValidationReport
from activelabel.annotations.parsing import (
    FORMATS,
    VIDEO_ONLY,
    Unreadable,
    detect_format,
    formats_found,
    parse,
    unreadable_file,
)
from activelabel.annotations.staging import cleanup as cleanup_staging
from activelabel.annotations.staging import (
    discard_staged,
    load_staged,
    pending_report,
    set_report,
    set_target,
    stage,
    stage_folders,
)
from activelabel.annotations.target import VideoTarget, build_target, video_tasks
from activelabel.annotations.validation import validate

__all__ = [
    "FORMATS",
    "ParseResult",
    "Problem",
    "Unreadable",
    "VIDEO_ONLY",
    "ValidationReport",
    "VideoTarget",
    "addition_preview",
    "apply",
    "build_target",
    "cleanup_staging",
    "completion_preview",
    "conversion_possible",
    "convert_annotations",
    "detect_format",
    "discard_staged",
    "folder_classes",
    "formats_found",
    "load_staged",
    "mapped_previews",
    "mode_previews",
    "pending_report",
    "parse",
    "preview_labels",
    "replacement_preview",
    "set_report",
    "set_target",
    "split_folders",
    "stage",
    "stage_folders",
    "unreadable_file",
    "validate",
    "video_tasks",
]
