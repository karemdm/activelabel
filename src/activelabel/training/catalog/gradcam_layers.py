"""The layer a Grad-CAM map is taken from, for each convolutional family of classifiers (#959).

The target is the last map of features before the global pooling. A torchvision network gives it by a dotted
attribute path; a timm network by its ``forward_features`` method (``workers/gradcam.py``). Transformers
(ViT, Swin...), the other families and Ultralytics classifiers have no target yet: their maps are refused.
"""

from __future__ import annotations

from activelabel.training.catalog.types import ModelSpec

#: Target layer by ``(family, architecture)`` of the catalogue.
TARGET_LAYERS: dict[tuple[str, str], str] = {
    ("torchvision", "ResNet"): "layer4",
    ("torchvision", "ResNeXt"): "layer4",
    ("torchvision", "Wide ResNet"): "layer4",
    ("torchvision", "RegNetX"): "trunk_output",
    ("torchvision", "RegNetY"): "trunk_output",
    ("torchvision", "EfficientNet"): "features",
    ("torchvision", "EfficientNetV2"): "features",
    ("torchvision", "MobileNet"): "features",
    ("torchvision", "DenseNet"): "features",
    ("torchvision", "ConvNeXt"): "features",
    ("torchvision", "VGG"): "features",
    **{
        ("timm", arch): "forward_features"
        for arch in (
            "ResNet",
            "ResNeXt",
            "RegNet",
            "EfficientNet",
            "EfficientNetV2",
            "MobileNetV3",
            "DenseNet",
            "ConvNeXt",
            "ConvNeXt V2",
        )
    },
}


def target_layer(model: ModelSpec) -> str | None:
    """The Grad-CAM target of a classifier of the catalogue.

    Args:
        model: The catalogue entry.

    Returns:
        Its target layer, or None when its family has none (the maps are refused).
    """
    if model.task_kind != "classification":
        return None
    return TARGET_LAYERS.get((model.family, model.arch))
