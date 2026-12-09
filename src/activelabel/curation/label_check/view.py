"""The label check in the FiftyOne App, when FiftyOne is installed (#629, #900).

The numbers are computed without FiftyOne (:mod:`activelabel.curation.label_check.check`); this writes them
next to the ground truth of the project's dataset, so the App can sort and filter by them: the model's
predictions (``PRED_FIELD``) and, per image, ``mistakenness``, ``possible_missing``, ``possible_spurious``,
``hardness`` (only with the model's logits) and ``label_issue`` (confident learning, classification). The
check is recorded as a run of the dataset. A failure here never loses the saved results.
"""

from __future__ import annotations

import logging
from typing import Any

from activelabel.core import optional
from activelabel.curation.runs import fiftyone_runs
from activelabel.fiftyone_bridge import fields, push
from activelabel.images.manifest import Manifest
from activelabel.jobs.jobs import readable_error
from activelabel.labels.model import AnnotationSet, Label
from activelabel.workspace.projects import Project

LOG = logging.getLogger(__name__)

PRED_FIELD = "activelabel_predictions"
#: Per-image field of the dataset and the key of the row it shows.
SCALARS = {
    "mistakenness": "mistakenness",
    "possible_missing": "missing",
    "possible_spurious": "spurious",
    "hardness": "hardness",
    "label_issue": "issue",
}


def write(
    dataset: Any, project: Project, predictions: dict[str, list[Label]], rows: dict[str, dict[str, Any]]
) -> None:
    """Write the predictions and the numbers of the rows into the dataset, replacing the previous check's.

    Args:
        dataset: The project's FiftyOne dataset (samples carry ``image_id``).
        project: The project (its task says how the predictions are written).
        predictions: Image id to the model's labels.
        rows: Image id to its row (:mod:`activelabel.curation.label_check.check`).
    """
    for field in (PRED_FIELD, *SCALARS):
        if dataset.has_sample_field(field):
            dataset.delete_sample_field(field)
    present = set(dataset.values("image_id"))  # an image deleted meanwhile is left out
    written = {
        i: fields.fo_label(project.task, found)
        for i, found in predictions.items()
        if found and i in present and i in rows
    }
    if written:
        dataset.set_values(PRED_FIELD, written, key_field="image_id")
    for field, key in SCALARS.items():
        values = {i: row[key] for i, row in rows.items() if i in present and row.get(key) is not None}
        if values:
            dataset.set_values(field, values, key_field="image_id")


def publish(
    project: Project,
    manifest: Manifest,
    annotations: AnnotationSet | None,
    predictions: dict[str, list[Label]],
    rows: dict[str, dict[str, Any]],
    **run: Any,
) -> str:
    """Show the check in the project's FiftyOne dataset (refreshed first), if FiftyOne is installed.

    Args:
        project: The project.
        manifest: Images of the project.
        annotations: The labels of the project.
        predictions: Image id to the model's labels.
        rows: Image id to its row.
        **run: The parameters recorded with the run (``model``, ``device``).

    Returns:
        ``""`` when it worked or FiftyOne is not installed (nothing is lost then), else the readable error.
    """
    if not optional.FIFTYONE:
        return ""
    try:
        dataset = push.sync_dataset(project, manifest, annotations)
        write(dataset, project, predictions, rows)
        fields = [
            PRED_FIELD,
            *(f for f, key in SCALARS.items() if any(r.get(key) is not None for r in rows.values())),
        ]
        fiftyone_runs.record(dataset, "mistakenness", fields=fields, images=len(rows), **run)
    except Exception as exc:  # noqa: BLE001 - the results are kept without the App
        LOG.exception("Could not write the label check of project %s to FiftyOne", project.id)
        return readable_error(exc)
    return ""
