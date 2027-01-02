"""The out-of-fold mode of the label check (#881).

A model rates the labels of the images it learnt from too well. With a K-fold data split version every image
has been kept out of the training of one fold's model, so scoring each image with the model of the fold where
it was in validation gives numbers that are as honest as the model's results. The mode needs one saved model
for each fold of the version, of the same network as the one chosen; with several, the latest is used.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from activelabel.core.errors import CodedError
from activelabel.datasets.store import DatasetNotFound, DatasetStore
from activelabel.training.models.store import ModelStore


def fold_models(project_dir: Path, model_number: int) -> dict[int, int]:
    """The saved model of each fold that belongs with a model: same version, same network.

    Args:
        project_dir: Folder of the project.
        model_number: The model chosen (any of the folds' models, or the one of ``all`` the folds).

    Returns:
        Fold index to the number of its (latest) model; empty for a model with no K-fold version.
    """
    models = ModelStore(project_dir)
    card = models.get(model_number)
    out: dict[int, int] = {}
    for other in sorted(models.list(), key=lambda c: c["number"]):
        fold = other.get("fold")
        same = other.get("dataset") == card.get("dataset") and other.get("model") == card.get("model")
        if same and isinstance(fold, int) and not isinstance(fold, bool):
            out[fold] = int(other["number"])
    return out


def offer(project_dir: Path, model_number: int) -> dict[str, Any]:
    """Whether the out-of-fold mode can be used with a model, and with which models.

    Args:
        project_dir: Folder of the project.
        model_number: The model chosen.

    Returns:
        ``{"available", "folds", "models"}``: ``folds`` is how many folds the version has (0 without K-fold)
        and ``models`` maps each fold that has a model to its number; ``available`` when every fold has one.
    """
    models = fold_models(project_dir, model_number)
    try:
        folds = DatasetStore(project_dir).read_kept(
            int(ModelStore(project_dir).get(model_number)["dataset"])
        )["folds"]
        folds = folds or []
    except (DatasetNotFound, KeyError, TypeError, ValueError):
        folds = []
    return {
        "available": bool(folds) and set(models) >= set(range(len(folds))),
        "folds": len(folds),
        "models": models,
    }


def plan(project_dir: Path, model_number: int) -> dict[int, list[str]]:
    """The images to score with each model: the validation images of the fold the model was kept out of.

    Args:
        project_dir: Folder of the project.
        model_number: The model chosen.

    Returns:
        Model number to the image ids of its fold, for every fold.

    Raises:
        CodedError: ``out_of_fold_unavailable`` when the version has no folds or a fold has no model.
    """
    state = offer(project_dir, model_number)
    if not state["available"]:
        raise CodedError(
            "out_of_fold_unavailable",
            "The out-of-fold check needs a K-fold data split and a saved model of every fold.",
        )
    version = int(ModelStore(project_dir).get(model_number)["dataset"])
    store = DatasetStore(project_dir)
    return {
        number: store.kept_image_ids(version, "val", fold) for fold, number in sorted(state["models"].items())
    }
