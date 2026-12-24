"""Tracking what was edited in FiftyOne: stamps, origins and applied labels."""

from __future__ import annotations

from typing import Any

from activelabel.annotations.links import label_hash
from activelabel.core.constants import EXCLUDED
from activelabel.core.optional import F, fo
from activelabel.fiftyone_bridge.fields import (
    GROUND_TRUTH,
    LABEL_REFS,
    PREDICTIONS,
    WRITTEN,
    WRITTEN_LABELS,
    fields_of,
    label_refs,
    matching_refs,
    prediction_values,
    sample_fingerprint,
    split,
    write_truth,
)
from activelabel.fiftyone_bridge.labels import labels_and_notes
from activelabel.images.manifest import ImageRecord, Manifest
from activelabel.images.tags import image_tags
from activelabel.labels.model import AnnotationSet, Label
from activelabel.labels.tasks import Task

#: Dataset info key: True when the App can edit ``ground_truth``, so its image window opens in Annotate mode.
EDITABLE_INFO = "activelabel_editable"
EXCLUDED_TAG = "excluded"


def write_project_labels(
    sample: fo.Sample, task: Task, labels: list[Label], fields: dict[str, str] | None = None
) -> None:
    """Write the project labels of one image into its sample, with their fingerprint, hash and references.

    Reviewed labels go to ``ground_truth`` and pre-annotations to ``predictions`` (see :func:`write_truth`).

    Args:
        sample: the sample (saved by the caller).
        task: task of the project.
        labels: the project labels of the image.
        fields: the float field of each target (regression projects).
    """
    fields = fields or {}
    write_truth(sample, task, labels, fields)
    sample[WRITTEN] = sample_fingerprint(sample, task, fields)
    sample[WRITTEN_LABELS] = label_hash(labels)
    if task is not Task.REGRESSION:  # regression values have no label ids
        reviewed, predicted = split(labels)
        sample[LABEL_REFS] = {
            **label_refs(task, reviewed, sample[GROUND_TRUTH]),
            **label_refs(task, predicted, sample[PREDICTIONS]),
        }


def apply_edit(
    sample: fo.Sample,
    record: ImageRecord,
    manifest: Manifest,
    task: Task,
    annotations: AnnotationSet | None,
    duplicate_of: dict[str, str],
    kept: set[str],
    where: dict[str, dict[str, Any]],
    protected: bool = False,
    fields: dict[str, str] | None = None,
) -> None:
    """Copy the data of one image record into its FiftyOne sample.

    Args:
        sample: the sample to fill.
        record: the image record.
        manifest: the images of the project (gives the file path).
        task: task of the project.
        annotations: ground truth, or None when there is none yet.
        duplicate_of: near-duplicate image id -> id of the image it duplicates (the flagged ones only, see
            :func:`activelabel.images.curation_record.flagged_duplicates`).
        kept: ids of the images that others duplicate.
        where: placement (task, job, position, video name) by image id
            (:func:`activelabel.fiftyone_bridge.views.placement`).
        protected: the image is in an open FiftyOne session: when its ``ground_truth`` was edited in
            FiftyOne (see :func:`is_edited`) it is left as it is; otherwise it is rewritten like any other.
        fields: the float field of each target (regression projects, :func:`target_fields`).
    """
    fields = fields or {}
    sample.filepath = str(manifest.file_path(record).resolve())
    sample["image_id"] = record.id
    sample["name"] = record.name
    sample["status"] = record.status
    for metric in ("brightness", "contrast", "sharpness"):
        sample[metric] = record.metrics.get(metric)
    sample["image_size"] = [record.width, record.height]
    sample["quality_issues"] = list(record.issues)
    sample["duplicate_of"] = duplicate_of.get(record.id)
    sample["duplicate_group"] = duplicate_of.get(record.id) or (record.id if record.id in kept else None)
    place = where.get(record.id, {})
    sample["task"] = place.get("task")
    sample["task_name"] = place.get("task_name")
    sample["job"] = place.get("job")
    sample["position"] = place.get("position")
    sample["video"] = record.video or None
    sample["video_name"] = place.get("video_name") if record.video else None
    sample["frame_number"] = record.frame if record.video else None
    sample["time"] = record.time if record.video else None
    tags = [t for t in sample.tags if t != EXCLUDED_TAG]
    sample.tags = [*tags, EXCLUDED_TAG] if record.status == EXCLUDED else tags
    if is_edited(sample, task, fields) if protected else edited_outside_session(sample, task, fields):
        return  # edits not brought back yet: FiftyOne keeps its version
    write_project_labels(sample, task, annotations.images.get(record.id, []) if annotations else [], fields)


def edited_outside_session(sample: fo.Sample, task: Task, fields: dict[str, str] | None = None) -> bool:
    """Whether a sample of no open session was edited in FiftyOne since ActiveLabel wrote it.

    The App can edit any view (a task opened for a look, a curation view), not only a session's: such
    edits are kept, not overwritten, until a session that holds the image brings them back.

    Args:
        sample: the sample.
        task: task of the project.
        fields: the float field of each target (regression projects).

    Returns:
        True when a fingerprint was recorded and the labels (``ground_truth`` and ``predictions``) no
        longer match it (a sample without a fingerprint was written by an earlier version and is refreshed
        as before).
    """
    written = sample[WRITTEN] if sample.has_field(WRITTEN) else None
    return written is not None and sample_fingerprint(sample, task, fields or {}) != written


def is_edited(sample: fo.Sample, task: Task, fields: dict[str, str] | None = None) -> bool:
    """Whether the labels of a sample were changed in FiftyOne since ActiveLabel wrote them.

    Both label fields count: ``ground_truth`` and the pre-annotations in ``predictions`` (a pre-annotation
    moved, deleted or accepted is an edit).

    Args:
        sample: the sample.
        task: task of the project.
        fields: the float field of each target (regression projects).

    Returns:
        True when it differs from the recorded fingerprint, or when there is none (a dataset written by
        an earlier version: its edits cannot be told apart, so they are kept).
    """
    written = sample[WRITTEN] if sample.has_field(WRITTEN) else None
    return written is None or sample_fingerprint(sample, task, fields or {}) != written


def edited_images(dataset: fo.Dataset, image_ids: list[str], task: Task) -> set[str]:
    """Images whose labels were changed in FiftyOne since ActiveLabel wrote them (:func:`is_edited`).

    Args:
        dataset: the project's dataset.
        image_ids: the images to look at (those without a sample are left out).
        task: task of the project.

    Returns:
        The ids of the edited images.
    """
    view = dataset.match(F("image_id").is_in(list(image_ids)))
    fields = fields_of(dataset)
    return {sample["image_id"] for sample in view.iter_samples() if is_edited(sample, task, fields)}


def edit_stamp(dataset: fo.Dataset, image_ids: list[str]) -> str:
    """A cheap fingerprint of the samples of these images: it changes whenever one of them is saved.

    One aggregation in the database (how many samples and the latest ``last_modified_at``), no sample is
    loaded. A save by the App, by ActiveLabel (a refresh of the dataset, an apply) or by a plugin moves it,
    so an unchanged stamp means that :func:`edited_images` would answer the same as before.

    Args:
        dataset: the project's dataset.
        image_ids: the images to look at (those without a sample are left out).

    Returns:
        The stamp, as text.
    """
    view = dataset.match(F("image_id").is_in(list(image_ids)))
    latest = view.max("last_modified_at")
    return f"{view.count()}:{latest.isoformat() if latest else ''}"


def sample_tags(dataset: fo.Dataset, image_ids: list[str]) -> dict[str, list[str]]:
    """Tags of the samples of these images, less the tags ActiveLabel uses itself (``excluded``, ``exclude``).

    Args:
        dataset: the project's dataset.
        image_ids: the images to look at (those without a sample are left out).

    Returns:
        The tags by image id (an empty list for a sample without tags).
    """
    view = dataset.match(F("image_id").is_in(list(image_ids)))
    pairs = zip(view.values("image_id"), view.values("tags"), strict=True)
    return {image_id: image_tags(tags or []) for image_id, tags in pairs if image_id}


def label_origins(dataset: fo.Dataset, image_ids: list[str], task: Task) -> dict[str, list[str | None]]:
    """For each label a pull reads, the project label it was written from (by its FiftyOne id), if any.

    FiftyOne keeps the id of a label that is moved, resized or given another class in the App, so the
    comparison can pair it with its project label however far it moved (``activelabel_label_refs``).

    Args:
        dataset: the project's dataset.
        image_ids: the images to look at.
        task: task of the project.

    Returns:
        By image id, one entry per label read (in the order of :func:`labels_and_notes`, ``ground_truth``
        first, then ``predictions``): the ``label_hash`` of its project label, or None for a label drawn
        in FiftyOne. Images without any known label are left out.
    """
    if task in (Task.CLASSIFICATION, Task.REGRESSION) or LABEL_REFS not in dataset.get_field_schema():
        return {}
    view = dataset.match(F("image_id").is_in(list(image_ids)))
    rows = zip(
        view.values("image_id"),
        view.values(GROUND_TRUTH),
        prediction_values(view, task),
        view.values(LABEL_REFS),
        strict=True,
    )
    out: dict[str, list[str | None]] = {}
    for image_id, value, predicted, refs in rows:
        ids: list[str] = []
        labels_and_notes(value, task, ids)
        labels_and_notes(predicted, task, ids, scored=True)
        found = [(refs or {}).get(i) for i in ids]
        if any(found):
            out[image_id] = found
    return out


def written_labels(dataset: fo.Dataset, image_ids: list[str]) -> dict[str, str]:
    """Hash of the project labels ActiveLabel last wrote into each sample (``activelabel_labels``).

    Args:
        dataset: the project's dataset.
        image_ids: the images to look at.

    Returns:
        The hash by image id (images without a sample or without a record are left out).
    """
    if WRITTEN_LABELS not in dataset.get_field_schema():
        return {}
    view = dataset.match(F("image_id").is_in(list(image_ids)))
    pairs = zip(view.values("image_id"), view.values(WRITTEN_LABELS), strict=True)
    return {image_id: value for image_id, value in pairs if value}


def fingerprints(dataset: fo.Dataset, image_ids: list[str], task: Task) -> dict[str, str]:
    """What the samples of these images show now, as a fingerprint each (see :func:`sample_fingerprint`).

    Args:
        dataset: the project's dataset.
        image_ids: the images to look at (those without a sample are left out).
        task: task of the project.

    Returns:
        The fingerprint by image id.
    """
    view = dataset.match(F("image_id").is_in(list(image_ids)))
    fields = fields_of(dataset)
    return {s["image_id"]: sample_fingerprint(s, task, fields) for s in view.iter_samples()}


def mark_applied(
    dataset: fo.Dataset,
    image_ids: list[str],
    task: Task,
    labels: dict[str, list[Label]],
    marks: dict[str, str] | None = None,
) -> int:
    """Record that FiftyOne and the project agree on these images after a session was applied.

    The samples keep their labels; their fingerprint becomes that of them, and the label hash
    that of the project labels now, so they no longer count as edited and a later change of the
    project reaches them.

    Args:
        dataset: the project's dataset.
        image_ids: the images of the applied session.
        task: task of the project.
        labels: the project labels after the apply, by image id (a missing image has none).
        marks: the fingerprint of each image when it was pulled (:func:`fingerprints`), or None. A sample
            that shows something else now was edited after the pull: the apply did not take that edit, so
            the sample is left as it is (still edited, a later pull brings it back).

    Returns:
        How many samples were updated.
    """
    view = dataset.match(F("image_id").is_in(list(image_ids)))
    fields = fields_of(dataset)
    count = 0
    for sample in view.iter_samples(autosave=True):
        mine = labels.get(sample["image_id"], [])
        shown = sample_fingerprint(sample, task, fields)
        if marks is not None and marks.get(sample["image_id"], shown) != shown:
            continue  # edited after the pull: not part of what was applied
        sample[WRITTEN] = shown
        sample[WRITTEN_LABELS] = label_hash(mine)
        sample[LABEL_REFS] = matching_refs(task, sample, mine) if task is not Task.REGRESSION else {}
        count += 1
    return count


def restore_project_labels(
    dataset: fo.Dataset, image_ids: list[str], task: Task, labels: dict[str, list[Label]]
) -> int:
    """Put the ``ground_truth`` of these images back to the project's labels (a session was discarded).

    Args:
        dataset: the project's dataset.
        image_ids: the images of the discarded session.
        task: task of the project.
        labels: the project labels, by image id (a missing image has none).

    Returns:
        How many samples were rewritten.
    """
    view = dataset.match(F("image_id").is_in(list(image_ids)))
    fields = fields_of(dataset)
    count = 0
    for sample in view.iter_samples(autosave=True):
        write_project_labels(sample, task, labels.get(sample["image_id"], []), fields)
        count += 1
    return count
