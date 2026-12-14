"""Review the pre-annotations of a project (``GET /projects/{id}/review``, ``POST .../review/accept``).

A pre-annotation is a label with a ``model`` or a ``score``. Accepting it is the person's action: the label
loses both (it becomes ground truth) and the image is saved with
:func:`activelabel.annotations.edit.save_image_labels`, so its revision changes, the image is marked as
edited here for the CVAT link and the image stops counting as "not reviewed"
(:func:`activelabel.preannotate.run.image_state`). Nothing is sent to CVAT. A model never turns its own
guess into ground truth: nothing here runs without a request.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from activelabel.annotations import edit
from activelabel.core.errors import CodedError
from activelabel.labels.model import Label, annotations_lock, is_preannotation, load_annotations
from activelabel.workspace.backups import make_backup
from activelabel.workspace.projects import ProjectStore


@dataclass
class AcceptResult:
    """What :func:`accept_above` did.

    Attributes:
        images: images whose labels were written.
        labels: pre-annotations accepted.
        skipped: images left alone with the reason (``[{id, problem}]``: ``labels_changed`` or a problem of
            :data:`activelabel.annotations.edit.EDIT_PROBLEMS`).
        backup: file name of the safety copy ("" when nothing was written).
    """

    images: int = 0
    labels: int = 0
    skipped: list[dict[str, Any]] = field(default_factory=list)
    backup: str = ""


def matches(label: Label, min_score: float, model: str | None, name: str | None) -> bool:
    """Whether a label is a pre-annotation that a batch accept takes.

    Args:
        label: the label.
        min_score: the lowest score taken (a pre-annotation without a score, as a regression value, has none).
        model: only the pre-annotations of this model (None: any).
        name: only this class (None: any), compared ignoring case.

    Returns:
        True for a pre-annotation of that model and class with a score of at least ``min_score``.
    """
    if not is_preannotation(label) or label.score is None or label.score < min_score:
        return False
    if model is not None and label.model != model:
        return False
    return name is None or label.label.lower() == name.lower()


def accepted(labels: list[Label], taken: list[bool]) -> list[Label]:
    """The labels with the chosen pre-annotations turned into ground truth (``model`` and ``score`` cleared).

    Args:
        labels: the labels of one image, in order.
        taken: for each label, whether it is accepted.

    Returns:
        The new list (same order; a label not taken is kept as it is).
    """
    return [
        Label(**{**lb.__dict__, "model": None, "score": None}) if yes else lb
        for lb, yes in zip(labels, taken, strict=True)
    ]


def queue_item(image_id: str, labels: list[Label]) -> dict[str, Any] | None:
    """What the review screen needs of one image, or None when it has no pre-annotation.

    Args:
        image_id: id of the image.
        labels: its labels.

    Returns:
        ``{id, predictions: [{index, label, score, model}], classes}`` (``index``: place in the labels,
        ``classes``: the confirmed classes), or None.
    """
    waiting = [
        {"index": i, "label": lb.label, "score": lb.score, "model": lb.model}
        for i, lb in enumerate(labels)
        if is_preannotation(lb)
    ]
    if not waiting:
        return None
    return {
        "id": image_id,
        "predictions": waiting,
        "classes": sorted({lb.label for lb in labels if not is_preannotation(lb)}),
    }


def accept_above(
    store: ProjectStore,
    project_id: int,
    image_ids: list[str],
    min_score: float,
    model: str | None = None,
    name: str | None = None,
) -> AcceptResult:
    """Accept every pre-annotation with a score of at least ``min_score`` in some images.

    One safety copy of ``annotations.json`` is made (reason ``review``) before the first write. An image that
    changes meanwhile or cannot be saved is skipped, never overwritten.

    Args:
        store: the project store.
        project_id: id of the project.
        image_ids: the images to look at (the caller checks that they are in the project).
        min_score: the lowest score accepted (0 to 1).
        model: only the pre-annotations of this model (None: any).
        name: only this class (None: any).

    Returns:
        An :class:`AcceptResult`.

    Raises:
        CodedError: ``score_invalid`` when ``min_score`` is not between 0 and 1.
    """
    if not 0 <= min_score <= 1:
        raise CodedError("score_invalid", "The score must be between 0 and 1.")
    project_dir = store.dir(project_id)
    result = AcceptResult()
    with annotations_lock(project_dir):
        found = load_annotations(project_dir)
        current = found.images if found else {}
        plan = {}
        for image_id in dict.fromkeys(image_ids):
            labels = current.get(image_id, [])
            taken = [matches(lb, min_score, model, name) for lb in labels]
            if any(taken):
                plan[image_id] = (edit.revision(labels), accepted(labels, taken), sum(taken))
        if not plan:
            return result
        result.backup = make_backup(project_dir, "review")
        for image_id, (expected, labels, count) in plan.items():
            try:
                edit.save_image_labels(store, project_id, image_id, labels, expected)
            except CodedError as exc:
                result.skipped.append({"id": image_id, "problem": exc.code})
                continue
            result.images += 1
            result.labels += count
    return result
