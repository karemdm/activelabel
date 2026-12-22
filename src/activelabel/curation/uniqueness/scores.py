"""Uniqueness of the images: how far each one is from its nearest neighbours in the embeddings (#605, #610).

The embeddings are the ones the similarity map saved (:mod:`activelabel.images.similarity_index`), so
nothing runs on the GPU here. The score follows FiftyOne Brain's ``compute_uniqueness``: the cosine distances
to the ``K`` nearest images, weighted (``WEIGHTS``), divided by the largest value, so the most unique image
scores 1 and an image surrounded by similar ones scores low. The score is relative to the project and weighs
three neighbours: an image with a single twin keeps the distance to its 2nd and 3rd neighbours and does not
score near 0 (#1937: the near-identical pairs are found with the similar images, not with this score). It is
computed in chunks of rows, so a job can stop between two chunks. The state and the scores are kept in
``uniqueness.json``.
"""

from __future__ import annotations

from collections.abc import Callable
from pathlib import Path

import numpy as np

from activelabel.core.storage import cached_read, read_json
from activelabel.images.similarity_index import SimilarityStore, unit_vectors
from activelabel.jobs.state_store import StateStore

STATE_FILE = "uniqueness.json"
#: Weights of the distances to the 1st, 2nd and 3rd nearest images (as in FiftyOne Brain).
WEIGHTS = (0.6, 0.3, 0.1)
#: Largest weighted distance still taken as "the same image" (float32 noise of the cosine distance).
EPSILON = 1e-5
#: Floats of the distance block computed at once (rows x images), about 16 MB.
BLOCK = 4_000_000


def scores(vectors: np.ndarray, check: Callable[[int, int], None] | None = None) -> np.ndarray:
    """Uniqueness of each row of the embeddings, from 0 (its 3 nearest are the same image) to 1 (most unique).

    Args:
        vectors: Embeddings, one row per image.
        check: Called with ``(rows done, rows)`` after every chunk (it may raise to stop).

    Returns:
        One score per row; all zeros for fewer than two rows or when every row is the same image.
    """
    rows = len(vectors)
    if rows < 2:
        return np.zeros(rows, dtype=np.float64)
    unit = unit_vectors(vectors)
    k = min(len(WEIGHTS), rows - 1)
    weights = np.array(WEIGHTS[:k], dtype=np.float64)
    weights /= weights.sum()
    raw = np.empty(rows, dtype=np.float64)
    chunk = max(1, BLOCK // rows)
    for start in range(0, rows, chunk):
        stop = min(rows, start + chunk)
        distances = 1.0 - unit[start:stop] @ unit.T
        distances[np.arange(stop - start), np.arange(start, stop)] = np.inf  # not its own neighbour
        nearest = np.sort(np.partition(distances, k - 1, axis=1)[:, :k], axis=1)
        raw[start:stop] = np.clip(nearest, 0.0, None) @ weights
        if check is not None:
            check(stop, rows)
    top = float(raw.max())
    if top < EPSILON:  # all the images are the same: float noise must not become a score of 1
        return np.zeros(rows, dtype=np.float64)
    return raw / top


class UniquenessStore(StateStore):
    """The uniqueness file of one project (``scores``: image id to score)."""

    def __init__(self, project_dir: Path) -> None:
        """Bind the store to a project folder.

        Args:
            project_dir: Folder of the project.
        """
        super().__init__(project_dir, STATE_FILE)


def _backbone_in(path: Path) -> str:
    """The embedding model named in a uniqueness or similarity file.

    Args:
        path: The file.

    Returns:
        The model, or ``""`` when the file names none.
    """
    data = read_json(path, {})
    return str(data.get("backbone") or "") if isinstance(data, dict) else ""


def other_model(project_dir: Path) -> bool:
    """Whether the saved scores were made with another model than the similarity map now (#1737).

    Args:
        project_dir: Folder of the project.

    Returns:
        True when both name a model and they differ: the scores have to be computed again.
    """
    scored = cached_read(UniquenessStore(project_dir).path, _backbone_in)
    mapped = cached_read(SimilarityStore(project_dir).state_path, _backbone_in)
    return bool(scored and mapped and scored != mapped)


def _scores_in(path: Path) -> dict[str, float]:
    """The uniqueness scores of a uniqueness file.

    Args:
        path: The file.

    Returns:
        Image id to score (shared by :func:`cached_read`: read-only).
    """
    data = read_json(path, {})
    saved = data.get("scores") if isinstance(data, dict) else None
    return dict(saved) if isinstance(saved, dict) else {}


def saved_scores(project_dir: Path) -> dict[str, float]:
    """The saved uniqueness scores of a project (empty before the first scoring).

    Args:
        project_dir: Folder of the project.

    Returns:
        Image id to score (0 to 1; shared by :func:`cached_read`: read-only).
    """
    return cached_read(UniquenessStore(project_dir).path, _scores_in)
