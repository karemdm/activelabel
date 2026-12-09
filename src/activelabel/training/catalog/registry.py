"""The list of all models and how to find one."""

from __future__ import annotations

from activelabel.training.catalog.hf import HF_MODELS, _hf
from activelabel.training.catalog.smp import _smp_models
from activelabel.training.catalog.torchvision import _classification, _regressor, _torchvision_models
from activelabel.training.catalog.types import ModelSpec
from activelabel.training.catalog.yolo import _yolo_models

MODELS: tuple[ModelSpec, ...] = tuple(
    _classification()
    + [_regressor(m) for m in _classification()]
    + _torchvision_models()
    + _smp_models()
    + [_hf(e) for e in HF_MODELS]
    + _yolo_models()
)
_BY_ID = {m.id: m for m in MODELS}


def get_model(model_id: str) -> ModelSpec | None:
    """One model by id.

    Args:
        model_id: the model's id.

    Returns:
        Its spec, or ``None`` when the catalogue has no such model.
    """
    return _BY_ID.get(model_id)


def models_for(project_type: str | None = None) -> list[ModelSpec]:
    """Models a project of this type offers.

    Args:
        project_type: a project type, or ``None`` for every model.

    Returns:
        The specs, in catalogue order.
    """
    return [m for m in MODELS if project_type is None or project_type in m.types]
