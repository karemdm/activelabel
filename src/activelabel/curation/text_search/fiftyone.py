"""The text search and the zero-shot classification in the FiftyOne App (#624).

The App's own text search (``sort_by_similarity`` with a prompt) needs the model loaded in the App's process,
which the app environment has not (no PyTorch). So ActiveLabel writes what it computed in the training
environment: the score of the last search in the field :data:`SEARCH_FIELD` with the saved view
:data:`SEARCH_VIEW` (best first), and the zero-shot suggestions as a ``Classification`` with its confidence
in the field :data:`ZERO_SHOT_FIELD` (apart from the ground truth, which is never touched) with the saved
view :data:`ZERO_SHOT_VIEW`. Each is also recorded as a run (:mod:`activelabel.curation.runs.fiftyone_runs`).
"""

from __future__ import annotations

from typing import Any

from activelabel.core.optional import F, fo
from activelabel.curation.runs import fiftyone_runs

SEARCH_FIELD = "text_search"
SEARCH_VIEW = fiftyone_runs.VIEWS["text_search"]
ZERO_SHOT_FIELD = "zero_shot"
ZERO_SHOT_VIEW = fiftyone_runs.VIEWS["zero_shot"]
SEARCH_TOP = 100  # images of the saved view of a search (best first)


def _clear(dataset: fo.Dataset, field: str) -> None:
    """Empty a field on every sample (the images of the previous computation).

    Args:
        dataset: The project's FiftyOne dataset.
        field: The field.
    """
    if dataset.has_sample_field(field):
        dataset.set_values(field, [None] * len(dataset))


def publish_search(dataset: fo.Dataset, query: str, model: str, ranked: dict[str, float]) -> int:
    """Write the scores of a search and its saved view, replacing the previous search.

    Args:
        dataset: The project's FiftyOne dataset (samples carry ``image_id``).
        query: The description searched for.
        model: The image-text model of the map.
        ranked: ``{image id: cosine}``.

    Returns:
        How many samples got a score (images no longer in the dataset are left out; with none, nothing else
        is written).
    """
    _clear(dataset, SEARCH_FIELD)
    present = set(dataset.values("image_id"))
    values = {image_id: score for image_id, score in ranked.items() if image_id in present}
    if not values:
        return 0
    dataset.set_values(SEARCH_FIELD, values, key_field="image_id")
    view = dataset.match(F(SEARCH_FIELD) != None).sort_by(SEARCH_FIELD, reverse=True).limit(SEARCH_TOP)  # noqa: E711
    dataset.save_view(SEARCH_VIEW, view, description=f"Text search: {query}", overwrite=True)
    fiftyone_runs.record(
        dataset, "text_search", query=query, model=model, field=SEARCH_FIELD, images=len(values)
    )
    return len(values)


def publish_zero_shot(
    dataset: fo.Dataset, model: str, template: str, predictions: dict[str, list[Any]]
) -> int:
    """Write the zero-shot suggestions and their saved view, replacing the previous ones.

    Args:
        dataset: The project's FiftyOne dataset (samples carry ``image_id``).
        model: The image-text model of the map.
        template: The prompt of the classes (``{}`` is the class).
        predictions: ``{image id: [class, confidence]}``.

    Returns:
        How many samples got a suggestion (with none, nothing else is written).
    """
    _clear(dataset, ZERO_SHOT_FIELD)
    present = set(dataset.values("image_id"))
    values = {
        image_id: fo.Classification(label=label, confidence=confidence)
        for image_id, (label, confidence) in predictions.items()
        if image_id in present
    }
    if not values:
        return 0
    dataset.set_values(ZERO_SHOT_FIELD, values, key_field="image_id")
    view = dataset.exists(ZERO_SHOT_FIELD).sort_by(F(f"{ZERO_SHOT_FIELD}.confidence"), reverse=True)
    dataset.save_view(ZERO_SHOT_VIEW, view, description="Zero-shot suggestions", overwrite=True)
    fiftyone_runs.record(
        dataset, "zero_shot", model=model, template=template, field=ZERO_SHOT_FIELD, images=len(values)
    )
    return len(values)
