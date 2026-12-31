"""The image-text models a search by text can use, and how many images each already read (#3984).

A search uses the map's embeddings when the map was made by the chosen model; with another model it embeds
the images itself (:func:`activelabel.curation.text_search.job.own_model`) and keeps them in
``search_parts/<model>``. The model offered first is the one the person chose last in the project, else the
one that already read the most images (the first of the list on a tie), as the CL's
``ml/search/text_report.py`` (``search_options``) does.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from activelabel.curation.similarity import embedding_models, parts
from activelabel.images import similarity_index as similarity
from activelabel.training.environment import weights_cache


def text_models() -> list[str]:
    """The keys of the image-text models, in the order of the list of models.

    Returns:
        The keys.
    """
    return [m.key for m in embedding_models.MODELS if m.text]


def embedded(project_dir: Path, model: str, active_ids: set[str]) -> int:
    """How many active images a model already read (the map's embeddings and the search's own).

    Args:
        project_dir: Folder of the project.
        model: Key of the model.
        active_ids: Ids of the active images.

    Returns:
        The number of active images with a row of the model.
    """
    found = parts.kept_ids(project_dir, model, parts.SEARCH_FOLDER)
    saved = similarity.SimilarityStore(project_dir).load_map_vectors()
    if saved is not None and saved[2] == model:
        found |= set(saved[0])
    return len(found & active_ids)


def search_options(project_dir: Path, workspace: Path, active_ids: set[str], chosen: str) -> dict[str, Any]:
    """The models a search can use, with what a first search with each would do.

    Args:
        project_dir: Folder of the project.
        workspace: The workspace folder (its weights cache is read).
        active_ids: Ids of the active images.
        chosen: The model of the last search asked for in the project (``""`` before the first).

    Returns:
        ``{"default", "map", "options"}``: the model offered first, the map's model (``""`` without a map),
        and per model ``model``, ``label``, ``licence``, ``images`` (active images), ``embedded`` (those it
        already read) and ``download_mb`` (what a first search downloads, 0 when the weights are cached).
    """
    keys = text_models()
    options: list[dict[str, Any]] = []
    for key in keys:
        model = embedding_models.get(key)
        options.append(
            {
                "model": key,
                "label": model.label,
                "licence": model.licence,
                "images": len(active_ids),
                "embedded": embedded(project_dir, key, active_ids),
                "download_mb": 0 if weights_cache.has_model(workspace, key) else model.size_mb,
            }
        )
    best = max(options, key=lambda option: option["embedded"], default=None)
    default = chosen if chosen in keys else (best["model"] if best else "")
    shown = str(similarity.SimilarityStore(project_dir).read().get("backbone") or "")
    return {"default": default, "map": shown, "options": options}
