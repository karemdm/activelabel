"""Suggest the class of unlabelled images from their labelled neighbours (#1427).

Served by ``POST /projects/{id}/suggest/neighbours``.
For a classification project with a similarity map: every image of the scope that has no label gets one
pre-annotation, the class most of its ``K`` most similar labelled images (cosine of the map's embeddings)
vote for, with the weighted share of the vote as its ``score``. Nothing is computed beyond one matrix product
per block of images: the embeddings are the ones the map saved. A class needs ``MIN_PER_CLASS`` labelled
images
to vote and at least ``MIN_CLASSES`` classes must; below that nothing is written and the refusal says how many
each class has. A suggestion is a pre-annotation like a model's (``model`` is ``MODEL``): the review screen
accepts or rejects it, and no image is changed beyond it. Before the first write one safety copy is made.
"""

from __future__ import annotations

from collections import Counter
from dataclasses import dataclass, field
from typing import Any

import numpy as np

from activelabel.active_learning.suggest import embeddings
from activelabel.annotations import edit
from activelabel.core.errors import CodedError
from activelabel.curation.label_check.estimate import CHUNK, K, knn_votes, unit_rows
from activelabel.labels.model import Label, annotations_lock, is_preannotation, load_annotations
from activelabel.labels.tasks import Task
from activelabel.workspace.backups import make_backup
from activelabel.workspace.projects import ProjectStore

MODEL = "neighbours"  # the ``model`` of a suggestion
MIN_PER_CLASS = 5  # labelled images a class needs to vote
MIN_CLASSES = 2  # classes that must have enough
DIGITS = 3


@dataclass
class Suggested:
    """What :func:`suggest` did.

    Attributes:
        images: images that got a suggestion.
        considered: images of the scope without any label (the ones a suggestion could go to).
        no_embedding: of those, how many are not on the similarity map (not suggested).
        classes: the classes that voted.
        short: the classes left out for having fewer than ``MIN_PER_CLASS`` labelled images, with their count.
        skipped: images left alone because their labels changed meanwhile or could not be saved
            (``[{id, problem}]``).
        backup: file name of the safety copy ("" when nothing was written).
    """

    images: int = 0
    considered: int = 0
    no_embedding: int = 0
    classes: list[str] = field(default_factory=list)
    short: dict[str, int] = field(default_factory=dict)
    skipped: list[dict[str, Any]] = field(default_factory=list)
    backup: str = ""


def single_class(labels: list[Label]) -> str | None:
    """The one class of an image with a person's label.

    Args:
        labels: the labels of the image.

    Returns:
        The class, or None when the image has no confirmed label or more than one class.
    """
    found = {lb.label for lb in labels if not is_preannotation(lb)}
    return next(iter(found)) if len(found) == 1 else None


def voters(labelled: dict[str, str], known: set[str]) -> tuple[list[str], dict[str, int]]:
    """The classes that may vote and those that have too few images.

    Args:
        labelled: the class of each labelled image that is on the map.
        known: the classes the project has.

    Returns:
        ``(classes, short)``: the classes with at least ``MIN_PER_CLASS`` images, sorted, and the count of
        each class of the project below that (a class with no image counts 0).
    """
    counts = Counter(labelled.values())
    enough = sorted(c for c, n in counts.items() if n >= MIN_PER_CLASS)
    short = {c: counts.get(c, 0) for c in sorted(known | set(counts)) if c not in enough}
    return enough, short


def vote(
    targets: np.ndarray, examples: np.ndarray, y: np.ndarray, classes: int
) -> tuple[np.ndarray, np.ndarray]:
    """The class the ``K`` nearest examples of each target vote for, and the share of that vote.

    Args:
        targets: embeddings of the images to suggest for, ``(m, dim)``.
        examples: embeddings of the labelled images, ``(n, dim)``.
        y: the class index of each example.
        classes: the number of classes.

    Returns:
        ``(best, share)``: the class index of each target and its share of the weighted vote (0 to 1).
    """
    unit_t, unit_e = unit_rows(targets), unit_rows(examples)
    best = np.zeros(len(targets), dtype=int)
    share = np.zeros(len(targets))
    for start in range(0, len(targets), CHUNK):
        votes = knn_votes(unit_t[start : start + CHUNK] @ unit_e.T, y, classes, K)
        best[start : start + CHUNK] = votes.argmax(axis=1)
        share[start : start + CHUNK] = votes.max(axis=1)
    return best, share


def suggest(store: ProjectStore, project_id: int, scope_ids: list[str]) -> Suggested:
    """Write a suggestion on every unlabelled image of a scope.

    Args:
        store: the project store.
        project_id: id of the project.
        scope_ids: the active images to look at (the caller checks that they are in the project).

    Returns:
        A :class:`Suggested`.

    Raises:
        CodedError: ``neighbours_not_classification`` (another project type), ``neighbours_no_embeddings``
            (no similarity map, or one of another model: compute it first) or ``neighbours_few_examples``
            (``needed``, ``classes`` and ``counts``: fewer than ``MIN_CLASSES`` classes have
            ``MIN_PER_CLASS`` labelled images).
    """
    project_dir = store.dir(project_id)
    project = store.get(project_id)
    if project.task is not Task.CLASSIFICATION:
        raise CodedError(
            "neighbours_not_classification", "Neighbour suggestions are for classification projects."
        )
    mapped = embeddings(project_dir)
    if mapped is None:
        raise CodedError("neighbours_no_embeddings", "There is no similarity map: compute it first.")
    ids, vectors = mapped
    row = {image_id: i for i, image_id in enumerate(ids)}
    result = Suggested()
    with annotations_lock(project_dir):
        found = load_annotations(project_dir)
        current = found.images if found else {}
        labelled = {i: c for i in row if (c := single_class(current.get(i, []))) is not None}
        classes, short = voters(labelled, set(project.classes))
        if len(classes) < MIN_CLASSES:
            counts = ", ".join(f"{c} {n}" for c, n in short.items()) or "0"
            raise CodedError(
                "neighbours_few_examples",
                f"Each class needs {MIN_PER_CLASS} labelled images ({counts}).",
                needed=MIN_PER_CLASS,
                counts=counts,
            )
        result.classes, result.short = classes, short
        empty = [i for i in dict.fromkeys(scope_ids) if not current.get(i)]
        result.considered = len(empty)
        targets = [i for i in empty if i in row]
        result.no_embedding = len(empty) - len(targets)
        examples = [i for i, c in labelled.items() if c in classes]
        if not targets:
            return result
        y = np.array([classes.index(labelled[i]) for i in examples])
        best, share = vote(
            vectors[[row[i] for i in targets]], vectors[[row[i] for i in examples]], y, len(classes)
        )
        result.backup = make_backup(project_dir, "neighbours")
        for image_id, pick, score in zip(targets, best, share, strict=True):
            guess = Label(classes[pick], score=round(float(score), DIGITS), model=MODEL)
            try:
                edit.save_image_labels(
                    store, project_id, image_id, [guess], edit.revision(current.get(image_id, []))
                )
            except CodedError as exc:
                result.skipped.append({"id": image_id, "problem": exc.code})
                continue
            result.images += 1
    return result
