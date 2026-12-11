"""The networks of the semantic segmentation worker (``segmentation.py``).

torchvision's (DeepLabV3, FCN, LR-ASPP), segmentation_models_pytorch's (``family`` ``smp``, wrapped in
:class:`SmpNet` to answer like torchvision) and SegFormer of Hugging Face ``transformers``; their head,
which a transfer training trains alone, and the optimizer of the training.
"""

from __future__ import annotations

from typing import Any

import torch
import torchvision

try:
    from activelabel.training.workers import hf_models
    from activelabel.training.workers.common import SpecError
except ImportError:  # run as a script in the training environment (no ActiveLabel): the sibling files
    import hf_models  # type: ignore[no-redef]
    from common import SpecError  # type: ignore[no-redef]

try:
    import segmentation_models_pytorch as smp
except ImportError:  # optional: only the smp family needs it (installed with its first run)
    smp = None


MODELS = ("deeplabv3_resnet50", "deeplabv3_mobilenet_v3_large", "fcn_resnet50", "lraspp_mobilenet_v3_large")
#: smp refuses sides that are not a multiple of the encoder's output stride (32 for the offered encoders,
#: 16 for DeepLabV3+ and PAN): a multiple of 32 suits every model.
SMP_STRIDE = 32


class SmpNet(torch.nn.Module):
    """A segmentation_models_pytorch model that answers like torchvision's: ``{"out": logits}``."""

    def __init__(self, net: Any) -> None:
        """Wrap the smp model.

        Args:
            net: the smp model (``encoder``, ``decoder`` and ``segmentation_head``).
        """
        super().__init__()
        self.net = net

    def forward(self, x: Any) -> dict[str, Any]:
        """The logits of a batch.

        Args:
            x: images, ``(N, 3, H, W)`` with sides that are a multiple of ``SMP_STRIDE``.

        Returns:
            ``{"out": logits}``, ``(N, classes + 1, H, W)``.
        """
        return {"out": self.net(x)}


def build_model(spec: dict[str, Any], pretrained: bool) -> Any:
    """The model with a new final layer for the classes + background (also in the aux classifier).

    Args:
        spec: The job spec (``model``, ``family`` and ``classes``).
        pretrained: Start from pretrained weights (downloads them when needed) instead of random ones.

    Returns:
        The model (an :class:`SmpNet` for ``smp``, a ``hf_models.HfSemantic`` for ``transformers``).

    Raises:
        SpecError: unknown model, or segmentation_models_pytorch or transformers is not installed.
    """
    model_id = spec["model"]
    if spec.get("family") == "smp":
        if smp is None:
            raise SpecError("segmentation_models_pytorch is not installed in the training environment.")
        decoder, encoder = str(model_id).split(":")
        net = smp.create_model(
            decoder,
            encoder_name=encoder,
            encoder_weights="imagenet" if pretrained else None,
            classes=len(spec["classes"]) + 1,
        )
        return SmpNet(net)
    if spec.get("family") == "transformers":
        try:
            return hf_models.HfSemantic(
                hf_models.build_network(str(model_id), len(spec["classes"]) + 1, pretrained)
            )
        except ImportError as exc:
            raise SpecError(str(exc)) from None
    builder = getattr(torchvision.models.segmentation, model_id, None)
    if builder is None or model_id not in MODELS:
        raise SpecError(f"torchvision has no segmentation model '{model_id}'.")
    n = len(spec["classes"]) + 1
    if pretrained:
        model = builder(weights="DEFAULT")
    else:
        model = builder(weights=None, weights_backbone=None)
    if model_id.startswith("lraspp"):
        head = model.classifier
        head.low_classifier = torch.nn.Conv2d(head.low_classifier.in_channels, n, 1)
        head.high_classifier = torch.nn.Conv2d(head.high_classifier.in_channels, n, 1)
    else:
        model.classifier[4] = torch.nn.Conv2d(model.classifier[4].in_channels, n, 1)
        if getattr(model, "aux_classifier", None) is not None:
            model.aux_classifier[4] = torch.nn.Conv2d(model.aux_classifier[4].in_channels, n, 1)
    return model


def voc_network(build: dict[str, Any]) -> Any:
    """A torchvision network with its published COCO-VOC weights and classifier (public models, #728).

    torchvision downloads the weights (into the job's temporary folder: ``TORCH_HOME``); the network answers
    with the background and the 20 Pascal VOC categories, in that order.

    Args:
        build: ``model``, the torchvision name of a network of :data:`MODELS`.

    Returns:
        The network, as published.

    Raises:
        SpecError: not a torchvision segmentation network of :data:`MODELS`.
    """
    builder = getattr(torchvision.models.segmentation, str(build["model"]), None)
    if builder is None or build["model"] not in MODELS:
        raise SpecError(f"torchvision has no segmentation model '{build['model']}'.")
    return builder(weights="DEFAULT")


def head_modules(model: Any) -> list[Any]:
    """The parts that are not the backbone: the classifier and the aux classifier when present.

    Args:
        model: The segmentation model.

    Returns:
        The head modules (for an smp model, its decoder and segmentation head).
    """
    if isinstance(model, SmpNet):
        return [model.net.decoder, model.net.segmentation_head]
    if isinstance(model, hf_models.HfSemantic):
        return model.heads()
    aux = getattr(model, "aux_classifier", None)
    return [model.classifier] + ([aux] if aux is not None else [])


def make_optimizer(spec: dict[str, Any], model: Any, torch: Any) -> Any:
    """Optimizer for the start mode: head only, backbone at a lower rate, or everything.

    Args:
        spec: The job spec (``start`` and ``params``).
        model: The network; in ``transfer`` mode its parameters are frozen except the heads.
        torch: The torch module.

    Returns:
        The optimizer (SGD, Adam or AdamW as in ``params.optimizer``).
    """
    p = spec["params"]
    lr, start = float(p["lr"]), spec["start"]
    head_params = [x for module in head_modules(model) for x in module.parameters()]
    if start == "transfer":
        for param in model.parameters():
            param.requires_grad = False
        for param in head_params:
            param.requires_grad = True
        groups = [{"params": head_params, "lr": lr}]
    elif start == "finetune":
        ids = {id(x) for x in head_params}
        backbone = [x for x in model.parameters() if id(x) not in ids]
        groups = [
            {"params": backbone, "lr": lr * float(p["backbone_lr_factor"])},
            {"params": head_params, "lr": lr},
        ]
    else:
        groups = [{"params": list(model.parameters()), "lr": lr}]
    kwargs: dict[str, Any] = {"weight_decay": float(p["weight_decay"])}
    name = p["optimizer"]
    if name == "sgd":
        return torch.optim.SGD(groups, momentum=0.9, **kwargs)
    if name == "adam":
        return torch.optim.Adam(groups, **kwargs)
    return torch.optim.AdamW(groups, **kwargs)
