"""The label check of a classification without a trained model (#1295): an initial estimate (NumPy only).

It uses the embeddings of the similarity map. For each labeled image two guesses are made *without* it, and
averaged:

- a **neighbor vote**: the weighted vote of the ``K`` most similar labeled images (cosine), leaving out the
  image itself and every image of its own group (its near duplicates and the frames of its video, see
  :func:`groups_of`), so a copy or a neighboring frame never vouches for its twin;
- a **cross-validated head**: a ridge regression to the one-hot classes fitted on the other folds, the folds
  being whole groups (group k-fold), so the image is scored by a head that never saw it, a copy of it or
  another frame of its video.

The averaged shares go through the same numbers as a model's probabilities
(:mod:`activelabel.curation.label_check.scores`): mistakenness, hardness and the confident-learning cut. It
needs at least ``MIN_CLASSES`` classes with at least ``MIN_GROUPS`` groups each; below that
there is not enough data and no row is made. The labels are never changed.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any

import numpy as np

from activelabel.curation.label_check import scores as label_scores
from activelabel.datasets.groups import build_groups

Array = np.ndarray

K = 5  # neighbors that vote
FOLDS = 5  # folds of the cross-validated head (fewer when there are fewer groups)
MIN_GROUPS = 3  # groups (near duplicates, frames of a video) a class needs to count
MIN_CLASSES = 2  # classes with enough groups needed for the check
RIDGE = 1.0  # penalty of the ridge head
SEED = 0  # the folds are always the same for the same groups
CHUNK = 1024  # rows of the similarity matrix computed at once (bounds the memory)
DIGITS = 6


def unit_rows(matrix: Array) -> Array:
    """Scale every row to length 1 (a zero row stays zero).

    Args:
        matrix: The rows.

    Returns:
        The normalized rows, float64.
    """
    values = np.asarray(matrix, dtype=np.float64)
    norms = np.linalg.norm(values, axis=1, keepdims=True)
    return values / np.where(norms > 0, norms, 1.0)


def one_hot(y: Array, classes: int) -> Array:
    """Turn class indices into a one-hot matrix.

    Args:
        y: The class index of each example.
        classes: The number of classes.

    Returns:
        ``(n, classes)`` of 0 and 1, float64.
    """
    matrix = np.zeros((len(y), classes))
    matrix[np.arange(len(y)), y] = 1.0
    return matrix


def ridge_fit(x: Array, y: Array, classes: int, lam: float = RIDGE) -> tuple[Array, Array]:
    """Fit a ridge regression to the one-hot classes in closed form (the intercept is not penalized).

    Args:
        x: The examples, ``(n, dim)``.
        y: The class index of each example.
        classes: The number of classes.
        lam: The penalty, above 0.

    Returns:
        The weights ``(dim, classes)`` and the intercept ``(classes,)``.
    """
    data = np.asarray(x, dtype=np.float64)
    targets = one_hot(y, classes)
    mean_x = data.mean(axis=0)
    mean_y = targets.mean(axis=0)
    centred = data - mean_x
    centred_y = targets - mean_y
    count, dim = centred.shape
    if dim <= count:
        coef = np.linalg.solve(centred.T @ centred + lam * np.eye(dim), centred.T @ centred_y)
    else:  # fewer examples than dimensions: the dual form is smaller
        coef = centred.T @ np.linalg.solve(centred @ centred.T + lam * np.eye(count), centred_y)
    return coef, mean_y - mean_x @ coef


def knn_votes(sims: Array, y: Array, classes: int, k: int = K) -> Array:
    """Share the votes of the ``k`` most similar examples among the classes, weighted by their cosine.

    Args:
        sims: Cosine of each query to each example, ``(m, n)``; ``-inf`` for an example that must not vote.
        y: The class index of each example.
        classes: The number of classes.
        k: The neighbors that vote.

    Returns:
        ``(m, classes)`` shares adding up to 1 (an even split when no example may vote); when every neighbor
        has a cosine of 0 or less they vote with the same weight.
    """
    order = np.argsort(-sims, axis=1, kind="stable")[:, : min(k, sims.shape[1])]
    picked = np.take_along_axis(sims, order, axis=1)
    allowed = np.isfinite(picked)
    weights = np.where(allowed, np.maximum(picked, 0.0), 0.0)
    flat = weights.sum(axis=1) <= 0
    weights[flat] = allowed[flat].astype(np.float64)
    votes = np.zeros((len(sims), classes))
    rows = np.repeat(np.arange(len(sims)), order.shape[1])
    np.add.at(votes, (rows, y[order].ravel()), weights.ravel())
    total = votes.sum(axis=1, keepdims=True)
    return np.where(total > 0, votes / np.where(total > 0, total, 1.0), 1.0 / classes)


def groups_of(
    ids: Sequence[str], duplicate_of: Mapping[str, str], videos: Mapping[str, str] | None = None
) -> list[str]:
    """The group of each image: the frames of one video and near duplicates, linked transitively (#4438).

    The same groups the data split keeps together (:func:`activelabel.datasets.groups.build_groups`), so the
    frames of one video never vote for each other nor fall in different folds.

    Args:
        ids: The images.
        duplicate_of: Duplicate image id to the id of the image it repeats (the curation's ``duplicate_of``).
        videos: Image id to the id of its video (images from no video are absent or empty).

    Returns:
        One group name per image: the first image of its group in ``ids`` order (an image alone is its own).
    """
    groups = build_groups(list(ids), dict(videos or {}), dict(duplicate_of), {})
    name = {image_id: group.images[0] for group in groups for image_id in group.images}
    return [name[image_id] for image_id in ids]


def groups_per_class(labels: Sequence[str], groups: Sequence[str]) -> dict[str, int]:
    """Count the groups (near duplicates, frames of a video) of each class.

    Args:
        labels: The class of each image.
        groups: The group of each image (see :func:`groups_of`).

    Returns:
        The number of distinct groups by class.
    """
    found: dict[str, set[str]] = {}
    for name, group in zip(labels, groups, strict=True):
        found.setdefault(name, set()).add(group)
    return {name: len(items) for name, items in found.items()}


def enough(labels: Sequence[str], groups: Sequence[str]) -> bool:
    """Whether there is enough data to estimate: ``MIN_CLASSES`` classes with ``MIN_GROUPS`` groups each.

    Args:
        labels: The class of each image.
        groups: The group of each image (see :func:`groups_of`).

    Returns:
        True when the check can be made.
    """
    counts = groups_per_class(labels, groups)
    return sum(1 for value in counts.values() if value >= MIN_GROUPS) >= MIN_CLASSES


def folds_of(groups: Sequence[str], folds: int = FOLDS) -> Array:
    """Assign every image to a fold, whole groups together (the same groups always give the same folds).

    Args:
        groups: The group of each image (see :func:`groups_of`).
        folds: How many folds.

    Returns:
        The fold of each image.
    """
    names = sorted(set(groups))
    order = np.random.default_rng(SEED).permutation(len(names))
    fold_of_group = {names[index]: place % folds for place, index in enumerate(order)}
    return np.array([fold_of_group[group] for group in groups], dtype=np.int64)


def head_probabilities(x: Array, y: Array, classes: int, groups: Sequence[str]) -> Array:
    """Score every image with a ridge head fitted on the other folds (group k-fold).

    Args:
        x: The unit embeddings, ``(n, dim)``.
        y: The class index of each image.
        classes: The number of classes.
        groups: The group of each image (see :func:`groups_of`).

    Returns:
        ``(n, classes)`` shares adding up to 1 (the negative outputs count as 0); an even split where no head
        could be fitted (the other folds have a single class) or every output is 0 or less.
    """
    folds = max(2, min(FOLDS, len(set(groups))))
    fold = folds_of(groups, folds)
    shares = np.full((len(y), classes), 1.0 / classes)
    for number in range(folds):
        test = fold == number
        train = ~test
        if not test.any() or len(set(y[train].tolist())) < MIN_CLASSES:
            continue
        coef, intercept = ridge_fit(x[train], y[train], classes)
        raw = np.maximum(x[test] @ coef + intercept, 0.0)
        total = raw.sum(axis=1, keepdims=True)
        shares[test] = np.where(total > 0, raw / np.where(total > 0, total, 1.0), 1.0 / classes)
    return shares


def neighbour_probabilities(x: Array, y: Array, classes: int, groups: Sequence[str]) -> tuple[Array, Array]:
    """Vote the class of every image from its labeled neighbors outside its own group.

    Args:
        x: The unit embeddings, ``(n, dim)``.
        y: The class index of each image.
        classes: The number of classes.
        groups: The group of each image (see :func:`groups_of`).

    Returns:
        The vote shares ``(n, classes)`` and whether each image has a neighbor to vote ``(n,)`` (an image
        whose whole group is the data set has none).
    """
    names = {name: code for code, name in enumerate(sorted(set(groups)))}
    codes = np.array([names[group] for group in groups])
    votes = np.zeros((len(y), classes))
    has_neighbour = np.zeros(len(y), dtype=bool)
    for start in range(0, len(y), CHUNK):
        stop = min(start + CHUNK, len(y))
        sims = x[start:stop] @ x.T
        sims[codes[start:stop, None] == codes[None, :]] = -np.inf
        votes[start:stop] = knn_votes(sims, y, classes)
        has_neighbour[start:stop] = np.isfinite(sims).any(axis=1)
    return votes, has_neighbour


def probabilities(vectors: Array, y: Array, classes: int, groups: Sequence[str]) -> tuple[Array, Array]:
    """The estimated probability of each class for every image: the mean of the neighbor vote and the head.

    Args:
        vectors: The embeddings, ``(n, dim)``.
        y: The class index of each image.
        classes: The number of classes.
        groups: The group of each image (see :func:`groups_of`).

    Returns:
        ``(n, classes)`` probabilities (an even split for an image with no neighbor) and whether each image
        has a neighbor.
    """
    x = unit_rows(vectors)
    votes, has_neighbour = neighbour_probabilities(x, y, classes, groups)
    probs = 0.5 * votes + 0.5 * head_probabilities(x, y, classes, groups)
    probs[~has_neighbour] = 1.0 / classes
    return probs, has_neighbour


def estimate_rows(
    ids: Sequence[str], vectors: Array, labels: Sequence[str], groups: Sequence[str]
) -> dict[str, dict[str, Any]] | None:
    """The rows of the label check estimated without a model, as :mod:`.check` makes them with one.

    Args:
        ids: The labeled images, one per row of ``vectors``.
        vectors: Their embeddings, ``(n, dim)``.
        labels: The class of each image.
        groups: The group of each image (see :func:`groups_of`) (an image alone is its own group).

    Returns:
        Image id to its row (``mistakenness``, ``missing``, ``spurious``, ``hardness``, ``issue``,
        ``suggested``, ``confidence`` and ``own``, the probability of the labeled class) for every image
        that has a neighbor outside its group; None when there is not enough data (see :func:`enough`).
    """
    if not enough(labels, groups):
        return None
    names = sorted(set(labels))
    index = {name: n for n, name in enumerate(names)}
    y = np.array([index[name] for name in labels], dtype=np.int64)
    probs, has_neighbour = probabilities(vectors, y, len(names), groups)
    rows = np.nonzero(has_neighbour)[0]
    probs, given = probs[rows], y[rows]
    certainty = np.exp(-label_scores.entropy(probs))
    mistakes = label_scores.class_mistakenness(probs.argmax(axis=1) == given, certainty)
    hard = label_scores.entropy(probs)
    flagged, suggested, confidence = label_scores.suggestions(probs, given)
    own = label_scores.labeled_shares(probs, given)
    return {
        ids[row]: {
            "mistakenness": round(float(mistakes[n]), DIGITS),
            "missing": 0,
            "spurious": 0,
            "hardness": round(float(hard[n]), DIGITS),
            "issue": bool(flagged[n]),
            "suggested": names[suggested[n]] if suggested[n] >= 0 else None,
            "confidence": round(float(confidence[n]), DIGITS),
            "own": own[n],
        }
        for n, row in enumerate(rows.tolist())
    }
