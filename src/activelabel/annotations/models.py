"""Result types of parsing and validating annotation files (all JSON-serializable)."""

from __future__ import annotations

from dataclasses import asdict, dataclass, field
from typing import Any

from activelabel.labels.model import Label

MAX_EXAMPLES = 5

# code -> (level, short message). The interface translates by code; codes are stable.
PROBLEMS: dict[str, tuple[str, str]] = {
    "invalid_file": ("error", "A file could not be read or is not valid."),
    "no_images_matched": ("error", "No annotation matches an image of this project."),
    "no_labels": ("error", "No usable annotations were found."),
    "no_class_folders": (
        "error",
        "No class folders were found in the image names (at least 2 folders with images inside are needed); "
        "class folders only apply to classification projects.",
    ),
    "unmatched_entries": ("warning", "Some annotations refer to images that are not in the project."),
    "excluded_image_entries": (
        "warning",
        "Some annotations are for excluded images and were not imported; those images keep their labels.",
    ),
    "ambiguous_image_name": ("warning", "Several images have this name, so the annotations were skipped."),
    "unknown_image_id": (
        "warning",
        "Some annotations point to an image that the file does not list and were skipped.",
    ),
    "duplicate_image_entry": (
        "warning",
        "The same image appears more than once; later entries were skipped.",
    ),
    "size_mismatch": ("warning", "The image size in the file differs from the uploaded image."),
    "box_clipped": ("warning", "Some boxes went outside the image and were clipped."),
    "geometry_clipped": (
        "warning",
        "Some polygons or keypoints went outside the image and were cut or moved to its border.",
    ),
    "box_degenerate": ("warning", "Some boxes have no area and were skipped."),
    "box_outside": ("warning", "Some boxes are entirely outside the image and were skipped."),
    "polygon_degenerate": ("warning", "Some polygons have no area and were skipped."),
    "polygon_outside": ("warning", "Some polygons are entirely outside the image and were skipped."),
    "polygon_too_few_points": ("warning", "Some polygons have fewer than 3 points and were skipped."),
    "yolo_pose_ambiguous": (
        "warning",
        "Some YOLO lines could be a polygon or a pose; add a data.yaml with kpt_shape to settle it.",
    ),
    "unknown_class_id": ("warning", "Some annotations use a class that is not defined and were skipped."),
    "missing_class_names": ("warning", "Class names were not found; names like class_0 are used."),
    "keypoint_count_mismatch": (
        "warning",
        "Some objects have a different number of keypoints than expected.",
    ),
    "unsupported_annotation": (
        "warning",
        "Some annotations have no box, polygon or keypoints and were skipped.",
    ),
    "unsupported_shape": ("warning", "Some shapes of an unsupported type were skipped."),
    "rle_bbox_only": (
        "warning",
        "Compressed mask (RLE) objects were imported as boxes only (in a segmentation project: boxes to "
        "segment).",
    ),
    "crowd_skipped": ("warning", "Some COCO crowd regions (iscrowd) cover many objects and were skipped."),
    "multiple_classes": ("warning", "Some images have more than one class; only the first one is kept."),
    "value_invalid": ("warning", "Some values are not a finite number and were skipped."),
    "repeated_target": (
        "warning",
        "Some images have more than one value for a target; only the first one is kept.",
    ),
    "duplicate_objects": (
        "warning",
        "Some annotations repeat another one of the same image (same class, same box or shape).",
    ),
    "no_geometry": ("warning", "Some labels lack the shape this task needs and were skipped."),
    "keypoints_count_mismatch": (
        "warning",
        "Some objects have a different number of keypoints than the others and were skipped.",
    ),
    "keypoints_schema_mismatch": (
        "warning",
        "Some objects have another number of keypoints than the project's points and were skipped.",
    ),
    "target_unknown": (
        "warning",
        "Some targets are not in the project; importing adds them as new targets unless mapped to one.",
    ),
    "shapes_ignored": (
        "warning",
        "The file mixes shape types; the ones that do not fit the project were skipped.",
    ),
    "invalid_annotation": ("warning", "Some annotations are malformed and were skipped."),
    "frames_not_in_task": ("warning", "Some annotations are on frames that the task does not use."),
    "frame_number_missing": ("warning", "Some entries have no frame number and were skipped."),
}


@dataclass
class Problem:
    """One kind of problem, with how many times it happened and a few examples."""

    level: str  # "error" blocks the import; "warning" does not
    code: str
    message: str
    count: int = 0
    examples: list[str] = field(default_factory=list)

    def add(self, example: str | None = None, n: int = 1) -> None:
        """Count another occurrence (keeps up to 5 distinct examples).

        Args:
            example: text to keep as an example; None for none.
            n: how many occurrences to count.
        """
        self.count += n
        if example and example not in self.examples and len(self.examples) < MAX_EXAMPLES:
            self.examples.append(example)

    def as_dict(self) -> dict[str, Any]:
        """JSON-ready form.

        Returns:
            The problem as a dict.
        """
        return asdict(self)


@dataclass
class ParseResult:
    """What was read from the annotation files.

    Attributes:
        format: coco, yolo, voc, cvat, folders, cvatvideo, mot, regression or classcsv.
        labels: labels per image id. Images matched without objects have an empty list.
        classes: class names in file order (declared first, by id, then by first use).
        class_ids: the id the file gives to each declared class (YOLO class index, COCO ``category_id``).
        files: names of the annotation files read.
        images_total: images offered to the parser (the project's active images).
        unmatched_count: annotation entries whose image was not found.
        unmatched: up to 20 examples of those names.
        problems: problems found while reading.
        keypoint_names: names of the keypoints, when the format has them.
        keypoint_skeleton: 0-based point pairs joined by a line, when the format has them.
        keypoint_flip_pairs: 0-based left/right point pairs (YOLO ``flip_idx``), None when it has none.
        attributes: the label attributes the files declare (CVAT XML) or that their values suggest (COCO), as
            ``project.json`` keeps them (#702); the labels hold the values as read.
    """

    format: str
    labels: dict[str, list[Label]]
    classes: list[str]
    files: list[str]
    images_total: int
    class_ids: dict[str, int] = field(default_factory=dict)
    unmatched_count: int = 0
    unmatched: list[str] = field(default_factory=list)
    problems: list[Problem] = field(default_factory=list)
    keypoint_names: list[str] = field(default_factory=list)
    keypoint_skeleton: list[list[int]] = field(default_factory=list)
    keypoint_flip_pairs: list[list[int]] | None = None
    attributes: list[dict[str, Any]] = field(default_factory=list)

    @property
    def images_matched(self) -> int:
        """Images that got an entry (possibly empty).

        Returns:
            How many images have an entry.
        """
        return len(self.labels)

    def all_labels(self) -> list[Label]:
        """Every label of every image.

        Returns:
            The labels of all images as one list.
        """
        return [lb for labels in self.labels.values() for lb in labels]

    def as_dict(self) -> dict[str, Any]:
        """JSON-ready summary (labels are not included, they can be large).

        Returns:
            The summary as a dict.
        """
        return {
            "format": self.format,
            "classes": self.classes,
            "files": self.files,
            "images_total": self.images_total,
            "images_matched": self.images_matched,
            "labels_total": len(self.all_labels()),
            "unmatched_count": self.unmatched_count,
            "unmatched": self.unmatched,
            "problems": [p.as_dict() for p in self.problems],
            "keypoint_names": self.keypoint_names,
            "keypoint_skeleton": self.keypoint_skeleton,
            "keypoint_flip_pairs": self.keypoint_flip_pairs,
            "attributes": self.attributes,
        }


@dataclass
class ValidationReport:
    """Check of a parse result against a project.

    Attributes:
        format: detected or given format.
        inferred_task: task the labels fit (None when there are no labels).
        project_task: task of the project.
        task_matches: inferred task equals project task.
        classes_found: classes in the files (regression: the targets the project knows).
        classes_new: found classes missing from the project (empty when the project has none yet).
        shapes_ignored: files that mix shape kinds: ``{kind: labels}`` of the kinds (``box``, ``polygons``,
            ``keypoints``) that do not fit the project's task and are left out; empty otherwise.
        counts: annotation_files, images_matched, images_with_labels, images_without_labels,
            labels_total, labels_per_class.
        problems: problems with level, code, message, count and examples.
        can_import: no blocking error and at least one label.
        options: actions the user can take: import, change_task_and_import, convert_and_import, discard.
        unmatched: count and examples of annotation entries without an image.
        targets_unknown: regression targets of the files that the project does not have, with how many
            labels use each; the import adds them as new targets unless they are mapped to one of the
            project's (see :func:`activelabel.annotations.importer.apply`).
        targets_found: regression: every target of the files with ``{values, min, max}`` (the ones the project
            has and the ones it does not), to check the scale before importing; empty for the other tasks.
        classes_merged: classes of the files spelled differently from the project's only in upper or lower
            case, with the class of the project they join: ``{class of the file: class of the project}``.
    """

    format: str
    inferred_task: str | None
    project_task: str
    task_matches: bool
    classes_found: list[str]
    classes_new: list[str]
    shapes_ignored: dict[str, int]
    counts: dict[str, Any]
    problems: list[Problem]
    can_import: bool
    options: list[str]
    unmatched: dict[str, Any]
    targets_unknown: dict[str, int] = field(default_factory=dict)
    targets_found: dict[str, dict[str, float | int]] = field(default_factory=dict)
    classes_merged: dict[str, str] = field(default_factory=dict)

    def as_dict(self) -> dict[str, Any]:
        """JSON-ready form.

        Returns:
            The report as a dict, with the problems as dicts.
        """
        data = asdict(self)
        data["problems"] = [p.as_dict() for p in self.problems]
        return data
