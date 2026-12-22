"""Text search and zero-shot classification of the images over the similarity map's embeddings (#624).

With a map made by an image-text model (OpenCLIP or SigLIP: ``embedding_models``, ``text`` set), an image
and a text have embeddings in the same space, and their cosine tells how well the text describes the image.
The texts are embedded in the training environment (``training/workers/embed_text.py``); everything here
runs in the app with NumPy, so the light install needs no PyTorch.

- Search: the images are ranked by the cosine between their embedding and the embedding of a description.
- Zero-shot classification: one prompt per class of the project (``a photo of a {}.``); each image gets the
  class of highest probability and that probability as its confidence. The probabilities follow the model:
  a softmax over the classes for CLIP, a sigmoid per class for SigLIP (``scale * cosine + bias``). These are
  suggestions kept apart from the labels, never written over them.

Files of a project: ``text_search.json`` (the last search: state, ``query`` and the ``scores`` of the
images), ``zero_shot.json`` (the last classification: state, ``template``, ``classes`` and the
``predictions``, ``{image id: [class, confidence]}``) and ``text_vectors.json``, the embeddings of the texts
already asked for with the map's model, so that asking again needs no network.
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

import numpy as np

from activelabel.core.errors import CodedError, ConflictError
from activelabel.core.storage import cached_read, read_json, write_json
from activelabel.jobs.state_store import StateStore

SEARCH_FILE = "text_search.json"
ZERO_SHOT_FILE = "zero_shot.json"
CACHE_FILE = "text_vectors.json"
#: The prompt of each class: CLIP and SigLIP were trained on captions, so a short sentence works better than
#: the bare class name. ``{}`` is the class.
DEFAULT_TEMPLATE = "a photo of a {}."
MAX_QUERY = 200  # characters of a description or a template
CACHE_LIMIT = 256  # texts whose embeddings are kept (the oldest go first)
DIGITS = 6  # decimals kept of a score or a cached embedding


def search_store(project_dir: Path) -> StateStore:
    """The state file of the last text search of a project.

    Args:
        project_dir: Folder of the project.

    Returns:
        The store of ``text_search.json``.
    """
    return StateStore(project_dir, SEARCH_FILE)


def zero_shot_store(project_dir: Path) -> StateStore:
    """The state file of the last zero-shot classification of a project.

    Args:
        project_dir: Folder of the project.

    Returns:
        The store of ``zero_shot.json``.
    """
    return StateStore(project_dir, ZERO_SHOT_FILE)


def clean_text(text: str) -> str:
    """A description or a template as it is embedded and compared: spaces trimmed and collapsed.

    Args:
        text: What the person typed.

    Returns:
        The cleaned text.

    Raises:
        CodedError: ``text_query_empty`` for a text with nothing in it, ``text_query_long`` above
            ``MAX_QUERY`` characters.
    """
    cleaned = re.sub(r"\s+", " ", text or "").strip()
    if not cleaned:
        raise CodedError("text_query_empty", "Type what the images should show.")
    if len(cleaned) > MAX_QUERY:
        raise CodedError("text_query_long", f"Use at most {MAX_QUERY} characters.", max=MAX_QUERY)
    return cleaned


def class_prompts(classes: list[str], template: str = DEFAULT_TEMPLATE) -> list[str]:
    """The prompt of each class: the template with the class name (underscores and dashes read as spaces).

    Args:
        classes: The class names of the project, in order.
        template: A text with ``{}`` where the class goes.

    Returns:
        One prompt per class, in the same order.

    Raises:
        CodedError: ``zero_shot_template`` when the template has no ``{}`` (or more than one), plus the
            errors of :func:`clean_text`.
    """
    cleaned = clean_text(template)
    if cleaned.count("{}") != 1:
        raise CodedError("zero_shot_template", "The template needs one {} where the class name goes.")
    return [cleaned.replace("{}", re.sub(r"[_-]+", " ", name).strip()) for name in classes]


def scores(vectors: np.ndarray, text_vectors: np.ndarray) -> np.ndarray:
    """The cosine between every image and every text (both sets of embeddings have length 1).

    Args:
        vectors: Image embeddings, one row per image.
        text_vectors: Text embeddings, one row per text.

    Returns:
        ``images x texts``.
    """
    return np.asarray(vectors, dtype=np.float32) @ np.asarray(text_vectors, dtype=np.float32).T


def rank(ids: list[str], vectors: np.ndarray, text_vector: np.ndarray) -> dict[str, float]:
    """The images ranked by how well a description fits them.

    Args:
        ids: Image id of each row of ``vectors``.
        vectors: Image embeddings.
        text_vector: The embedding of the description (one row, or a flat vector).

    Returns:
        ``{image id: cosine}``, best first.
    """
    values = scores(vectors, np.reshape(text_vector, (1, -1)))[:, 0]
    order = np.argsort(-values, kind="stable")
    return {ids[i]: round(float(values[i]), DIGITS) for i in order}


def probabilities(logits: np.ndarray, scoring: str) -> np.ndarray:
    """The probability of each class of each image, from the model's logits.

    Args:
        logits: ``images x classes``: ``scale * cosine + bias``.
        scoring: ``softmax`` (CLIP: the classes share the probability) or ``sigmoid`` (SigLIP: each class on
            its own).

    Returns:
        ``images x classes`` from 0 to 1.

    Raises:
        ValueError: An unknown ``scoring``.
    """
    if scoring == "softmax":
        shifted = np.exp(logits - logits.max(axis=1, keepdims=True))
        return np.asarray(shifted / shifted.sum(axis=1, keepdims=True))
    if scoring == "sigmoid":
        return np.asarray(1.0 / (1.0 + np.exp(-logits)))
    raise ValueError(f"Unknown scoring '{scoring}'.")


def classify(
    ids: list[str],
    vectors: np.ndarray,
    class_vectors: np.ndarray,
    classes: list[str],
    scale: float,
    bias: float,
    scoring: str,
) -> dict[str, list[Any]]:
    """The class of highest probability of each image, with that probability as its confidence.

    Args:
        ids: Image id of each row of ``vectors``.
        vectors: Image embeddings.
        class_vectors: The embedding of each class prompt, in the order of ``classes``.
        classes: The class names.
        scale: The model's logit scale.
        bias: The model's logit bias (0 for CLIP).
        scoring: ``softmax`` or ``sigmoid`` (see :func:`probabilities`).

    Returns:
        ``{image id: [class, confidence]}``.
    """
    probs = probabilities(scale * scores(vectors, class_vectors) + bias, scoring)
    best = probs.argmax(axis=1)
    return {
        image_id: [classes[int(k)], round(float(probs[row, k]), DIGITS)]
        for row, (image_id, k) in enumerate(zip(ids, best, strict=True))
    }


def class_summary(predictions: dict[str, list[Any]], classes: list[str]) -> list[dict[str, Any]]:
    """How many images each class got, and their mean confidence.

    Args:
        predictions: ``{image id: [class, confidence]}``.
        classes: The class names, in the order shown.

    Returns:
        ``[{"name", "images", "confidence"}]`` in the order of ``classes`` (``confidence`` is 0 for a class
        with no image).
    """
    rows = []
    for name in classes:
        values = [c for label, c in predictions.values() if label == name]
        rows.append(
            {
                "name": name,
                "images": len(values),
                "confidence": round(float(np.mean(values)), 4) if values else 0.0,
            }
        )
    return rows


class TextCache:
    """The embeddings of the texts already asked for, with the model that made them (one model at a time)."""

    def __init__(self, project_dir: Path) -> None:
        """Bind the cache to a project folder.

        Args:
            project_dir: Folder of the project.
        """
        self.path = Path(project_dir) / CACHE_FILE

    def _read(self) -> dict[str, Any]:
        """The cache file.

        Returns:
            ``{"backbone", "scale", "bias", "texts": {text: embedding}}``; ``{}`` when there is none.
        """
        data = read_json(self.path, {})
        return data if isinstance(data, dict) else {}

    def get(self, backbone: str, texts: list[str]) -> tuple[np.ndarray, float, float] | None:
        """The embeddings of some texts, when all of them were made by this model.

        Args:
            backbone: The model of the map.
            texts: The texts.

        Returns:
            ``(vectors, scale, bias)`` with one row per text, or None when one of them is missing.
        """
        data = self._read()
        known = data.get("texts") or {}
        if data.get("backbone") != backbone or any(t not in known for t in texts):
            return None
        return (
            np.array([known[t] for t in texts], dtype=np.float32),
            float(data.get("scale", 1.0)),
            float(data.get("bias", 0.0)),
        )

    def put(self, backbone: str, texts: list[str], vectors: np.ndarray, scale: float, bias: float) -> None:
        """Keep the embeddings of some texts (those of another model, and the oldest beyond the limit, go).

        Args:
            backbone: The model that made them.
            texts: The texts.
            vectors: One embedding per text.
            scale: The model's logit scale.
            bias: The model's logit bias.
        """
        data = self._read()
        known: dict[str, list[float]] = (
            dict(data.get("texts") or {}) if data.get("backbone") == backbone else {}
        )
        for text, row in zip(texts, np.asarray(vectors), strict=True):
            known.pop(text, None)  # asked again: it becomes the newest
            known[text] = [round(float(x), DIGITS) for x in row]
        kept = dict(list(known.items())[-CACHE_LIMIT:])
        write_json(
            self.path, {"backbone": backbone, "scale": scale, "bias": bias, "texts": kept}, indent=None
        )


def matches(project_dir: Path, query: str, kept: set[str], count: int) -> dict[str, float]:
    """The images the last text search found best for a description, best first.

    Args:
        project_dir: Folder of the project.
        query: The description (as typed: it is cleaned like the search cleaned it).
        kept: The images the other filters keep.
        count: How many images at most.

    Returns:
        ``{image id: cosine}`` of the best ``count`` images of ``kept``.

    Raises:
        CodedError: ``text_search_needed`` when the last finished search is not one of this description
            (a newer search may be running: the finished one is shown until it is done).
    """
    searched, scores = cached_read(search_store(project_dir).path, _scores_in)
    if scores is None or searched != " ".join(query.split()):
        raise ConflictError("text_search_needed", "Search for this description first.")
    found = [(image_id, score) for image_id, score in scores if image_id in kept]
    return dict(found[:count])


def _scores_in(path: Path) -> tuple[str, list[tuple[str, float]] | None]:
    """The description and the scores of a text search state file (#1743).

    Args:
        path: The file.

    Returns:
        The description searched and ``(image id, cosine)`` best first, or None when the file has no
        scores (shared by :func:`cached_read`: read-only).
    """
    data = read_json(path, {})
    scores = data.get("scores") if isinstance(data, dict) else None
    if not isinstance(scores, dict):
        return "", None
    return str(data.get("query") or ""), [(image_id, float(score)) for image_id, score in scores.items()]


def _suggestions_in(path: Path) -> dict[str, dict[str, Any]]:
    """The class of each image in a zero-shot state file.

    Args:
        path: The file.

    Returns:
        ``{image id: {"label", "confidence"}}`` (shared by :func:`cached_read`: read-only).
    """
    data = read_json(path, {})
    predictions = data.get("predictions") if isinstance(data, dict) else None
    if not isinstance(predictions, dict):
        return {}
    return {
        image_id: {"label": label, "confidence": confidence}
        for image_id, (label, confidence) in predictions.items()
    }


def suggestions(project_dir: Path) -> dict[str, dict[str, Any]]:
    """The class each image got from the last zero-shot classification, apart from its labels.

    Args:
        project_dir: Folder of the project.

    Returns:
        ``{image id: {"label", "confidence"}}`` (empty without a classification).
    """
    return cached_read(zero_shot_store(project_dir).path, _suggestions_in)


def diverging(suggested: dict[str, dict[str, Any]], classes_of: dict[str, set[str]]) -> set[str]:
    """The images whose zero-shot class is not one of the classes a person gave them (#1741).

    These are the first to look at for a wrong label. Images without a reviewed label are left out: there
    is nothing to disagree with.

    Args:
        suggested: The suggestion per image (:func:`suggestions`).
        classes_of: The classes of the reviewed labels of each image (no pre-annotations).

    Returns:
        The ids of the images whose suggestion differs from their labels.
    """
    return {i for i, s in suggested.items() if classes_of.get(i) and s["label"] not in classes_of[i]}
