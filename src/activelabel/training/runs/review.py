"""The review of a run before it is queued (#957): each training it makes and what to know before starting.

The new-run dialog ends with this review. Each training is described by :func:`children`, with the values its
``config.yaml`` will hold (the model's own defaults where the selection leaves a setting out); the warnings
come from :func:`warnings`. Both read the configuration as :func:`~activelabel.training.runs.config.validate`
returns it, so they show what creating the run stores.
"""

from __future__ import annotations

from typing import Any

from activelabel.training.catalog.registry import get_model
from activelabel.training.environment.licences import Licence, licence_of_model
from activelabel.training.runs.config import RunConfig, double_compensations
from activelabel.training.runs.quality import MIN_VAL_IMAGES
from activelabel.training.runs.ranking import child_entry

#: The settings the review shows for every training, in this order.
REVIEW_PARAMS = ("lr", "batch_size", "optimizer", "image_size", "augmentation", "epochs")


def children(config: RunConfig, folds: int) -> list[dict[str, Any]]:
    """One entry per training of a validated configuration, in the order the run trains them.

    Args:
        config: the validated configuration.
        folds: number of folds of the dataset version (0 when it has none).

    Returns:
        ``{id, combo, fold, model, label, start, values, params, defaults, augmentations}`` per training:
        ``id``, ``combo``, ``fold``, ``model`` and ``values`` as in the ``children`` of ``run.json`` (a
        single training is ``c1`` with no values); ``params`` the effective value of each name of
        :data:`REVIEW_PARAMS` the model has; ``defaults`` the names of those taken from the model's own
        default; ``augmentations`` the names of the techniques of a ``custom`` augmentation (else empty).
    """
    n_folds = folds if config.fold == "all" else 1
    out = []
    for index, child in enumerate(config.children(folds)):
        entry = child_entry(config, child, index, n_folds)
        model = get_model(child.model)
        params = child.effective_params(model)
        shown = [name for name in REVIEW_PARAMS if name in params]
        out.append(
            {
                "id": entry["id"],
                "combo": entry["combo"],
                "fold": entry["fold"],
                "model": child.model,
                "label": model.label if model else child.model,
                "start": child.start,
                "values": entry["values"],
                "params": {name: params[name] for name in shown},
                "defaults": [name for name in shown if name not in child.params],
                "augmentations": [str(e.get("name")) for e in child.augmentations or []]
                if params.get("augmentation") == "custom"
                else [],
            }
        )
    return out


def validation_images(version: dict[str, Any]) -> int:
    """The validation images of a dataset version: its validation part, or its smallest fold.

    Args:
        version: the stored dataset version (``parts``, ``folds``).

    Returns:
        The number of images a training is scored on (the fewest, over the folds of a K-fold version).
    """
    folds = version.get("folds")
    if folds:
        return min(len(f) for f in folds)
    return len((version.get("parts") or {}).get("val") or [])


def warnings(
    trainings: list[RunConfig], version: dict[str, Any], licences: list[Licence]
) -> list[dict[str, Any]]:
    """What to know before a run starts, said today only in the training log or after it (#957).

    Args:
        trainings: the single-mode configurations the run trains (:meth:`RunConfig.children`).
        version: the stored dataset version.
        licences: the licences the models of the run need that are not accepted yet.

    Returns:
        ``{code, params}`` per warning: ``double_compensation`` (``n``, ``total``: trainings that favour rare
        classes twice), ``licence`` (``name``, ``models``: one per licence), ``few_val_images`` (``n``,
        ``min``: fewer validation images than a trustworthy score needs).
    """
    out: list[dict[str, Any]] = []
    twice = double_compensations(trainings)
    if twice:
        out.append({"code": "double_compensation", "params": {"n": twice, "total": len(trainings)}})
    for licence in licences:
        models = sorted(
            {t.model for t in trainings if (m := get_model(t.model)) and licence_of_model(m) == licence}
        )
        out.append({"code": "licence", "params": {"name": licence.name, "models": models}})
    images = validation_images(version)
    if images < MIN_VAL_IMAGES:
        out.append({"code": "few_val_images", "params": {"n": images, "min": MIN_VAL_IMAGES}})
    return out


def review(config: RunConfig, folds: int, version: dict[str, Any], licences: list[Licence]) -> dict[str, Any]:
    """The last step of the new-run dialog: what creating this configuration would queue (#957).

    Args:
        config: the validated configuration (what creating the run stores).
        folds: number of folds of the dataset version (0 when it has none).
        version: the stored dataset version.
        licences: the licences the models of the run need that are not accepted yet.

    Returns:
        ``{children, warnings, config_yaml}``: see :func:`children` and :func:`warnings`; ``config_yaml`` is
        the ``config.yaml`` text the run will hold.
    """
    return {
        "children": children(config, folds),
        "warnings": warnings(config.children(folds), version, licences),
        "config_yaml": config.to_yaml(),
    }
