"""The networks of the image classification worker (``classification.py``), also built by the regression one.

torchvision's and timm's networks with a new last layer (the head, trained alone in a transfer training),
their normalisation, the ImageNet networks as published and the optimizer of the training.
"""

from __future__ import annotations

from typing import Any

import torch
import torchvision

try:
    from activelabel.training.workers.common import SpecError
except ImportError:  # run as a script in the training environment (no ActiveLabel): the sibling files
    from common import SpecError  # type: ignore[no-redef]

try:
    import timm
except ImportError:  # timm is optional: only the timm families need it
    timm = None


MEAN = (0.485, 0.456, 0.406)
STD = (0.229, 0.224, 0.225)
#: Head (the layer that is replaced and trained alone in transfer learning) of torchvision models.
#: Dotted path of the classifier layer of each torchvision architecture, by model id prefix (the first
#: prefix that matches wins: ``mobilenet_v2`` before ``mobilenet``).
TV_HEADS = {
    "resnet": "fc",
    "resnext": "fc",
    "wide_resnet": "fc",
    "regnet": "fc",
    "googlenet": "fc",
    "inception": "fc",
    "shufflenet": "fc",
    "densenet": "classifier",
    "vgg": "classifier.6",
    "alexnet": "classifier.6",
    "mobilenet_v2": "classifier.1",
    "mobilenet_v3": "classifier.3",
    "efficientnet": "classifier.1",
    "mnasnet": "classifier.1",
    "squeezenet": "classifier.1",
    "convnext": "classifier.2",
    "maxvit": "classifier.5",
    "vit": "heads.head",
    "swin": "head",
}


#: Networks that only take one input size with their pretrained weights (position embeddings, windows).
FIXED_SIZES = {"vit_h_14": 518, "vit_": 224, "maxvit": 224}


#: Networks with auxiliary classifiers in training mode, and the attributes holding them: their pretrained
#: weights include the auxiliary heads, so they are built with them and the heads are removed afterwards
#: (the network then gives plain logits, #993).
NO_AUX = {"googlenet": ("aux1", "aux2"), "inception_v3": ("AuxLogits",)}


def head_path(model_id: str) -> str:
    """Dotted path of the classifier layer of a torchvision model.

    Args:
        model_id: The torchvision model name (e.g. ``resnet50``).

    Returns:
        The dotted attribute path of the layer.

    Raises:
        SpecError: unknown model.
    """
    for prefix, path in TV_HEADS.items():
        if model_id.startswith(prefix):
            return path
    raise SpecError(f"Unknown torchvision classification model '{model_id}'.")


def normalisation(model: Any) -> tuple[tuple[float, ...], tuple[float, ...]]:
    """Mean and standard deviation the pretrained weights of a network expect.

    A timm model says it in its ``pretrained_cfg`` (CLIP, Inception or ImageNet values); torchvision
    models all use ImageNet's.

    Args:
        model: The network.

    Returns:
        ``(mean, std)``, three values each.
    """
    cfg = getattr(model, "pretrained_cfg", None) or {}
    mean, std = cfg.get("mean") or MEAN, cfg.get("std") or STD
    return tuple(float(v) for v in mean), tuple(float(v) for v in std)


def _get(module: Any, path: str) -> Any:
    """The attribute (or sequence item, for numeric parts) of ``module`` at a dotted ``path``.

    Args:
        module: The object to start from.
        path: Dotted path such as ``classifier.2``.

    Returns:
        The object at the path.
    """
    for part in path.split("."):
        module = module[int(part)] if part.isdigit() else getattr(module, part)
    return module


def _set(module: Any, path: str, value: Any) -> None:
    """Replace the attribute (or sequence item) of ``module`` at a dotted ``path`` with ``value``.

    Args:
        module: The object to start from.
        path: Dotted path such as ``classifier.2``.
        value: The new object.
    """
    *parents, last = path.split(".")
    holder = _get(module, ".".join(parents)) if parents else module
    if last.isdigit():
        holder[int(last)] = value
    else:
        setattr(holder, last, value)


def drop_aux_heads(model: Any, model_id: str) -> None:
    """Remove the auxiliary classifiers of GoogLeNet and Inception V3, so they give plain logits in training.

    Their pretrained weights only load into a network built with the auxiliary heads (#993): it is built
    with them and they are removed here. Other networks are left as they are.

    Args:
        model: The torchvision network.
        model_id: Its torchvision name.
    """
    heads = NO_AUX.get(model_id, ())
    if heads:
        model.aux_logits = False
    for name in heads:
        setattr(model, name, None)


def build_model(spec: dict[str, Any], pretrained: bool) -> tuple[Any, Any]:
    """The model with a new classifier for the classes, and that classifier layer.

    Args:
        spec: The job spec (``classes``, ``model``, ``family`` and ``params.image_size``).
        pretrained: Load pretrained weights (downloads them when needed).

    Returns:
        ``(model, classifier layer)``.

    Raises:
        SpecError: a size the model cannot take, or an unknown torchvision model.
        ImportError: a timm model was asked for and timm is not installed.
    """
    n = len(spec["classes"])
    model_id, size = spec["model"], int(spec["params"]["image_size"])
    if spec["family"] == "timm":
        if timm is None:
            raise ImportError("timm is not installed in the training environment.")
        model = timm.create_model(model_id, pretrained=pretrained, num_classes=n)
        return model, model.get_classifier()

    fixed = next((side for prefix, side in FIXED_SIZES.items() if model_id.startswith(prefix)), None)
    if fixed is not None and size != fixed:
        raise SpecError(f"{model_id} only takes {fixed} pixel images.")
    builder = getattr(torchvision.models, model_id, None)
    if builder is None:
        raise SpecError(f"torchvision has no model '{model_id}'.")
    kwargs: dict[str, Any] = {}
    if model_id in NO_AUX and not pretrained:
        kwargs = {"aux_logits": False, "init_weights": True}  # init_weights: torchvision warns without it
    model = builder(weights="DEFAULT" if pretrained else None, **kwargs)
    drop_aux_heads(model, model_id)
    path = head_path(model_id)
    old = _get(model, path)
    if isinstance(old, torch.nn.Conv2d):  # SqueezeNet classifies with a 1x1 convolution
        _set(model, path, torch.nn.Conv2d(old.in_channels, n, kernel_size=1))
    else:
        _set(model, path, torch.nn.Linear(old.in_features, n))
    return model, _get(model, path)


def imagenet_network(build: dict[str, Any]) -> Any:
    """A network with its ImageNet-1k weights and classifier as published (public models, #728).

    torchvision or timm downloads the weights (into the job's temporary folder: ``TORCH_HOME``, ``HF_HOME``).

    Args:
        build: ``model`` (the name torchvision or timm builds it by) and ``family`` (``torchvision`` or
            ``timm``).

    Returns:
        The network, with its 1000 outputs in the order of the ImageNet categories.

    Raises:
        SpecError: an unknown torchvision model.
        ImportError: a timm model was asked for and timm is not installed.
    """
    if build["family"] == "timm":
        if timm is None:
            raise ImportError("timm is not installed in the training environment.")
        return timm.create_model(build["model"], pretrained=True)
    builder = getattr(torchvision.models, build["model"], None)
    if builder is None:
        raise SpecError(f"torchvision has no model '{build['model']}'.")
    return builder(weights="DEFAULT")


def make_optimizer(spec: dict[str, Any], model: Any, head: Any, torch: Any) -> Any:
    """Optimizer for the start mode: head only, backbone at a lower rate, or everything.

    Args:
        spec: The job spec (``start`` and ``params``).
        model: The network; in ``transfer`` mode its parameters are frozen except the head.
        head: The classifier layer of ``model``.
        torch: The torch module.

    Returns:
        The optimizer (SGD, Adam or AdamW as in ``params.optimizer``).
    """
    p = spec["params"]
    lr, start = float(p["lr"]), spec["start"]
    head_params = list(head.parameters())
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
