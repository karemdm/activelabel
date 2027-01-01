"""The similarity map in the FiftyOne App: a visualization brain run (Embeddings panel) and a group field.

After the map is computed, the project's dataset gets the brain run ``BRAIN_KEY`` (the same 2-D points as the
map of the curation, so both show the same picture) and every mapped sample gets ``GROUP_FIELD``, its group
numbered from 1, to color the points or filter the grid by group. With the embeddings, it also gets the
similarity index ``SIMILAR_KEY`` (scikit-learn backend, the saved embeddings): the App's "sort by similarity"
works on it (#613). Nothing here needs PyTorch.
"""

from __future__ import annotations

from typing import Any

import numpy as np

from activelabel.core.optional import fo, fob
from activelabel.fiftyone_bridge.names import BRAIN_KEY

GROUP_FIELD = "similarity_group"
SIMILAR_KEY = "activelabel_similar"  # the similarity index of the App (sort by similarity, #613)


def publish(
    dataset: fo.Dataset, result: dict[str, Any], embeddings: tuple[list[str], np.ndarray] | None = None
) -> int:
    """Write the map and the groups of ``result`` into the dataset, replacing the previous ones.

    Args:
        dataset: The project's FiftyOne dataset (samples carry ``image_id``).
        result: The map (see :func:`activelabel.images.similarity_index.build_map`).
        embeddings: ``(ids, vectors)``, the saved embeddings and the image of each row; with them the dataset
            also gets the similarity index :data:`SIMILAR_KEY`. Each point takes the row of its own image, by
            id (#4315); a point whose image has no row is left out of the index.

    Returns:
        How many samples were placed on the map (images no longer in the dataset are left out).
    """
    for key in (BRAIN_KEY, SIMILAR_KEY):
        if key in dataset.list_brain_runs():
            dataset.delete_brain_run(key)
    if dataset.has_sample_field(GROUP_FIELD):
        dataset.set_values(GROUP_FIELD, [None] * len(dataset))
    sample_of = dict(zip(dataset.values("image_id"), dataset.values("id"), strict=True))
    points = result["points"]
    rows = [i for i, image_id in enumerate(points["ids"]) if image_id in sample_of]
    if not rows:
        return 0
    sample_ids = [sample_of[points["ids"][i]] for i in rows]
    dataset.set_values(
        GROUP_FIELD,
        {  # groups from 1 in the App; an image of no group (HDBSCAN noise, -1) has none
            sid: (points["group"][i] + 1 if points["group"][i] >= 0 else None)
            for sid, i in zip(sample_ids, rows, strict=True)
        },
        key_field="id",
    )
    fob.compute_visualization(
        dataset.select(sample_ids, ordered=True),  # the points follow this order
        points=np.array([points["xy"][i] for i in rows], dtype=float),
        brain_key=BRAIN_KEY,
        progress=False,
    )
    if embeddings is not None:
        _index(dataset, [points["ids"][i] for i in rows], sample_of, embeddings)
    return len(rows)


def _index(
    dataset: fo.Dataset, image_ids: list[str], sample_of: dict[str, str], embeddings: tuple[list[str], Any]
) -> None:
    """Write the similarity index :data:`SIMILAR_KEY` of the images that have a saved embedding.

    Args:
        dataset: The project's FiftyOne dataset.
        image_ids: The images placed on the map.
        sample_of: Sample id of each image id of the dataset.
        embeddings: ``(ids, vectors)``: the saved embeddings and the image of each row.
    """
    row_of = {image_id: n for n, image_id in enumerate(embeddings[0])}
    indexed = [image_id for image_id in image_ids if image_id in row_of]
    if not indexed:
        return
    fob.compute_similarity(
        dataset.select([sample_of[image_id] for image_id in indexed], ordered=True),
        embeddings=np.asarray(embeddings[1])[[row_of[image_id] for image_id in indexed]],
        backend="sklearn",
        brain_key=SIMILAR_KEY,
        progress=False,
    )
