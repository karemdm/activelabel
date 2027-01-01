"""Review the pre-annotations of a project (``GET .../review``, ``POST .../preannotations/accept|reject``).

A pre-annotation is a label with a ``model`` or a ``score``. Accepting it is the person's action: the label
loses both (it becomes ground truth, with the origin ``accepted_batch``: these batches do not teach a model
until someone checks the label, unless the project allows it, #4072; see
:mod:`activelabel.labels.provenance`) and the images are saved with
:func:`activelabel.annotations.edit.save_many_image_labels` (one write for the whole batch, #1810), so their
revisions change, the image is marked as
edited here for the CVAT link and the image stops counting as "not reviewed"
(:func:`activelabel.preannotate.run.image_state`). Nothing is sent to CVAT. A model never turns its own
guess into ground truth: nothing here runs without a request.
"""

from __future__ import annotations

import math
from collections import Counter
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field, replace
from typing import Any

from activelabel.annotations import edit, links
from activelabel.annotations.suggestion_tracks import kept_track
from activelabel.core.errors import CodedError
from activelabel.labels.history import record_changes
from activelabel.labels.model import (
    Label,
    annotations_lock,
    is_preannotation,
    load_annotations,
    save_annotations,
)
from activelabel.labels.provenance import ACCEPTED_BATCH
from activelabel.labels.tasks import Task
from activelabel.workspace.backups import make_backup
from activelabel.workspace.projects import ProjectStore

BUCKETS = 101  # the score summary counts the predictions per hundredth of score, 0.00 to 1.00
LIKELY_FROM = 0.7  # the lowest score of a Likely suggestion, as the review screen words it (#4071)
UNCERTAIN_FROM = 0.4  # the lowest score of an Uncertain one; below it, or without a score: Don't know
ORDERS = ("default", "uncertain")  # the orders of the review queue: import order, Uncertain first (#4075)


@dataclass
class AcceptResult:
    """What :func:`accept_above`, :func:`accept_preannotations` or :func:`reject_preannotations` did.

    Attributes:
        images: images whose labels were written.
        labels: pre-annotations accepted (or rejected).
        skipped: images left alone with the reason (``[{id, problem}]``: ``labels_changed``,
            ``label_protected`` (a class a person gave is kept, #4072) or a problem of
            :data:`activelabel.annotations.edit.EDIT_PROBLEMS`).
        backup: file name of the safety copy ("" when nothing was written).
    """

    images: int = 0
    labels: int = 0
    skipped: list[dict[str, Any]] = field(default_factory=list)
    backup: str = ""


def _in_classes(label: Label, classes: Iterable[str] | None) -> bool:
    """Whether a label is of one of some classes (compared ignoring case).

    Args:
        label: the label.
        classes: the classes taken (None: any).

    Returns:
        True when ``classes`` is None or names the class of the label.
    """
    return classes is None or label.label.lower() in {c.lower() for c in classes}


def matches(label: Label, min_score: float, model: str | None, classes: Iterable[str] | None) -> bool:
    """Whether a label is a pre-annotation that a batch accept takes.

    Args:
        label: the label.
        min_score: the lowest score taken (a pre-annotation without a score, as a regression value, has none).
        model: only the pre-annotations of this model (None: any).
        classes: only these classes (None: any), compared ignoring case.

    Returns:
        True for a pre-annotation of that model and class with a score of at least ``min_score``.
    """
    if not is_preannotation(label) or label.score is None or label.score < min_score:
        return False
    if model is not None and label.model != model:
        return False
    return _in_classes(label, classes)


def accepted(labels: list[Label], taken: list[bool]) -> list[Label]:
    """The labels with the chosen pre-annotations accepted in a batch (``model`` and ``score`` cleared).

    Args:
        labels: the labels of one image, in order.
        taken: for each label, whether it is accepted.

    Returns:
        The new list (same order; a label not taken is kept as it is, an accepted one is ``accepted_batch``
        and keeps the track of a video it was linked to, unless a reviewed box of the frame already holds it:
        :func:`activelabel.annotations.suggestion_tracks.kept_track`).
    """
    reviewed = [lb for lb in labels if not is_preannotation(lb)]
    return [
        replace(lb, model=None, score=None, source=ACCEPTED_BATCH, track=kept_track(lb, reviewed))
        if yes
        else lb
        for lb, yes in zip(labels, taken, strict=True)
    ]


def protected(task: Task, labels: list[Label]) -> bool:
    """Whether a batch must leave an image alone: it would give a class to an image a person already classed.

    Accepting a batch only turns suggestions into labels, so it never replaces a label; in classification it
    would add a second class beside the one a person gave, and that image is skipped instead (#4072).

    Args:
        task: the type of the project.
        labels: the labels of one image.

    Returns:
        True for a classification image that has a label of the ground truth and a pre-annotation.
    """
    return task is Task.CLASSIFICATION and any(not is_preannotation(lb) for lb in labels)


def score_bucket(score: float) -> int:
    """The hundredth of score a prediction counts in (the review's threshold moves by hundredths).

    Args:
        score: a score from 0 to 1.

    Returns:
        ``floor(score * 100)`` from 0 to 100 (rounded first, so 0.29 is 29 and not 28.999...): a score is at
        least a threshold of ``k / 100`` exactly when its bucket is at least ``k``.
    """
    return min(BUCKETS - 1, max(0, math.floor(round(score * 100, 6))))


def queue_item(image_id: str, labels: list[Label]) -> dict[str, Any] | None:
    """What the review queue needs of one image, or None when it has no pre-annotation.

    The predictions themselves are read with the labels of the image when it is shown (#1810: the queue of a
    big project stays small).

    Args:
        image_id: id of the image.
        labels: its labels.

    Returns:
        ``{id, pending}`` (``pending``: how many pre-annotations wait), or None.
    """
    pending = sum(1 for lb in labels if is_preannotation(lb))
    return {"id": image_id, "pending": pending} if pending else None


def review_rank(labels: list[Label]) -> int:
    """The place of an image in the review queue ordered Uncertain first (#4075, as Continuous Learning).

    Args:
        labels: The labels of the image.

    Returns:
        0 when one of its suggestions is Uncertain, else 1 when one is Don't know, else 2 (all Likely); 3
        without suggestions. The queue keeps the import order inside a rank.
    """
    ranks = [_level_rank(lb.score) for lb in labels if is_preannotation(lb)]
    return min(ranks, default=3)


def _level_rank(score: float | None) -> int:
    """The rank of the level of one suggestion: Uncertain, Don't know, then Likely.

    Args:
        score: Its score from 0 to 1, or None when the model did not say how sure it was.

    Returns:
        0, 1 or 2.
    """
    if score is not None and score >= LIKELY_FROM:
        return 2
    return 0 if score is not None and score >= UNCERTAIN_FROM else 1


def batch_item(image_id: str, labels: list[Label]) -> dict[str, Any] | None:
    """What the queue of the labels accepted in a batch needs of one image, or None when it has none (#4174).

    Args:
        image_id: id of the image.
        labels: its labels.

    Returns:
        ``{id, pending}`` (``pending``: how many labels accepted in a batch wait to be confirmed), or None.
    """
    pending = sum(1 for lb in labels if lb.source == ACCEPTED_BATCH)
    return {"id": image_id, "pending": pending} if pending else None


def score_summary(images: dict[str, list[Label]], image_ids: list[str]) -> list[list[Any]]:
    """How many waiting pre-annotations there are per model, class and hundredth of score, in some images.

    The review counts "above the threshold" from it for any model, class and threshold without the
    predictions of every image (#1810).

    Args:
        images: the labels of the project by image id.
        image_ids: the images counted.

    Returns:
        ``[model, label, bucket, count]`` rows (see :func:`score_bucket`; a model of ``None`` when the label
        has none), sorted; a pre-annotation without a score is never above a threshold and is left out.
    """
    counts: Counter[tuple[str | None, str, int]] = Counter()
    for image_id in image_ids:
        for lb in images.get(image_id, []):
            if is_preannotation(lb) and lb.score is not None:
                counts[(lb.model, lb.label, score_bucket(lb.score))] += 1
    rows = sorted(counts.items(), key=lambda kv: (kv[0][0] or "", kv[0][1:]))
    return [[m, n, b, c] for (m, n, b), c in rows]


def below(label: Label, max_score: float, model: str | None, classes: Iterable[str] | None) -> bool:
    """Whether a label is a pre-annotation that a batch reject takes (its score is under ``max_score``).

    Args:
        label: the label.
        max_score: the score a pre-annotation must be under (a pre-annotation without a score is never taken).
        model: only the pre-annotations of this model (None: any).
        classes: only these classes (None: any), compared ignoring case.

    Returns:
        True for a pre-annotation of that model and class with a score under ``max_score``.
    """
    if not is_preannotation(label) or label.score is None or label.score >= max_score:
        return False
    if model is not None and label.model != model:
        return False
    return _in_classes(label, classes)


def accept_above(
    store: ProjectStore,
    project_id: int,
    image_ids: list[str],
    min_score: float,
    model: str | None = None,
    classes: Iterable[str] | None = None,
    dry_run: bool = False,
) -> AcceptResult:
    """Accept every pre-annotation with a score of at least ``min_score`` in some images.

    One safety copy of ``annotations.json`` is made (reason ``review``), then the file is written once for
    every image (#1810). An image that cannot be saved is skipped, never overwritten.

    Args:
        store: the project store.
        project_id: id of the project.
        image_ids: the images to look at (the caller checks that they are in the project).
        min_score: the lowest score accepted (0 to 1).
        model: only the pre-annotations of this model (None: any).
        classes: only these classes (None: any).
        dry_run: only count what would be accepted (``images`` and ``labels``), write nothing.

    Returns:
        An :class:`AcceptResult`.

    Raises:
        CodedError: ``score_invalid`` when ``min_score`` is not between 0 and 1.
    """
    if not 0 <= min_score <= 1:
        raise CodedError("score_invalid", "The score must be between 0 and 1.")
    return _by_score(
        store,
        project_id,
        image_ids,
        lambda lb: matches(lb, min_score, model, classes),
        accept=True,
        dry_run=dry_run,
    )


def reject_below(
    store: ProjectStore,
    project_id: int,
    image_ids: list[str],
    max_score: float,
    model: str | None = None,
    classes: Iterable[str] | None = None,
    dry_run: bool = False,
) -> AcceptResult:
    """Remove every pre-annotation with a score under ``max_score`` in some images (#1807).

    The labels a person made or accepted stay. Same write as :func:`accept_above`, after a safety copy with
    the reason ``reject``; an image left with no label at all is saved with none.

    Args:
        store: the project store.
        project_id: id of the project.
        image_ids: the images to look at (the caller checks that they are in the project).
        max_score: the score the removed pre-annotations are under (0 to 1).
        model: only the pre-annotations of this model (None: any).
        classes: only these classes (None: any).
        dry_run: only count what would be removed (``images`` and ``labels``), write nothing.

    Returns:
        An :class:`AcceptResult` (``labels``: pre-annotations removed).

    Raises:
        CodedError: ``score_invalid`` when ``max_score`` is not between 0 and 1.
    """
    if not 0 <= max_score <= 1:
        raise CodedError("score_invalid", "The score must be between 0 and 1.")
    return _by_score(
        store,
        project_id,
        image_ids,
        lambda lb: below(lb, max_score, model, classes),
        accept=False,
        dry_run=dry_run,
    )


def _by_score(
    store: ProjectStore,
    project_id: int,
    image_ids: list[str],
    take: Callable[[Label], bool],
    accept: bool,
    dry_run: bool,
) -> AcceptResult:
    """Accept or remove the pre-annotations a test chooses in some images: one safety copy, one write.

    Args:
        store: the project store.
        project_id: id of the project.
        image_ids: the images to look at.
        take: says for a label whether the batch takes it.
        accept: True to turn the chosen ones into ground truth, False to remove them.
        dry_run: only count, write nothing.

    Returns:
        An :class:`AcceptResult`.
    """
    project_dir = store.dir(project_id)
    task = store.get(project_id).task
    result = AcceptResult()
    with annotations_lock(project_dir):
        found = load_annotations(project_dir)
        current = found.images if found else {}
        plan = {}
        for image_id in dict.fromkeys(image_ids):
            labels = current.get(image_id, [])
            taken = [take(lb) for lb in labels]
            if any(taken) and accept and protected(task, labels):
                result.skipped.append({"id": image_id, "problem": "label_protected"})
            elif any(taken):
                kept = (
                    accepted(labels, taken)
                    if accept
                    else [lb for lb, yes in zip(labels, taken, strict=True) if not yes]
                )
                plan[image_id] = (edit.revision(labels), kept, sum(taken))
        if dry_run:
            result.images = len(plan)
            result.labels = sum(n for _, _, n in plan.values())
            return result
        if not plan:
            return result
        result.backup = make_backup(project_dir, "review" if accept else "reject")
        changes = {image_id: (labels, expected) for image_id, (expected, labels, _) in plan.items()}
        saved, refused = edit.save_many_image_labels(store, project_id, changes)
        result.skipped += refused
    result.images = len(saved)
    result.labels = sum(plan[image_id][2] for image_id in saved)
    return result


def accept_preannotations(
    store: ProjectStore, project_id: int, image_ids: list[str], classes: Iterable[str] | None = None
) -> AcceptResult:
    """Keep the pre-annotations of some images as they are, as ground truth (the tab and the Images screen).

    Like :func:`accept_above`: one safety copy, one write for the batch, the images marked as edited for the
    links (#1812). It works for every project type, a regression one included (its values are reviewed here
    and on the Images screen).

    Args:
        store: the project store.
        project_id: id of the project.
        image_ids: the images to look at (those without pre-annotations are left as they are).
        classes: only the pre-annotations of these classes (regression: of these targets); None: all.

    Returns:
        An :class:`AcceptResult`.
    """
    return _review(store, project_id, image_ids, classes, accept=True)


def reject_preannotations(
    store: ProjectStore, project_id: int, image_ids: list[str], classes: Iterable[str] | None = None
) -> AcceptResult:
    """Remove the pre-annotations of some images; the labels a person made or accepted stay.

    An image left with no label at all leaves the annotations, as if it had never been pre-annotated
    (it is not an image reviewed as empty). Same write and edit mark as :func:`accept_above`, after a safety
    copy with the reason ``reject`` (#1812).

    Args:
        store: the project store.
        project_id: id of the project.
        image_ids: the images whose pre-annotations go (those without any are left as they are).
        classes: only the pre-annotations of these classes (regression: of these targets); None: all.

    Returns:
        An :class:`AcceptResult` (``labels``: pre-annotations removed).
    """
    return _review(store, project_id, image_ids, classes, accept=False)


def _review(
    store: ProjectStore,
    project_id: int,
    image_ids: list[str],
    classes: Iterable[str] | None,
    accept: bool,
) -> AcceptResult:
    """Accept or remove the pre-annotations of some images in one safe batch.

    Args:
        store: the project store.
        project_id: id of the project.
        image_ids: the images to look at.
        classes: only the pre-annotations of these classes; None: all.
        accept: True to keep them as ground truth, False to remove them.

    Returns:
        An :class:`AcceptResult`.
    """
    only = None if classes is None else set(classes)
    project_dir = store.dir(project_id)
    task = store.get(project_id).task
    result = AcceptResult()
    with annotations_lock(project_dir):
        found = load_annotations(project_dir)
        if found is None:
            return result
        plan: dict[str, list[Label]] = {}
        for image_id in dict.fromkeys(image_ids):
            labels = found.images.get(image_id, [])
            taken = [is_preannotation(lb) and (only is None or lb.label in only) for lb in labels]
            if not any(taken):
                continue
            if accept and protected(task, labels):
                result.skipped.append({"id": image_id, "problem": "label_protected"})
                continue
            plan[image_id] = (
                accepted(labels, taken)
                if accept
                else [lb for lb, yes in zip(labels, taken, strict=True) if not yes]
            )
            result.labels += sum(taken)
        if not plan:
            return result
        result.backup = make_backup(project_dir, "review" if accept else "reject")
        before = {image_id: found.images.get(image_id, []) for image_id in plan}
        for image_id, labels in plan.items():
            if labels:
                found.images[image_id] = labels
            else:
                found.images.pop(image_id, None)  # all suggestions rejected: not "reviewed as empty" (#1808)
        save_annotations(project_dir, found)
        links.mark_edited_many(project_dir, plan)
        record_changes(project_dir, {i: (before[i], labels) for i, labels in plan.items()}, "batch")  # #4245
    result.images = len(plan)
    return result
