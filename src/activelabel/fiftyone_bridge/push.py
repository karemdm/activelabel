"""Writing a project to its FiftyOne dataset."""

from __future__ import annotations

from collections.abc import Callable

from activelabel.core.optional import fo
from activelabel.core.progress import ignore_progress
from activelabel.fiftyone_bridge import video as video_fiftyone
from activelabel.fiftyone_bridge.app import enable_editing, refresh_app, tidy_app
from activelabel.fiftyone_bridge.datasets import dataset_name, log
from activelabel.fiftyone_bridge.edits import EDITABLE_INFO, apply_edit
from activelabel.fiftyone_bridge.fields import (
    LABEL_FIELDS,
    REPORT_EVERY,
    TASK_INFO,
    WRITE_BATCH,
    WRITTEN,
    declare_fields,
    fields_of,
)
from activelabel.fiftyone_bridge.views import open_session_images, placement, save_views
from activelabel.images.curation_record import flagged_duplicates, load_duplicate_of
from activelabel.images.manifest import Manifest
from activelabel.images.tags import load_tags
from activelabel.labels.attributes import clean_label
from activelabel.labels.model import AnnotationSet
from activelabel.workspace.projects import Project
from activelabel.workspace.tasks_store import TaskStore


def sync_dataset(
    project: Project,
    manifest: Manifest,
    annotations: AnnotationSet | None,
    on_progress: Callable[[int, int], None] | None = None,
) -> fo.Dataset:
    """Create or refresh the persistent FiftyOne dataset of a project, in place.

    Samples are matched by ``image_id``: re-running updates them, adds new images and removes
    the samples of deleted images. Excluded images stay, tagged ``excluded``. The saved views
    ``curation - quality issues``, ``curation - excluded``, ``curation - near duplicates`` and
    one ``curation - <issue>`` per issue (spaces instead of underscores) are refreshed too, and so is
    one saved view ``task-<id>`` per task (description ``Task: <name>``); views of deleted tasks
    are removed. The frames of the stored videos are published as a video dataset too
    (:func:`publish_videos`). A new sample starts with the image tags the project keeps (``tags.json``); an
    existing one keeps the tags it has in FiftyOne. Every sample gets ``task``, ``task_name``, ``job``,
    ``position`` and, for video frames, ``video``, ``video_name``, ``frame_number`` and ``time``. The
    ``ground_truth`` of an image in an open FiftyOne annotation session that was edited in FiftyOne is not
    overwritten (the edits are not in the project yet); every other sample shows the project's labels and
    records their fingerprint.

    Args:
        project: the project (name of the dataset, task, classes).
        manifest: images, measures and issues.
        annotations: ground truth, or None when there is none yet.
        on_progress: called with ``(images handled, images in all)`` while the samples are written (the
            last call has both equal, once the views are saved); it may raise to stop the work.

    Returns:
        The dataset.
    """
    name = dataset_name(manifest.project_dir, project.id)
    dataset = fo.load_dataset(name) if fo.dataset_exists(name) else fo.Dataset(name, persistent=True)
    dataset.persistent = True
    specs = project.attribute_specs()
    reset = declare_fields(dataset, project.task, list(project.classes), specs)
    if annotations is not None and any(
        lb.attributes for items in annotations.images.values() for lb in items
    ):
        # values of a type the attribute no longer has would not fit its declared field
        images = {i: [clean_label(specs, lb) for lb in items] for i, items in annotations.images.items()}
        annotations = AnnotationSet(annotations.task, annotations.classes, images, annotations.source)
    fields = fields_of(dataset)

    records = {r.id: r for r in manifest.all()}
    # only the images flagged against the kept one: the far end of a chain is no duplicate here (#910)
    duplicate_of = flagged_duplicates(
        load_duplicate_of(manifest.project_dir), {i: r.issues for i, r in records.items()}
    )
    kept = set(duplicate_of.values())
    tasks = TaskStore(manifest.project_dir).load()
    where = placement(manifest.project_dir, tasks)
    protected = set() if reset else open_session_images(manifest.project_dir)
    if reset and len(dataset):  # a new type of ground truth: no sample holds edits of the old one
        dataset.set_values(WRITTEN, [None] * len(dataset))

    known: dict[str, str] = {}
    stale: list[str] = []
    for sample_id, image_id in zip(dataset.values("id"), dataset.values("image_id"), strict=True):
        if image_id in records and image_id not in known:
            known[image_id] = sample_id
        else:
            stale.append(sample_id)
    if stale:
        dataset.delete_samples(stale)

    total = len(records)
    handled = 0
    report = on_progress or ignore_progress
    report(0, total)
    new: list[fo.Sample] = []
    stored = load_tags(manifest.project_dir)  # a new sample starts with the tags the project keeps
    for record in records.values():
        if record.id not in known:
            sample = fo.Sample(
                filepath=str(manifest.file_path(record).resolve()), tags=stored.get(record.id, [])
            )
            apply_edit(
                sample, record, manifest, project.task, annotations, duplicate_of, kept, where, fields=fields
            )
            new.append(sample)
    for start in range(0, len(new), WRITE_BATCH):
        dataset.add_samples(new[start : start + WRITE_BATCH])
        handled += len(new[start : start + WRITE_BATCH])
        report(handled, total)
    for sample in dataset.select(list(known.values())).iter_samples(autosave=True):
        handled += 1
        if handled % REPORT_EVERY == 0:
            report(handled, total)
        apply_edit(
            sample,
            records[sample["image_id"]],
            manifest,
            project.task,
            annotations,
            duplicate_of,
            kept,
            where,
            protected=sample["image_id"] in protected,
            fields=fields,
        )

    dataset.classes = {name: list(project.classes) for name in LABEL_FIELDS}
    editable = enable_editing(dataset, project)
    dataset.info = {
        **dataset.info,
        "project_id": project.id,
        "project_name": project.name,
        EDITABLE_INFO: editable,  # the App plugin opens the image window ready to edit (Annotate mode)
        TASK_INFO: project.task.value,  # keypoints: the App plugin sends the image to ActiveLabel's editor
    }
    dataset.save()
    tidy_app(dataset)
    save_views(dataset, tasks)
    publish_videos(dataset, manifest, annotations)
    report(total, total)
    refresh_app(dataset)
    return dataset


def publish_videos(
    dataset: fo.Dataset, manifest: Manifest, annotations: AnnotationSet | None
) -> fo.Dataset | None:
    """Refresh the video dataset of the project (FiftyOne's video views, see :mod:`video_fiftyone`).

    Never raises: the image dataset is what the rest of ActiveLabel uses, so a failure is only logged.

    Args:
        dataset: the project's (image) dataset, just refreshed.
        manifest: images of the project.
        annotations: labels and pre-annotations, or None when there is none yet.

    Returns:
        The video dataset, or None when the project has no stored video or it could not be built.
    """
    try:
        labels = annotations.images if annotations else {}
        return video_fiftyone.publish(dataset, manifest.project_dir, manifest.all(), labels, LABEL_FIELDS)
    except Exception:  # noqa: BLE001 - an extra dataset: the project's own stays usable
        log.warning("Could not publish the video dataset of %s", dataset.name, exc_info=True)
        return None
