"""The label fields of a FiftyOne dataset: what is written for the ground truth and the predictions."""

from __future__ import annotations

import re
from typing import Any

from activelabel.annotations.links import label_hash
from activelabel.core.optional import fo
from activelabel.fiftyone_bridge.labels import (
    BOX_FIXED_ATTRIBUTE,
    HOLES_ATTRIBUTE,
    MODEL_ATTRIBUTE,
    labels_and_notes,
    labels_fingerprint,
)
from activelabel.labels.attributes import AttributeSpec
from activelabel.labels.model import Label, image_values, is_preannotation
from activelabel.labels.tasks import Task

GROUND_TRUTH = "ground_truth"
#: The field of the pre-annotations (labels with a score), next to ``ground_truth`` (#701).
PREDICTIONS = "predictions"
#: The label fields ActiveLabel writes and reads back, in the order a pull reads them.
LABEL_FIELDS = (GROUND_TRUTH, PREDICTIONS)
#: Dataset info key: the project type; the App plugin offers "Editar no ActiveLabel" for keypoints.
TASK_INFO = "activelabel_task"
WRITTEN = "activelabel_written"  # fingerprint of the labels (both fields) ActiveLabel last wrote
WRITTEN_LABELS = "activelabel_labels"  # label_hash of the project labels it was written from
LABEL_REFS = "activelabel_label_refs"  # FiftyOne id of each label -> label_hash of the project label it shows
TARGETS_INFO = "activelabel_targets"  # dataset info: the float field of each target (regression projects)
ATTRIBUTES_INFO = "activelabel_attributes"  # dataset info: {attribute name: type} of the declared attributes
#: Where the labels of a field are, below the field, for each task (the attributes are declared there).
LABEL_LIST = {
    Task.CLASSIFICATION: "",
    Task.DETECTION: ".detections",
    Task.SEGMENTATION: ".polylines",
    Task.KEYPOINTS: ".keypoints",
}
WRITE_BATCH = 200  # new samples written per call, so a long dataset reports progress between the calls
REPORT_EVERY = 10  # samples between two progress reports while the existing ones are refreshed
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

    See :func:`activelabel.fiftyone_bridge.labels.labels_fingerprint`.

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


def split(labels: list[Label]) -> tuple[list[Label], list[Label]]:
    """The reviewed labels of an image and its pre-annotations, each in their order.

    Args:
        labels: the project labels of the image.

    Returns:
        ``(reviewed, pre-annotations)``.
    """
    return [lb for lb in labels if not is_preannotation(lb)], [lb for lb in labels if is_preannotation(lb)]


def write_truth(sample: fo.Sample, task: Task, labels: list[Label], fields: dict[str, str]) -> None:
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
        reviewed, predicted = split(labels)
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


def declare_fields(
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


#: A ring with more vertices than this is thinned before it is sent to the App (#3328).
DENSE_RING = 40
#: How far (of the image side) a thinned ring may leave the drawn outline: about 1 px on a 640 px image.
RING_TOLERANCE = 0.0015


def _distance(point: Any, start: Any, end: Any) -> float:
    """Distance of ``point`` to the segment ``start``-``end`` (the points are ``(x, y)``).

    Args:
        point: the point.
        start: first end of the segment.
        end: second end of the segment.

    Returns:
        The distance, in the units of the points.
    """
    (px, py), (ax, ay), (bx, by) = point, start, end
    dx, dy = bx - ax, by - ay
    length = dx * dx + dy * dy
    along = 0.0 if length == 0 else max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / length))
    return float(((px - (ax + along * dx)) ** 2 + (py - (ay + along * dy)) ** 2) ** 0.5)


def thin_ring(ring: list[Any], tolerance: float = RING_TOLERANCE) -> list[Any]:
    """The ring without the vertices that lie within ``tolerance`` of the outline of the others.

    The App's polygon editor takes a click near two vertices that sit a pixel apart for a new point instead of
    a drag of one of them (#3328), and a traced outline has dozens of them per person. Douglas-Peucker; a ring
    of up to ``DENSE_RING`` vertices is left as it is, and the result has at least 3 vertices.

    Args:
        ring: the vertices ``(x, y)`` in 0-1.
        tolerance: how far the thinned outline may be from the drawn one.

    Returns:
        The vertices kept, in order.
    """
    if len(ring) <= DENSE_RING:
        return ring
    keep = {0, len(ring) - 1}
    pending = [(0, len(ring) - 1)]
    while pending:
        first, last = pending.pop()
        far, at = 0.0, -1
        for i in range(first + 1, last):
            d = _distance(ring[i], ring[first], ring[last])
            if d > far:
                far, at = d, i
        if at >= 0 and far > tolerance:
            keep.add(at)
            pending += [(first, at), (at, last)]
    thinned = [ring[i] for i in sorted(keep)]
    return thinned if len(thinned) >= 3 else ring


def _visibility(point: list[float]) -> int:
    """Visibility of a keypoint: its third value, or 2 (visible) for a point written as ``[x, y]``.

    Args:
        point: the keypoint ``[x, y]`` or ``[x, y, visibility]``.

    Returns:
        The visibility (0 not labeled, 1 occluded, 2 visible).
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
    each of its attribute values a field of the same name. The holes of a polygon follow its rings, counted
    by :data:`HOLES_ATTRIBUTE` (#1663).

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
                points=[thin_ring([tuple(p) for p in ring]) for ring in [*lb.polygons, *(lb.holes or [])]],
                closed=True,
                filled=True,
                index=lb.track,
                confidence=lb.score,  # a prediction's score: the evaluation of polygons needs it (#611)
                tags=list(lb.tags or []),
                **_values(lb),
                **_made_by(lb),
                **({HOLES_ATTRIBUTE: len(lb.holes)} if lb.holes else {}),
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
                **({BOX_FIXED_ATTRIBUTE: True} if lb.box_fixed and lb.bbox else {}),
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


def label_refs(task: Task, labels: list[Label], value: Any) -> dict[str, str]:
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


def matching_refs(task: Task, sample: fo.Sample, labels: list[Label]) -> dict[str, str]:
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


#: Label attributes FiftyOne puts in a generated schema that a person never edits by hand. They are left
#: out, so the App's edit panel shows only the class (and, for polygons, closed/filled); the values stay on
#: the labels.
HIDDEN_ATTRIBUTES = frozenset(
    {"attributes", "confidence", "index", "mask_path", MODEL_ATTRIBUTE, HOLES_ATTRIBUTE, BOX_FIXED_ATTRIBUTE}
)


def without_noise(attributes: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The attributes of a generated label schema without :data:`HIDDEN_ATTRIBUTES`.

    Args:
        attributes: the ``attributes`` of the generated label schema.

    Returns:
        A copy without the attributes a person does not edit.
    """
    return [a for a in attributes if a.get("name") not in HIDDEN_ATTRIBUTES]


def closed_and_filled(attributes: list[dict[str, Any]]) -> list[dict[str, Any]]:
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


def with_attributes(attributes: list[dict[str, Any]], specs: list[AttributeSpec]) -> list[dict[str, Any]]:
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
