"""Show a project in the FiftyOne App: images, quality measures, issues and ground truth.

Every project has one persistent dataset. FiftyOne keeps all datasets of the machine in one
database, so the name must not repeat across workspaces: it is ``activelabel-<project id>-<random>``,
chosen once and recorded in ``<project>/fiftyone.json`` (see :func:`dataset_name`). Samples are keyed by
the image id (field ``image_id``). Segmentation polygons become ``Polylines`` with
``filled=True`` (simpler than rasterised masks, and they keep their exact shape).

Each sample also records what ActiveLabel wrote in ``ground_truth`` (``activelabel_written``: its
fingerprint; ``activelabel_labels``: the hash of the project labels it came from). A sample whose
``ground_truth`` no longer matches its fingerprint was edited in FiftyOne (see :func:`edited_images`).

Pre-annotations (labels with a score, made by a saved model) go to their own field, ``predictions`` (#701),
next to the reviewed labels in ``ground_truth``: the App shows them in another colour with their confidence,
and both fields have the same label schema, so a pre-annotation is moved, resized, relabelled or deleted
with the mouse like any label. Accepting one moves it to ``ground_truth`` (the App plugin's *Aceitar
pré-anotações*). The fingerprint covers both fields, so any of these edits counts; a pull reads
``ground_truth`` as reviewed labels and ``predictions`` as pre-annotations (score and model kept).

A regression project (#619) has no ``ground_truth`` label: each target is a float field
``ground_truth_<target>`` (see :func:`target_fields`) to sort, filter and chart the values in the App. They
are only shown: the values are edited in ActiveLabel, so the App gets no label schema for them. Its ground
truth is then ``{target: value}`` (see :func:`truth_of`), and the fingerprint and the edit detection work on
that the same way.

The project's label attributes (#702) are fields of each label (``ground_truth.detections.color``...),
declared
with their type and offered in the App's edit panel by the label schema (a checkbox, a dropdown or a text
box). A label keeps only the values that differ from the default (see :mod:`activelabel.labels.attributes`),
so an empty field in the App means the default. The App has no attributes per class: every attribute is
offered for every class, and a pull keeps only those of the label's class.
"""

from __future__ import annotations

import logging
import os
import re
import socket
import threading
import uuid
from collections.abc import Callable
from functools import partial
from pathlib import Path
from typing import Any

from activelabel import fiftyone_plugin
from activelabel.annotate import sessions
from activelabel.annotate.fo_labels import MODEL_ATTRIBUTE, labels_and_notes, labels_fingerprint
from activelabel.core.optional import ActiveFields, F, SidebarGroupDocument, fo, to_slug
from activelabel.curation import video_fiftyone
from activelabel.curation.fiftyone_workspace import save_workspace
from activelabel.curation.issues import ISSUES, NEAR_DUPLICATE, flagged_duplicates, load_duplicate_of
from activelabel.fiftyone_names import record_name, recorded_name
from activelabel.images.manifest import EXCLUDED, ImageRecord, Manifest
from activelabel.images.tags import image_tags, load_tags
from activelabel.images.video import VideoStore
from activelabel.labels.attributes import AttributeSpec, clean_label
from activelabel.labels.model import AnnotationSet, Label, image_values
from activelabel.labels.tasks import Task
from activelabel.preannotate import is_preannotation
from activelabel.sync.links import label_hash
from activelabel.workspace.projects import Project
from activelabel.workspace.tasks_store import ImageTask, TaskStore, jobs

GROUND_TRUTH = "ground_truth"
#: The field of the pre-annotations (labels with a score), next to ``ground_truth`` (#701).
PREDICTIONS = "predictions"
#: The label fields ActiveLabel writes and reads back, in the order a pull reads them.
LABEL_FIELDS = (GROUND_TRUTH, PREDICTIONS)
#: Dataset info key: True when the App can edit ``ground_truth``, so its image window opens in Annotate mode.
EDITABLE_INFO = "activelabel_editable"
#: Dataset info key: the project type; the App plugin offers "Editar no ActiveLabel" for keypoints.
TASK_INFO = "activelabel_task"
WRITTEN = "activelabel_written"  # fingerprint of the labels (both fields) ActiveLabel last wrote
WRITTEN_LABELS = "activelabel_labels"  # label_hash of the project labels it was written from
LABEL_REFS = "activelabel_label_refs"  # FiftyOne id of each label -> label_hash of the project label it shows
EXCLUDED_TAG = "excluded"
TARGETS_INFO = "activelabel_targets"  # dataset info: the float field of each target (regression projects)
ATTRIBUTES_INFO = "activelabel_attributes"  # dataset info: {attribute name: type} of the declared attributes
#: Where the labels of a field are, below the field, for each task (the attributes are declared there).
LABEL_LIST = {
    Task.CLASSIFICATION: "",
    Task.DETECTION: ".detections",
    Task.SEGMENTATION: ".polylines",
    Task.KEYPOINTS: ".keypoints",
}
VIEW_ALL_ISSUES = "curation - quality issues"
VIEW_EXCLUDED = "curation - excluded"
VIEW_DUPLICATES = "curation - near duplicates"

TASK_VIEW_PREFIX = "task-"  # saved view of a task: ``task-<id>`` (stable; the name is its description)

#: First port of the App: 5161 (not 5151: another FiftyOne program on the machine may own the default port),
#: or the one in ``ACTIVELABEL_FIFTYONE_PORT``.
APP_PORT = int(os.environ.get("ACTIVELABEL_FIFTYONE_PORT") or 5161)
PORT_TRIES = 11  # APP_PORT and the next 10 ports
#: Seconds to wait for the App to start (its server answers within FiftyOne's own 60 s, plus the first event).
LAUNCH_TIMEOUT = 120.0
#: Seconds to wait for a running App to switch dataset or view.
SWITCH_TIMEOUT = 30.0
_WRITE_BATCH = 200  # new samples written per call, so a long dataset reports progress between the calls
_REPORT_EVERY = 10  # samples between two progress reports while the existing ones are refreshed
_launched: set[int] = set()  # ports where this process started the App (its own App may be rejoined)

DATASET_PREFIX = "activelabel"  # datasets are ``<prefix>-<project id>[-<random>]``

_session: Any = None
INTERNAL_GROUP = (
    "internal (do not edit)"  # collapsed sidebar group of the fields ActiveLabel keeps for itself
)
INTERNAL_FIELDS = (
    WRITTEN,
    WRITTEN_LABELS,
    LABEL_REFS,
    "duplicate_group",
    "position",
    "task",
    "job",
    "video",
    "video_name",
    "frame_number",
)
_names_lock = threading.Lock()
_session_lock = threading.Lock()  # one launch or switch of the App at a time (light jobs run side by side)
log = logging.getLogger(__name__)


def _is_ours(name: str, project_dir: Path) -> bool:
    """Whether the dataset ``name`` holds the images of this project folder (judged by sample paths).

    Args:
        name: name of an existing FiftyOne dataset.
        project_dir: the project folder.

    Returns:
        True when its first sample lies inside the folder; False for an empty dataset.
    """
    sample = fo.load_dataset(name).first()
    if sample is None:  # empty: cannot tell whose it is, so it is left alone
        return False
    return Path(os.path.normcase(sample.filepath)).is_relative_to(os.path.normcase(project_dir.resolve()))


def _legacy_name(project_dir: Path, project_id: int) -> str | None:
    """The old shared name ``activelabel-<id>``, when a dataset of that name holds this project's images.

    Args:
        project_dir: the project folder.
        project_id: id of the project.

    Returns:
        The old name, or None.
    """
    legacy = f"{DATASET_PREFIX}-{project_id}"
    return legacy if fo.dataset_exists(legacy) and _is_ours(legacy, project_dir) else None


def dataset_name(project_dir: Path, project_id: int) -> str:
    """Name of the FiftyOne dataset of a project, chosen once and recorded in the project folder.

    FiftyOne has one database per machine, so two workspaces (or a test server and the real one) must
    not share the name ``activelabel-<id>``. A new project gets ``activelabel-<id>-<8 random hex>``.
    A dataset created by earlier versions under the plain name is kept under that name (renaming it
    would break open FiftyOne App tabs and edit sessions) when its samples point into this project
    folder; one that holds another workspace's images is never adopted.

    Args:
        project_dir: the project folder.
        project_id: id of the project.

    Returns:
        The dataset name.
    """
    with _names_lock:
        name = recorded_name(project_dir)
        if name is None:
            name = (
                _legacy_name(project_dir, project_id)
                or f"{DATASET_PREFIX}-{project_id}-{uuid.uuid4().hex[:8]}"
            )
            record_name(project_dir, name)
        return name


def existing_dataset(project_dir: Path, project_id: int) -> fo.Dataset | None:
    """The project's dataset, or None when it was never created.

    Args:
        project_dir: the project folder.
        project_id: id of the project.

    Returns:
        The dataset, or None.
    """
    name = dataset_name(project_dir, project_id)
    return fo.load_dataset(name) if fo.dataset_exists(name) else None


def delete_dataset(project_dir: Path, project_id: int, recorded: str | None) -> bool:
    """Delete the dataset of a project that is being deleted (``project_dir`` need not exist any more).

    Only a dataset recorded for the project, or the old plain name when it holds this project's
    images, is deleted, with its video dataset (:mod:`activelabel.curation.video_fiftyone`). Never raises:
    a failure is logged, the project is gone anyway.

    Args:
        project_dir: the folder the project had.
        project_id: its id.
        recorded: :func:`~activelabel.fiftyone_names.recorded_name` read before the folder was removed.

    Returns:
        Whether a dataset was deleted.
    """
    try:
        name = recorded or _legacy_name(project_dir, project_id)
        if name and fo.dataset_exists(video_fiftyone.video_dataset_name(name)):
            fo.delete_dataset(video_fiftyone.video_dataset_name(name))
        if name and fo.dataset_exists(name):
            fo.delete_dataset(name)
            return True
    except Exception:  # noqa: BLE001 - best effort: the project is already deleted
        log.warning("Could not delete the FiftyOne dataset of project %s", project_id, exc_info=True)
    return False


def target_fields(targets: list[str]) -> dict[str, str]:
    """The float field of each target of a regression project: ``ground_truth_<target>``.

    The target name is lower-cased and every run of characters that are not letters or digits becomes
    ``_``; a name that repeats gets ``_2``, ``_3``...

    Args:
        targets: the targets of the project (its ``classes``), in order.

    Returns:
        ``{target: field name}``.
    """
    out: dict[str, str] = {}
    for target in targets:
        slug = re.sub(r"\W+", "_", target.strip().casefold()).strip("_") or "target"
        name, n = f"{GROUND_TRUTH}_{slug}", 1
        while name in out.values():
            n += 1
            name = f"{GROUND_TRUTH}_{slug}_{n}"
        out[target] = name
    return out


def fields_of(dataset: fo.Dataset) -> dict[str, str]:
    """The float field of each target, as the dataset records it (empty unless it is a regression project).

    Args:
        dataset: the project's dataset.

    Returns:
        ``{target: field name}``.
    """
    found = (dataset.info or {}).get(TARGETS_INFO)
    return {str(k): str(v) for k, v in found.items()} if isinstance(found, dict) else {}


def truth_of(sample: fo.Sample, task: Task, fields: dict[str, str]) -> Any:
    """The ground truth a sample shows: its ``ground_truth``, or ``{target: value}`` for regression.

    Args:
        sample: the sample.
        task: task of the project.
        fields: the float field of each target (:func:`fields_of`); used by regression projects.

    Returns:
        The FiftyOne label (or None), or for regression the value of each target whose field has one.
    """
    if task is not Task.REGRESSION:
        return sample[GROUND_TRUTH] if sample.has_field(GROUND_TRUTH) else None
    values = {t: sample[f] for t, f in fields.items() if sample.has_field(f)}
    return {t: v for t, v in values.items() if v is not None}


def predictions_of(sample: fo.Sample, task: Task) -> Any:
    """The pre-annotations a sample shows (its ``predictions``).

    Args:
        sample: the sample.
        task: task of the project (a regression project has no pre-annotations).

    Returns:
        The FiftyOne label, or None.
    """
    if task is Task.REGRESSION or not sample.has_field(PREDICTIONS):
        return None
    return sample[PREDICTIONS]


def prediction_values(view: Any, task: Task) -> list[Any]:
    """:func:`predictions_of` of every sample of a view, in the order of ``view.values("image_id")``.

    Args:
        view: a view (or the dataset).
        task: task of the project.

    Returns:
        One value (or None) per sample.
    """
    if task is Task.REGRESSION or PREDICTIONS not in view.get_field_schema():
        return [None] * len(view.values("image_id"))
    return list(view.values(PREDICTIONS))


def sample_fingerprint(sample: fo.Sample, task: Task, fields: dict[str, str]) -> str:
    """Fingerprint of the labels a sample shows: its ground truth and, when it has any, its pre-annotations.

    See :func:`activelabel.annotate.fo_labels.labels_fingerprint`.

    Args:
        sample: the sample.
        task: task of the project.
        fields: the float field of each target (regression projects).

    Returns:
        The SHA-256 digest, as 64 hex characters.
    """
    return labels_fingerprint(truth_of(sample, task, fields), predictions_of(sample, task), task)


def truth_values(view: Any, task: Task, fields: dict[str, str]) -> list[Any]:
    """:func:`truth_of` of every sample of a view, in the order of ``view.values("image_id")``.

    Args:
        view: a view (or the dataset).
        task: task of the project.
        fields: the float field of each target (regression projects).

    Returns:
        One ground truth per sample.
    """
    if task is not Task.REGRESSION:
        return list(view.values(GROUND_TRUTH))
    count = len(view.values("image_id"))
    schema = view.get_field_schema()
    columns = {t: view.values(f) for t, f in fields.items() if f in schema}
    return [{t: col[i] for t, col in columns.items() if col[i] is not None} for i in range(count)]


def _split(labels: list[Label]) -> tuple[list[Label], list[Label]]:
    """The reviewed labels of an image and its pre-annotations, each in their order.

    Args:
        labels: the project labels of the image.

    Returns:
        ``(reviewed, pre-annotations)``.
    """
    return [lb for lb in labels if not is_preannotation(lb)], [lb for lb in labels if is_preannotation(lb)]


def _write_truth(sample: fo.Sample, task: Task, labels: list[Label], fields: dict[str, str]) -> None:
    """Write the project labels of one image into its sample.

    Reviewed labels go to ``ground_truth``, pre-annotations to ``predictions``; a regression project writes
    the target fields.

    Args:
        sample: the sample.
        task: task of the project.
        labels: the internal labels of the image.
        fields: the float field of each target (regression projects).
    """
    if task is not Task.REGRESSION:
        reviewed, predicted = _split(labels)
        sample[GROUND_TRUTH] = _ground_truth(task, reviewed)
        sample[PREDICTIONS] = _ground_truth(task, predicted)
        return
    values, _ = image_values(labels)  # a predicted value waiting for review is not ground truth (#712)
    for target, name in fields.items():
        found = values.get(target)
        sample[name] = None if found is None else float(found)


def _label_type(task: Task) -> type:
    """FiftyOne label class used for the ground truth of a task (regression has none, see the module).

    Args:
        task: task of the project, other than regression.

    Returns:
        ``Classification``, ``Detections``, ``Polylines`` or ``Keypoints``.
    """
    return {
        Task.CLASSIFICATION: fo.Classification,
        Task.DETECTION: fo.Detections,
        Task.SEGMENTATION: fo.Polylines,
        Task.KEYPOINTS: fo.Keypoints,
    }[task]


def _declare_fields(
    dataset: fo.Dataset,
    task: Task,
    targets: list[str] | None = None,
    attributes: list[AttributeSpec] | None = None,
) -> bool:
    """Make sure every field exists with the right type (also when there are no samples).

    Args:
        dataset: the project's dataset.
        task: task of the project (decides the type of ``ground_truth`` and ``predictions``; a field of
            another type is dropped).
        targets: the targets of a regression project: one float field each (:func:`target_fields`),
            recorded in the dataset info; the fields of targets it no longer has are dropped.
        attributes: the label attributes of the project (see :func:`_declare_attributes`).

    Returns:
        Whether ground truth was dropped (the task of the project changed, or a target field went away):
        no sample holds edits now.
    """
    scalars: dict[str, Any] = {
        "image_id": fo.StringField,
        "name": fo.StringField,
        "status": fo.StringField,
        "brightness": fo.FloatField,
        "contrast": fo.FloatField,
        "sharpness": fo.FloatField,
        "duplicate_of": fo.StringField,
        "duplicate_group": fo.StringField,
        "task_name": fo.StringField,
        "video": fo.StringField,
        "video_name": fo.StringField,
        "task": fo.IntField,
        "job": fo.IntField,
        "position": fo.IntField,
        "frame_number": fo.IntField,
        "time": fo.FloatField,
        WRITTEN: fo.StringField,
        WRITTEN_LABELS: fo.StringField,
    }
    for name, kind in scalars.items():
        dataset.add_sample_field(name, kind)
    dataset.add_sample_field(LABEL_REFS, fo.DictField)
    dataset.add_sample_field("image_size", fo.ListField, subfield=fo.IntField)
    dataset.add_sample_field("quality_issues", fo.ListField, subfield=fo.StringField)
    fields = target_fields(list(targets or [])) if task is Task.REGRESSION else {}
    dropped = False
    schema = dataset.get_field_schema()
    for name in set(fields_of(dataset).values()) - set(fields.values()):
        if name in schema:
            dataset.delete_sample_field(name)
            dropped = True
    for name in fields.values():
        dataset.add_sample_field(name, fo.FloatField)
    dataset.info = {**(dataset.info or {}), TARGETS_INFO: fields}
    if task is Task.REGRESSION:
        for name in LABEL_FIELDS:
            if name in schema:  # the project was of another type
                dataset.delete_sample_field(name)
                dropped = True
        return dropped
    wanted = _label_type(task)
    for name in LABEL_FIELDS:
        if name in dataset.get_field_schema():
            current = dataset.get_field(name)
            if getattr(current, "document_type", None) is not wanted:  # the task of the project changed
                dataset.delete_sample_field(name)
                dropped = True
        dataset.add_sample_field(name, fo.EmbeddedDocumentField, embedded_doc_type=wanted)
    _declare_attributes(dataset, task, list(attributes or []))
    return dropped


_ATTRIBUTE_FIELDS = {
    "text": "StringField",
    "choice": "StringField",
    "number": "FloatField",
    "bool": "BooleanField",
}


def _declare_attributes(dataset: fo.Dataset, task: Task, attributes: list[AttributeSpec]) -> None:
    """Declare the label attributes of the project on the labels of both label fields, with their type.

    An attribute declared before with another type, or that the project no longer has, is dropped first (its
    values go with it: the project's own values are written again right after). The declared ones are
    recorded in the dataset info (:data:`ATTRIBUTES_INFO`).

    Args:
        dataset: the project's dataset (its label fields already have the task's type).
        task: task of the project, other than regression.
        attributes: the label attributes of the project.
    """
    wanted = {a.name: a.type for a in attributes}
    before = dict((dataset.info or {}).get(ATTRIBUTES_INFO) or {})
    for field_name in LABEL_FIELDS:
        prefix = f"{field_name}{LABEL_LIST[task]}"
        for name, kind in before.items():
            if wanted.get(name) != kind and dataset.has_field(f"{prefix}.{name}"):
                dataset.delete_sample_field(f"{prefix}.{name}")
        for name, kind in wanted.items():
            if not dataset.has_field(f"{prefix}.{name}"):
                dataset.add_sample_field(f"{prefix}.{name}", getattr(fo, _ATTRIBUTE_FIELDS[kind]))
    dataset.info = {**(dataset.info or {}), ATTRIBUTES_INFO: wanted}


def _visibility(point: list[float]) -> int:
    """Visibility of a keypoint: its third value, or 2 (visible) for a point written as ``[x, y]``.

    Args:
        point: the keypoint ``[x, y]`` or ``[x, y, visibility]``.

    Returns:
        The visibility (0 not labelled, 1 occluded, 2 visible).
    """
    return int(point[2]) if len(point) > 2 else 2


def _values(label: Label) -> dict[str, Any]:
    """The attribute values of a label, as fields of its FiftyOne label (#702).

    Args:
        label: the internal label.

    Returns:
        ``{attribute name: value}`` of the values the label keeps (empty when it has none).
    """
    return dict(label.attributes or {})


def _made_by(label: Label) -> dict[str, str]:
    """The extra attribute of a pre-annotation's FiftyOne label: the saved model that made it.

    Args:
        label: the internal label.

    Returns:
        ``{MODEL_ATTRIBUTE: model}``, or an empty dict for a label without a model.
    """
    return {MODEL_ATTRIBUTE: label.model} if label.model else {}


def _ground_truth(task: Task, labels: list[Label]) -> Any:
    """FiftyOne label of one image for the task (None when it has no labels).

    A label's ``score`` becomes the ``confidence``, its ``model`` the attribute :data:`MODEL_ATTRIBUTE` and
    each
    of its attribute values a field of the same name.

    Args:
        task: task of the project.
        labels: the internal labels of the image.

    Returns:
        The FiftyOne label of the task's type, or None when ``labels`` is empty.
    """
    if not labels:
        return None
    if task is Task.CLASSIFICATION:
        return fo.Classification(
            label=labels[0].label,
            confidence=labels[0].score,
            tags=list(labels[0].tags or []),
            **_values(labels[0]),
            **_made_by(labels[0]),
        )
    if task is Task.DETECTION:
        return fo.Detections(
            detections=[
                fo.Detection(
                    label=lb.label,
                    bounding_box=lb.bbox,
                    index=lb.track,
                    confidence=lb.score,
                    tags=list(lb.tags or []),
                    **_values(lb),
                    **_made_by(lb),
                )
                for lb in labels
                if lb.bbox
            ]
        )
    if task is Task.SEGMENTATION:
        polylines = [
            fo.Polyline(
                label=lb.label,
                points=[[tuple(p) for p in ring] for ring in lb.polygons],
                closed=True,
                filled=True,
                index=lb.track,
                confidence=lb.score,  # a prediction's score: the evaluation of polygons needs it (#611)
                tags=list(lb.tags or []),
                **_values(lb),
                **_made_by(lb),
            )
            for lb in labels
            if lb.polygons
        ]
        return fo.Polylines(polylines=polylines)
    return fo.Keypoints(
        keypoints=[
            fo.Keypoint(
                label=lb.label,
                index=lb.track,
                # FiftyOne keeps one confidence per point: the label's score for each of them
                confidence=None if lb.score is None else [lb.score] * len(lb.keypoints),
                tags=list(lb.tags or []),
                points=[
                    (p[0], p[1]) if _visibility(p) > 0 else (float("nan"), float("nan")) for p in lb.keypoints
                ],
                # FiftyOne has no visibility nor box for keypoints: kept aside so an edit does not lose them
                visibility=[_visibility(p) for p in lb.keypoints],
                box=list(lb.bbox) if lb.bbox else None,
                **_values(lb),
                **_made_by(lb),
            )
            for lb in labels
            if lb.keypoints
        ]
    )


def fo_label(task: Task, labels: list[Label]) -> Any:
    """FiftyOne label of one image for the task, as the ground truth is written (also for predictions).

    Args:
        task: task of the project.
        labels: the internal labels of the image (a ``score`` becomes the ``confidence``).

    Returns:
        The FiftyOne label of the task's type, or None when ``labels`` is empty.
    """
    return _ground_truth(task, labels)


def _label_refs(task: Task, labels: list[Label], value: Any) -> dict[str, str]:
    """Which project label each FiftyOne label of a value just written from ``labels`` shows.

    Args:
        task: task of the project.
        labels: the project labels the value was written from (:func:`_ground_truth`).
        value: the ``ground_truth`` or ``predictions`` written.

    Returns:
        ``{FiftyOne label id: label_hash([project label])}``; empty for classification or no labels.
    """
    if value is None or task is Task.CLASSIFICATION:
        return {}
    items, shape = {
        Task.DETECTION: (getattr(value, "detections", None), "bbox"),
        Task.SEGMENTATION: (getattr(value, "polylines", None), "polygons"),
        Task.KEYPOINTS: (getattr(value, "keypoints", None), "keypoints"),
    }[task]
    written = [lb for lb in labels if getattr(lb, shape)]
    return {str(item.id): label_hash([lb]) for item, lb in zip(items or [], written, strict=False)}


def _matching_refs(task: Task, sample: fo.Sample, labels: list[Label]) -> dict[str, str]:
    """Which project label each FiftyOne label shows, when the project took them from FiftyOne (an apply).

    Args:
        task: task of the project.
        sample: the sample (its ``ground_truth`` and ``predictions``).
        labels: the project labels now.

    Returns:
        ``{FiftyOne label id: label_hash}`` for the FiftyOne labels read exactly as one of ``labels``.
    """
    ids: list[str] = []
    read, _ = labels_and_notes(sample[GROUND_TRUTH], task, ids)
    more, _ = labels_and_notes(predictions_of(sample, task), task, ids, scored=True)
    hashes = {label_hash([lb]) for lb in labels}
    pairs = ((i, label_hash([lb])) for i, lb in zip(ids, [*read, *more], strict=False))
    return {i: h for i, h in pairs if i and h in hashes}


def _write_project_labels(
    sample: fo.Sample, task: Task, labels: list[Label], fields: dict[str, str] | None = None
) -> None:
    """Write the project labels of one image into its sample, with their fingerprint, hash and references.

    Reviewed labels go to ``ground_truth`` and pre-annotations to ``predictions`` (see :func:`_write_truth`).

    Args:
        sample: the sample (saved by the caller).
        task: task of the project.
        labels: the project labels of the image.
        fields: the float field of each target (regression projects).
    """
    fields = fields or {}
    _write_truth(sample, task, labels, fields)
    sample[WRITTEN] = sample_fingerprint(sample, task, fields)
    sample[WRITTEN_LABELS] = label_hash(labels)
    if task is not Task.REGRESSION:  # regression values have no label ids
        reviewed, predicted = _split(labels)
        sample[LABEL_REFS] = {
            **_label_refs(task, reviewed, sample[GROUND_TRUTH]),
            **_label_refs(task, predicted, sample[PREDICTIONS]),
        }


def _apply(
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
            :func:`activelabel.curation.issues.flagged_duplicates`).
        kept: ids of the images that others duplicate.
        where: placement (task, job, position, video name) by image id, see :func:`_placement`.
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
    _write_project_labels(sample, task, annotations.images.get(record.id, []) if annotations else [], fields)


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


def mark_applied(
    dataset: fo.Dataset, image_ids: list[str], task: Task, labels: dict[str, list[Label]]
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

    Returns:
        How many samples were updated.
    """
    view = dataset.match(F("image_id").is_in(list(image_ids)))
    fields = fields_of(dataset)
    count = 0
    for sample in view.iter_samples(autosave=True):
        mine = labels.get(sample["image_id"], [])
        sample[WRITTEN] = sample_fingerprint(sample, task, fields)
        sample[WRITTEN_LABELS] = label_hash(mine)
        sample[LABEL_REFS] = _matching_refs(task, sample, mine) if task is not Task.REGRESSION else {}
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
        _write_project_labels(sample, task, labels.get(sample["image_id"], []), fields)
        count += 1
    return count


def show_project_labels(dataset: fo.Dataset, image_id: str, task: Task, labels: list[Label]) -> bool:
    """Write the project labels of one image into its sample (they were edited in ActiveLabel).

    A sample that holds edits made in FiftyOne and not brought back yet (:func:`is_edited`) is left as it
    is: those edits and the project's are then both seen by the next comparison of an edit session.

    Args:
        dataset: the project's dataset.
        image_id: the image edited.
        task: task of the project.
        labels: the labels of the image in the project now.

    Returns:
        Whether the sample was rewritten (False also when the image has no sample).
    """
    found = list(dataset.match(F("image_id") == image_id).limit(1))
    sample = found[0] if found else None
    fields = fields_of(dataset)
    if sample is None or is_edited(sample, task, fields):
        return False
    _write_project_labels(sample, task, labels, fields)
    sample.save()
    return True


def _placement(project_dir: Any, tasks: list[ImageTask]) -> dict[str, dict[str, Any]]:
    """Task, job, position and video name of every image that is in a task.

    Args:
        project_dir: the project folder (to read the video names).
        tasks: the tasks of the project.

    Returns:
        ``{image_id: {task, task_name, job, position, video_name}}``.
    """
    try:
        names = {v.id: v.name for v in VideoStore(project_dir).list()}
    except Exception:  # noqa: BLE001 - no video store: the names stay empty
        names = {}
    out: dict[str, dict[str, Any]] = {}
    for task in tasks:
        job_of = {i: j.n for j in jobs(task) for i in j.image_ids}
        for position, image_id in enumerate(task.images, 1):
            out[image_id] = {
                "task": task.id,
                "task_name": task.name,
                "job": job_of.get(image_id),
                "position": position,
                "video_name": names.get(str((task.source or {}).get("video", ""))),
            }
    return out


def task_view_name(task_id: int) -> str:
    """Saved view name of a task (based on the id, so a rename does not change the URL).

    Args:
        task_id: id of the task.

    Returns:
        ``task-<id>``.
    """
    return f"{TASK_VIEW_PREFIX}{task_id}"


def task_view(dataset: fo.Dataset, task_id: int, job: int | None = None, *, video: bool | None = None) -> Any:
    """View of a task (or one of its jobs), in task order; frames of a video task grouped by video.

    Args:
        dataset: the project's dataset.
        task_id: id of the task.
        job: job number to keep only that job, or None for the whole task.
        video: whether the task is made from video; by default it is detected from the samples.

    Returns:
        The view.
    """
    view = dataset.match(F("task") == task_id)
    if job is not None:
        view = view.match(F("job") == job)
    if video is None:
        video = len(view.match(F("video") != None)) > 0  # noqa: E711
    if video:
        return view.group_by("video", order_by="frame_number")
    return view.sort_by("position")


def _save_views(dataset: fo.Dataset, tasks: list[ImageTask]) -> None:
    """Save the curation views and one view per task, and delete the views of deleted tasks.

    Args:
        dataset: the project's dataset.
        tasks: the tasks of the project.
    """
    views: dict[str, fo.DatasetView] = {
        VIEW_ALL_ISSUES: dataset.match(F("quality_issues").length() > 0),
        VIEW_EXCLUDED: dataset.match_tags(EXCLUDED_TAG),
        VIEW_DUPLICATES: dataset.match(F("duplicate_group") != None).sort_by("duplicate_group"),  # noqa: E711
    }
    for issue in ISSUES:
        if issue != NEAR_DUPLICATE:
            views[f"curation - {issue.replace('_', ' ')}"] = dataset.match(
                F("quality_issues").contains(issue)
            )
    for name, view in views.items():
        dataset.save_view(name, view, overwrite=True)
    wanted: set[str] = set()
    for task in tasks:
        name = task_view_name(task.id)
        wanted.add(name)
        view = task_view(dataset, task.id, video=bool((task.source or {}).get("video")))
        dataset.save_view(name, view, description=f"Task: {task.name}", overwrite=True)
    for old in dataset.list_saved_views():
        if old.startswith(TASK_VIEW_PREFIX) and old not in wanted:  # task deleted
            dataset.delete_saved_view(old)


def open_session_images(project_dir: Any) -> set[str]:
    """Images of open FiftyOne annotation sessions: an edited ``ground_truth`` of theirs is left as it is.

    Args:
        project_dir: the project folder.

    Returns:
        The image ids.
    """
    return sessions.protected_images(project_dir)


def _no_report(done: int, total: int) -> None:
    """Progress reporter that ignores what it is told (no one is watching).

    Args:
        done: items handled so far.
        total: items in all.
    """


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
    reset = _declare_fields(dataset, project.task, list(project.classes), specs)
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
    where = _placement(manifest.project_dir, tasks)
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
    report = on_progress or _no_report
    report(0, total)
    new: list[fo.Sample] = []
    stored = load_tags(manifest.project_dir)  # a new sample starts with the tags the project keeps
    for record in records.values():
        if record.id not in known:
            sample = fo.Sample(
                filepath=str(manifest.file_path(record).resolve()), tags=stored.get(record.id, [])
            )
            _apply(
                sample, record, manifest, project.task, annotations, duplicate_of, kept, where, fields=fields
            )
            new.append(sample)
    for start in range(0, len(new), _WRITE_BATCH):
        dataset.add_samples(new[start : start + _WRITE_BATCH])
        handled += len(new[start : start + _WRITE_BATCH])
        report(handled, total)
    for sample in dataset.select(list(known.values())).iter_samples(autosave=True):
        handled += 1
        if handled % _REPORT_EVERY == 0:
            report(handled, total)
        _apply(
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
    _save_views(dataset, tasks)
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


#: Label attributes FiftyOne puts in a generated schema that a person never edits by hand. They are left
#: out, so the App's edit panel shows only the class (and, for polygons, closed/filled); the values stay on
#: the labels.
HIDDEN_ATTRIBUTES = frozenset({"attributes", "confidence", "index", "mask_path", MODEL_ATTRIBUTE})


def _without_noise(attributes: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The attributes of a generated label schema without :data:`HIDDEN_ATTRIBUTES`.

    Args:
        attributes: the ``attributes`` of the generated label schema.

    Returns:
        A copy without the attributes a person does not edit.
    """
    return [a for a in attributes if a.get("name") not in HIDDEN_ATTRIBUTES]


def _closed_and_filled(attributes: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The attributes of a polyline schema with ``closed`` and ``filled`` defaulting to True.

    The App gives a polyline it creates the defaults of the label schema over its own
    ``closed=False, filled=False``, so a polygon drawn there is closed and filled like the ones sent.

    Args:
        attributes: the ``attributes`` of the generated label schema.

    Returns:
        A copy in which ``closed`` and ``filled`` have ``default: True``.
    """
    return [{**a, "default": True} if a.get("name") in ("closed", "filled") else a for a in attributes]


def attribute_schema(spec: AttributeSpec) -> dict[str, Any]:
    """How the App's edit panel offers one label attribute of the project (#702).

    Args:
        spec: the attribute.

    Returns:
        A checkbox (bool), a dropdown of the options (choice) or a text box (text, and number as a float),
        with
        the attribute's default.
    """
    if spec.type == "bool":
        return {"name": spec.name, "type": "bool", "component": "checkbox", "default": bool(spec.default)}
    if spec.type == "number":
        return {"name": spec.name, "type": "float", "component": "text", "default": float(spec.default)}
    if spec.type == "choice":
        return {
            "name": spec.name,
            "type": "str",
            "component": "dropdown",
            "values": list(spec.options),
            "default": str(spec.default),
        }
    return {"name": spec.name, "type": "str", "component": "text", "default": str(spec.default)}


def _with_attributes(attributes: list[dict[str, Any]], specs: list[AttributeSpec]) -> list[dict[str, Any]]:
    """The attributes of a label schema with the project's attributes as :func:`attribute_schema` gives them.

    Args:
        attributes: the attributes of the label schema so far.
        specs: the label attributes of the project.

    Returns:
        ``attributes`` without the generated entries of the project's attributes, then one entry per
        attribute.
    """
    mine = {s.name for s in specs}
    return [a for a in attributes if a.get("name") not in mine] + [attribute_schema(s) for s in specs]


def enable_editing(dataset: fo.Dataset, project: Project) -> bool:
    """Let the App's *Annotate* mode edit ``ground_truth`` and ``predictions``, with the project's classes.

    Both fields get the same label schema, so a pre-annotation is edited with the mouse like a reviewed label
    (#701).

    The FiftyOne App (1.22) only edits a field that has an active *label schema*; without one its Annotate
    tab only offers to "Add schema". For polygons the schema also makes a new polyline closed and filled
    (the App's own default is an open, unfilled line). The project's label attributes are offered for every
    class (:func:`attribute_schema`; the App has no attributes per class). The App can edit classifications,
    boxes and polygons of images, not keypoints: a keypoints project gets no schema (its labels are shown,
    not edited, in FiftyOne), and nor does a regression project (its values are edited in ActiveLabel; the
    float fields only show them).

    Args:
        dataset: the project's dataset (with its samples, so its media type is known).
        project: the project (task and classes).

    Returns:
        Whether ``ground_truth`` can be edited in the App.
    """
    if project.task in (Task.KEYPOINTS, Task.REGRESSION) or dataset.media_type != "image":
        return False
    try:
        for name in LABEL_FIELDS:
            schema = dict(dataset.generate_label_schemas(name, scan_samples=False))
            if project.classes:
                schema.update(classes=list(project.classes), component="dropdown")
            schema["attributes"] = _without_noise(schema.get("attributes", []))
            if project.task is Task.SEGMENTATION:
                schema["attributes"] = _closed_and_filled(schema.get("attributes", []))
            schema["attributes"] = _with_attributes(schema["attributes"], project.attribute_specs())
            dataset.update_label_schema(name, schema)
        missing = [name for name in LABEL_FIELDS if name not in dataset.active_label_schemas]
        if missing:
            dataset.active_label_schemas = [*dataset.active_label_schemas, *missing]
    except Exception:  # noqa: BLE001 - FiftyOne refused the schema: the labels can still be seen
        log.warning("Could not enable editing of the labels in the FiftyOne App", exc_info=True)
        return False
    return True


def tidy_app(dataset: fo.Dataset) -> None:
    """Make the App show only the labels and keep the fields ActiveLabel uses itself out of the way.

    Only ``ground_truth`` and ``predictions`` are drawn on an image (the others can be turned on in the
    sidebar), and the internal
    fields (:data:`INTERNAL_FIELDS`) go to a collapsed sidebar group at the bottom. Nothing is saved when
    the dataset already looks like this.

    Args:
        dataset: the project's dataset.
    """
    try:
        visible = list(LABEL_FIELDS)
        current = dataset.app_config.active_fields
        changed = False
        if current is None or list(current.paths or []) != visible or current.exclude:
            dataset.app_config.active_fields = ActiveFields(paths=visible, exclude=False)
            changed = True
        groups = fo.DatasetAppConfig.default_sidebar_groups(dataset)
        internal: list[str] = []
        for group in groups:
            internal += [p for p in group.paths if p in INTERNAL_FIELDS]
            group.paths = [p for p in group.paths if p not in INTERNAL_FIELDS]
        if internal:
            groups.append(SidebarGroupDocument(name=INTERNAL_GROUP, paths=internal, expanded=False))
        wanted = [(g.name, list(g.paths), g.expanded) for g in groups]
        have = [(g.name, list(g.paths), g.expanded) for g in (dataset.app_config.sidebar_groups or [])]
        if wanted != have:
            dataset.app_config.sidebar_groups = groups
            changed = True
        if changed:
            dataset.save()
    except Exception:  # noqa: BLE001 - only the look of the App: the labels can still be seen and edited
        log.warning("Could not tidy the FiftyOne App for this dataset", exc_info=True)


def resolve_view(dataset: fo.Dataset, requested: str | None) -> str | None:
    """Saved view to open for a request.

    Accepts a saved view name, an issue name (``blurry``, ``near_duplicate``, with or without the
    ``curation - `` prefix) or None. Unknown names fall back to the view of all issues.

    Args:
        dataset: the project's dataset.
        requested: the name asked for, or None.

    Returns:
        The saved view name, or None when nothing was requested or no fallback view exists.
    """
    if not requested:
        return None
    saved = set(dataset.list_saved_views())
    if re.fullmatch(rf"{TASK_VIEW_PREFIX}\d+", requested) and requested in saved:
        return requested
    if requested in saved:
        return requested
    issue = requested.removeprefix("curation - ").strip()
    candidates = [VIEW_DUPLICATES] if issue == NEAR_DUPLICATE else [f"curation - {issue.replace('_', ' ')}"]
    for name in candidates:
        if name in saved:
            return name
    return VIEW_ALL_ISSUES if VIEW_ALL_ISSUES in saved else None


def _slug(dataset: fo.Dataset, view: str) -> str:
    """URL slug of a saved view (FiftyOne's own slug of its name when it is not listed).

    Args:
        dataset: the project's dataset.
        view: name of the saved view.

    Returns:
        The slug.
    """
    for info in dataset.list_saved_views(info=True):
        data = info if isinstance(info, dict) else info.to_dict()
        if data.get("name") == view and data.get("slug"):
            return str(data["slug"])
    return str(to_slug(view))


def app_url(dataset: fo.Dataset, view: str | None, port: int) -> str:
    """URL that opens the dataset (and saved view) directly, whichever server answers on the port.

    Args:
        dataset: the project's dataset.
        view: name of the saved view to open, or None for the whole dataset.
        port: port of the App.

    Returns:
        The URL (on ``http://localhost:<port>``).
    """
    url = f"http://localhost:{port}/datasets/{dataset.name}"
    return f"{url}?view={_slug(dataset, view)}" if view else url


def with_sample(url: str, sample_id: str) -> str:
    """The App address that opens one sample in the image window.

    Args:
        url: an address from :func:`app_url`.
        sample_id: the FiftyOne id of the sample.

    Returns:
        ``url`` with ``id=<sample_id>`` added to its query.
    """
    return f"{url}{'&' if '?' in url else '?'}id={sample_id}"


def show_sample(sample_id: str) -> bool:
    """Make the running App of ours open one sample in its image window (best effort, #807).

    The ``id`` in the address (:func:`with_sample`) is not enough when the App was just started: its first
    state, sent to the page as it connects, has no sample and the page drops the ``id``, so the person had to
    click the image in the grid. Setting the session's sample makes that state carry it.

    Args:
        sample_id: the FiftyOne id of the sample.

    Returns:
        Whether a session of ours was told to show it.
    """
    session = _session
    if session is None:
        return False
    try:
        within(SWITCH_TIMEOUT, partial(setattr, session, "sample_id", sample_id), "opening the image")
    except RuntimeError:  # no page connected yet: the state keeps the sample, sent when the page connects
        return True
    except Exception:  # noqa: BLE001 - the link still carries the id: the App opens on the grid at worst
        log.warning("The FiftyOne App could not open the image", exc_info=True)
        return False
    return True


class AppTimeout(OSError):
    """The FiftyOne App did not answer in time (its server is stuck or belongs to another program)."""


class _Call:
    """A call run in a thread of its own, so the caller can stop waiting for it (see :func:`within`)."""

    def __init__(self, action: Callable[[], Any]) -> None:
        """Remember the call.

        Args:
            action: the function to call, without arguments.
        """
        self.action = action
        self.result: Any = None
        self.error: BaseException | None = None

    def __call__(self) -> None:
        """Run the call and keep its result or its exception."""
        try:
            self.result = self.action()
        except BaseException as exc:  # noqa: BLE001 - handed back to the caller by within()
            self.error = exc


def within(seconds: float, action: Callable[[], Any], what: str) -> Any:
    """Call ``action`` but wait at most ``seconds`` for it (#525).

    FiftyOne's App session sends its events with ``requests`` and no time limit: a server that accepts the
    connection and never answers blocks the caller for ever. Here the call runs in a daemon thread; when it
    is late it is left behind (it ends with the process) and :class:`AppTimeout` is raised.

    Args:
        seconds: how long to wait.
        action: the function to call, without arguments.
        what: what the call does, for the message.

    Returns:
        What ``action`` returned.

    Raises:
        AppTimeout: the call did not end in time.
        BaseException: whatever ``action`` raised.
    """
    call = _Call(action)
    thread = threading.Thread(target=call, name="activelabel-fiftyone-app", daemon=True)
    thread.start()
    thread.join(seconds)
    if thread.is_alive():
        raise AppTimeout(f"The FiftyOne App did not answer within {seconds:.0f} s ({what}). Try again.")
    if call.error is not None:
        raise call.error
    return call.result


def _switch(session: Any, dataset: Any, target: Any, change_view: bool) -> None:
    """Show another dataset (and view) in a running App session.

    Args:
        session: the FiftyOne session.
        dataset: the dataset to show.
        target: the view to show (the dataset itself for the whole dataset).
        change_view: whether to set the view too.
    """
    session.dataset = dataset
    if change_view:
        session.view = target


def _app_port(session: Any) -> int:
    """The port a FiftyOne session's App listens on.

    Args:
        session: the FiftyOne session (its port is ``server_port``; older versions called it ``port``).

    Returns:
        The port number.
    """
    return int(getattr(session, "server_port", None) or session.port)


def _drop_session(session: Any) -> None:
    """Close a session that failed or hung, without waiting for it.

    Args:
        session: the FiftyOne session.
    """
    try:
        within(5.0, session.close, "closing the App")
    except Exception:  # noqa: BLE001 - it is dropped anyway
        log.warning("The FiftyOne App session could not be closed; it is left behind")


def launch_app(
    dataset: fo.Dataset,
    view: str | None = None,
    port: int = APP_PORT,
    task: int | None = None,
    job: int | None = None,
) -> str:
    """Start the FiftyOne App in the background (no browser opened) and return a URL for the dataset.

    A session of ours that is already running is reused: it just switches to the dataset (and
    saved view, when given). If the port is busy the next ones are tried (up to +10). The URL
    names the dataset (and view), so it opens correctly even if another FiftyOne program
    answers on that port.

    Args:
        dataset: the project's dataset.
        view: saved view (or issue name, see :func:`resolve_view`) to open; None for the whole dataset.
        port: first port to try.
        task: id of a task to open (takes the place of ``view``).
        job: with ``task``, number of the job to show.

    Returns:
        The URL of the dataset (and view) in the App.

    Raises:
        OSError: no port was free, or the App did not answer in time (:class:`AppTimeout`).
    """
    with _session_lock:  # the session is shared by every project: two jobs must not start two Apps
        return _launch_app(dataset, view, port, task, job)


def _launch_app(dataset: fo.Dataset, view: str | None, port: int, task: int | None, job: int | None) -> str:
    """The work of :func:`launch_app`; the caller holds ``_session_lock``.

    Args:
        dataset: the project's dataset.
        view: saved view (or issue name) to open; None for the whole dataset.
        port: first port to try.
        task: id of a task to open (takes the place of ``view``).
        job: with ``task``, number of the job to show.

    Returns:
        The URL of the dataset (and view) in the App.

    Raises:
        OSError: no port was free, or the App did not answer in time (:class:`AppTimeout`).
    """
    global _session
    fiftyone_plugin.use_plugins()  # the image window opens ready to edit (Annotate mode)
    fiftyone_plugin.record_server(dataset)  # the App's "Enviar ao ActiveLabel" calls this server (#703)
    save_workspace(dataset)  # the charts workspace (#623): in the workspace menu, never opened for the person
    if task is not None:
        view = task_view_name(task) if task_view_name(task) in dataset.list_saved_views() else None
    else:
        view = resolve_view(dataset, view)
    if view and len(dataset.load_saved_view(view)) == 0:
        view = None  # an empty view looks like a broken App: show the whole dataset instead
    target: Any = dataset.load_saved_view(view) if view else dataset
    if task is not None and job is not None:  # a job is not a saved view: built on demand
        built = task_view(dataset, task, job)
        if len(built):
            view, target = None, built
    if _session is not None:
        try:
            if not port_answers(_app_port(_session)):
                raise OSError("the App of the session stopped")  # do not send events to a dead server
            change_view = bool(view) or target is not dataset
            within(
                SWITCH_TIMEOUT, partial(_switch, _session, dataset, target, change_view), "switching dataset"
            )
            return app_url(dataset, view, _app_port(_session))
        except Exception:  # noqa: BLE001 - the session was closed or hung: start a new one
            _drop_session(_session)
            _session = None
    last: Exception | None = None
    for candidate in range(port, port + PORT_TRIES):
        if candidate not in _launched and port_answers(candidate):  # another program's App: never join it
            last = OSError(f"port {candidate} is in use")
            continue
        try:
            _session = within(
                LAUNCH_TIMEOUT, partial(fo.launch_app, target, port=candidate, remote=True), "starting"
            )
        except AppTimeout:
            raise  # the next port would hang the same way
        except Exception as exc:  # noqa: BLE001 - port busy: try the next one
            last = exc
            continue
        _launched.add(candidate)
        return app_url(dataset, view, candidate)
    raise OSError(f"No free port for the FiftyOne App ({port}-{port + PORT_TRIES - 1}): {last}")


def refresh_app(dataset: fo.Dataset) -> bool:
    """Make a running App that shows ``dataset`` read it again, so the page needs no F5.

    Args:
        dataset: the dataset that was just changed.

    Returns:
        Whether an App of ours was showing the dataset and was refreshed.
    """
    session = _session
    if session is None:
        return False
    try:
        if session.dataset is None or session.dataset.name != dataset.name:
            return False
        if not port_answers(_app_port(session)):
            return False
        within(SWITCH_TIMEOUT, session.refresh, "refreshing the App")
    except Exception:  # noqa: BLE001 - the App is a convenience: the dataset is already up to date
        log.warning("The FiftyOne App could not be refreshed", exc_info=True)
        return False
    return True


def port_answers(port: int) -> bool:
    """Whether something already listens on ``port`` of this computer.

    ``fo.launch_app`` does not fail on such a port: when a FiftyOne App of another program answers there
    it just connects to it, and the link would then show that program's App and database.

    Args:
        port: The port.

    Returns:
        True when a connection to 127.0.0.1 on that port succeeds.
    """
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=0.5):
            return True
    except OSError:
        return False


def pull_exclusions(dataset: fo.Dataset, manifest: Manifest, tag: str = "exclude") -> int:
    """Exclude the images the user tagged in the App, then remove the tag.

    Args:
        dataset: the project's dataset.
        manifest: images of the project.
        tag: the tag marking images to exclude.

    Returns:
        How many images were excluded (images already excluded do not count).
    """
    tagged = dataset.match_tags(tag)
    ids = [i for i in tagged.values("image_id") if i]
    changed = manifest.set_status(ids, EXCLUDED, "tagged in FiftyOne") if ids else 0
    if ids:
        tagged.tag_samples(EXCLUDED_TAG)
        tagged.untag_samples(tag)
    return changed
