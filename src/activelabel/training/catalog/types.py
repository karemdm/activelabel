"""What a model of the catalog is: parameter specs, model specs and the parameters every model shares."""

from __future__ import annotations

import math
from dataclasses import dataclass, field, replace
from typing import Any

from activelabel.core.errors import CodedError
from activelabel.labels.tasks import TILE_KINDS
from activelabel.training.environment.packages import HF_PACKAGES, TORCH_PACKAGES

STARTS = ("transfer", "finetune", "scratch")
#: How a photo becomes the square input of the network (see ``workers/options.py``).
RESIZE_POLICIES = ("stretch", "letterbox", "center_crop")
#: Learning rate schedules every worker applies (see ``workers/options.py``).
SCHEDULERS = ("none", "cosine", "step", "onecycle", "plateau")
PROJECT_TYPES = ("classification", "detection", "segmentation", "keypoints", "regression")
KINDS = ("int", "float", "choice", "bool")
#: Selection metrics per kind of task: (allowed, default).
METRICS: dict[str, tuple[tuple[str, ...], str]] = {
    "classification": (("accuracy", "macro_f1"), "accuracy"),
    "detection": (("map50_95", "map50"), "map50_95"),
    "semantic": (("miou", "pixel_accuracy"), "miou"),
    # an instance model is ranked by its masks, what it draws, not by their boxes (as the keypoints, #1773)
    "instance": (("mask_map50_95", "mask_map50", "map50_95", "map50"), "mask_map50_95"),
    # the keypoints are ranked by their own OKS mAP, not by the box around the person (#1773)
    "keypoints": (("kp_map50_95", "kp_map50", "map50_95", "map50"), "kp_map50_95"),
    "regression": (("rmse", "mae", "r2"), "rmse"),
}
#: Selection metrics where a lower value is better (errors, #619); every other metric is better higher.
LOWER_IS_BETTER: frozenset[str] = frozenset({"mae", "rmse", "mae_norm", "rmse_norm"})


def lower_is_better(metric: str) -> bool:
    """Whether a lower value of a selection metric is the better one (an error such as RMSE).

    Args:
        metric: a metric name of :data:`METRICS`.

    Returns:
        True for the metrics of :data:`LOWER_IS_BETTER`.
    """
    return metric in LOWER_IS_BETTER


@dataclass(frozen=True)
class ParamSpec:
    """A hyperparameter: its type, default, limits and a one-line help.

    Attributes:
        name: key in ``params`` of a run configuration.
        kind: ``int``, ``float``, ``choice`` or ``bool``.
        default: value used when the person does not set it.
        min: lowest value (numbers only).
        max: highest value (numbers only).
        choices: allowed values (``choice`` only).
        help: one line for the form.
        group: ``common`` (every model) or ``model`` (this model only).
        multiple: the value must be a multiple of this (whole numbers only; None for any value), for
            example an input size that the network halves five times (#635).
    """

    name: str
    kind: str
    default: Any
    min: float | None = None
    max: float | None = None
    choices: tuple[str, ...] = ()
    help: str = ""
    group: str = "common"
    multiple: int | None = None

    def check(self, value: Any) -> Any:
        """Validate ``value`` and return it in the right Python type.

        Args:
            value: the value a configuration gives.

        Returns:
            The value as ``bool``, ``str``, ``int`` or ``float``.

        Raises:
            CodedError: with a readable message.
        """
        name = self.name
        if self.kind == "bool":
            if not isinstance(value, bool):
                raise CodedError("param_not_bool", f"'{name}' must be true or false.", name=name)
            return value
        if self.kind == "choice":
            if value not in self.choices:
                raise CodedError(
                    "param_not_choice",
                    f"'{name}' must be one of: {', '.join(self.choices)}.",
                    name=name,
                    choices=list(self.choices),
                )
            return value
        if isinstance(value, bool) or not isinstance(value, int | float):
            raise CodedError("param_not_number", f"'{name}' must be a number.", name=name)
        try:
            if isinstance(value, float) and not math.isfinite(value):
                raise CodedError("param_not_finite", f"'{name}' must be a finite number.", name=name)
            if self.kind == "int":
                if int(value) != value:
                    raise CodedError("param_not_whole", f"'{name}' must be a whole number.", name=name)
                value = int(value)
            else:
                value = float(value)
        except OverflowError:
            raise CodedError("param_too_large", f"'{name}' is too large.", name=name) from None
        if isinstance(value, float) and not math.isfinite(value):
            raise CodedError("param_not_finite", f"'{name}' must be a finite number.", name=name)
        if self.min is not None and value < self.min:
            raise CodedError(
                "param_min", f"'{name}' must be at least {self.min:.12g}.", name=name, min=self.min
            )
        if self.max is not None and value > self.max:
            raise CodedError(
                "param_max", f"'{name}' must be at most {self.max:.12g}.", name=name, max=self.max
            )
        if self.multiple and value % self.multiple:
            raise CodedError(
                "param_not_multiple",
                f"'{name}' must be a multiple of {self.multiple}.",
                name=name,
                multiple=self.multiple,
            )
        return value

    def as_dict(self) -> dict[str, Any]:
        """JSON-ready form.

        Returns:
            The parameter as plain data for the API.
        """
        return {
            "name": self.name,
            "kind": self.kind,
            "default": self.default,
            "min": self.min,
            "max": self.max,
            "choices": list(self.choices),
            "help": self.help,
            "group": self.group,
            "multiple": self.multiple,
        }


#: Formats a saved model can be exported to (``training/workers/export_onnx.py``; YOLO by Ultralytics).
EXPORT_FORMATS = ("onnx", "torchscript")
#: Kinds of task whose saved models can be exported.
EXPORT_KINDS = ("classification", "regression", "semantic", "detection", "instance", "keypoints")


#: Deep networks without batch normalization: with Adam or AdamW at 1e-3 they often settle on predicting one
#: class, so they start at 1e-4 too and the new-run dialog warns about a higher rate (#981).
_NO_BATCH_NORM = ("VGG", "AlexNet")
#: License of the code of each family, as its project publishes it (#4099); Ultralytics also licenses its
#: weights AGPL-3.0. Where a family does not state the license of its pretrained weights, none is given here.
FAMILY_LICENCES: dict[str, tuple[str, str]] = {
    "torchvision": ("BSD-3-Clause", ""),
    "timm": ("Apache-2.0", ""),
    "smp": ("MIT", ""),
    "transformers": ("Apache-2.0", ""),
    "ultralytics": ("AGPL-3.0", "AGPL-3.0"),
}


def without_batch_norm(arch: str, variant: str) -> bool:
    """Whether a classification network is one of the deep ones without batch normalization (#981).

    Args:
        arch: the architecture (``VGG``, ``AlexNet``...).
        variant: its variant (``16``, ``16 BN``...): a ``BN`` variant has batch normalization.

    Returns:
        True for AlexNet and the VGG variants without ``BN``.
    """
    return arch in _NO_BATCH_NORM and "BN" not in variant.split()


@dataclass(frozen=True)
class ModelSpec:
    """A model a project can train.

    Attributes:
        id: stable identifier (also the weights name where there is one).
        label: name shown to people.
        types: project types that offer it.
        family: ``torchvision``, ``timm``, ``smp`` (segmentation_models_pytorch), ``transformers`` (Hugging
            Face) or ``ultralytics``.
        task_kind: classification, regression, detection, semantic, instance or keypoints.
        packages: pip requirement names the training environment needs.
        image_size: default input size (pixels, square).
        supports_pretrained: whether transfer learning / fine-tuning are possible.
        notes: one line (license, caveats).
        params: model-specific hyperparameters.
        defaults: replacements for the default of common parameters (for example ``lr``).
        limits: replacements for the (min, max) of common parameters, where the model accepts less
            (for example a fixed input size).
        choices: replacements for the choices of common parameters, where the model's library offers
            fewer (Ultralytics has only the cosine and the constant learning-rate schedules).
        arch: architecture or generation the dialog groups by (``ResNet``, ``YOLO11``...).
        variant: size or variant inside the architecture (``50``, ``n``...); empty when it has only one.
        experimental: offered, but not as reliable as the others (the dialog says so).
        params_m: parameters of the network, in millions (``None`` when not known).
        file_mb: size of the pretrained weights file as the publisher states it, in MiB (``None``: estimated
            from the parameters, four bytes each); ``as_dict`` turns it into MB (10^6 bytes, as the screen
            says it).
        builder: the name the library builds it by, when it differs from ``id`` (two families have a
            network of the same name: torchvision's EfficientNet-B0 is ``tv_efficientnet_b0`` here).
        multiples: what a common parameter must be a multiple of for this model (``{"image_size": 32}``).
        without: common parameters this model does not offer (its library has no such setting).
        weights_licence: license of the pretrained weights when it differs from the family's
            (:data:`FAMILY_LICENCES`), for example ``other`` for weights the Hugging Face Hub lists so.
    """

    id: str
    label: str
    types: tuple[str, ...]
    family: str
    task_kind: str
    packages: tuple[str, ...]
    image_size: int
    supports_pretrained: bool = True
    notes: str = ""
    params: tuple[ParamSpec, ...] = ()
    defaults: dict[str, Any] = field(default_factory=dict)
    limits: dict[str, tuple[float, float]] = field(default_factory=dict)
    choices: dict[str, tuple[str, ...]] = field(default_factory=dict)
    arch: str = ""
    variant: str = ""
    experimental: bool = False
    params_m: float | None = None
    file_mb: float | None = None
    builder: str = ""
    multiples: dict[str, int] = field(default_factory=dict)
    without: tuple[str, ...] = ()
    weights_licence: str = ""

    @property
    def display_name(self) -> str:
        """The name the model lists show (architecture and variant, as the Models page writes it).

        Returns:
            ``arch`` and ``variant`` joined by a space, or ``label`` when the model has no architecture.
        """
        return " ".join(part for part in (self.arch, self.variant) if part) or self.label

    @property
    def library_name(self) -> str:
        """The name the library (torchvision, timm, Ultralytics) builds this model by.

        Returns:
            ``builder``, or the id when the two are the same.
        """
        return self.builder or self.id

    @property
    def export_formats(self) -> tuple[str, ...]:
        """The formats a saved model of this kind can be exported to (docs/TRAINING.md, Export).

        Returns:
            ``EXPORT_FORMATS`` for the kinds of ``EXPORT_KINDS``, else nothing.
        """
        return EXPORT_FORMATS if self.task_kind in EXPORT_KINDS else ()

    def param_specs(self) -> list[ParamSpec]:
        """Common parameters (but those in ``without``) with this model's defaults and limits, then its own.

        Returns:
            The effective specs, in the order the form shows them; a detection or instance segmentation model
            ends with the tile settings (``TILE_PARAMS``).
        """
        out = []
        for spec in COMMON_PARAMS:
            if spec.name in self.without:
                continue
            default = (
                self.image_size if spec.name == "image_size" else self.defaults.get(spec.name, spec.default)
            )
            low, high = self.limits.get(spec.name, (spec.min, spec.max))
            choices = self.choices.get(spec.name, spec.choices)
            multiple = self.multiples.get(spec.name, spec.multiple)
            out.append(replace(spec, default=default, min=low, max=high, choices=choices, multiple=multiple))
        return out + list(self.params) + (list(TILE_PARAMS) if self.task_kind in TILE_KINDS else [])

    def param(self, name: str) -> ParamSpec | None:
        """One parameter by name (common or model-specific).

        Args:
            name: the parameter's key in ``params``.

        Returns:
            Its effective spec, or ``None`` when this model has no such parameter.
        """
        return next((p for p in self.param_specs() if p.name == name), None)

    def default_metric(self) -> str:
        """Default selection metric of this model's kind of task.

        Returns:
            A metric name of :data:`METRICS`.
        """
        return METRICS[self.task_kind][1]

    def as_dict(self) -> dict[str, Any]:
        """JSON-ready form, with the effective parameter specs and selection metrics.

        Returns:
            The model as plain data for the API.
        """
        metrics, default = METRICS[self.task_kind]
        return {
            "id": self.id,
            "label": self.label,
            "types": list(self.types),
            "family": self.family,
            "task_kind": self.task_kind,
            "packages": list(self.packages),
            "image_size": self.image_size,
            "supports_pretrained": self.supports_pretrained,
            "notes": self.notes,
            "params": [p.as_dict() for p in self.param_specs()],
            "metrics": list(metrics),
            "default_metric": default,
            "lower_metrics": [m for m in metrics if lower_is_better(m)],
            "arch": self.arch or self.label,
            "variant": self.variant,
            "experimental": self.experimental,
            "licence": self.licence(),
            "params_m": self.params_m,
            "file_mb": self._file_mb(),
            "export_formats": list(self.export_formats),
            # the dialog warns about Adam/AdamW at a high learning rate on these networks (#981)
            "no_batch_norm": self.task_kind == "classification"
            and without_batch_norm(self.arch, self.variant),
        }

    def licence(self) -> dict[str, str | None]:
        """The license of the code of the model's family and of its weights, as the screen states them.

        Returns:
            ``code`` (``None`` for a family not in :data:`FAMILY_LICENCES`) and ``weights`` (``None`` when not
            stated).
        """
        code, weights = FAMILY_LICENCES.get(self.family, ("", ""))
        return {"code": code or None, "weights": self.weights_licence or weights or None}

    def _file_mb(self) -> float | None:
        """The size of the weights file: the published one, else float32 weights (four bytes per parameter).

        Returns:
            Size in MB (10^6 bytes, as every size on the screen), or ``None`` when neither the file size nor
            the parameters are known.
        """
        if self.file_mb is not None:
            return round(self.file_mb * 2**20 / 1e6, 1)
        return None if self.params_m is None else round(self.params_m * 4, 1)


COMMON_PARAMS: tuple[ParamSpec, ...] = (
    ParamSpec("epochs", "int", 10, 1, 1000, help="Passes over the training images."),
    ParamSpec("batch_size", "int", 8, 1, 512, help="Images per step (small suits a CPU)."),
    ParamSpec(
        "accumulate",
        "int",
        1,
        1,
        64,
        help="Batches whose gradients add up before each optimizer step: the effective batch is the batch "
        "size times this, with the memory of one batch. Ultralytics: 1 keeps its own nominal batch "
        "of 64.",
    ),
    ParamSpec("lr", "float", 0.001, 1e-6, 1.0, help="Learning rate."),
    ParamSpec("optimizer", "choice", "adamw", choices=("sgd", "adam", "adamw"), help="Optimizer."),
    ParamSpec("weight_decay", "float", 0.0001, 0.0, 1.0, help="Weight decay (regularisation)."),
    ParamSpec(
        "grad_clip",
        "float",
        0.0,
        0.0,
        100.0,
        help="Largest norm of the gradients: above it they are scaled down before the step (0 = off); "
        "steadies a training whose loss jumps.",
    ),
    ParamSpec(
        "ema",
        "bool",
        False,
        help="Keep a moving average of the weights (EMA): evaluation and the saved model use it; steadier "
        "with little data.",
    ),
    ParamSpec(
        "scheduler",
        "choice",
        "cosine",
        choices=SCHEDULERS,
        help="Learning rate schedule: none, cosine, step (/10 every third of the epochs), onecycle (up, then "
        "down; it has its own warmup) or plateau (/10 when the selection metric stops improving).",
    ),
    ParamSpec(
        "warmup_epochs",
        "int",
        0,
        0,
        50,
        help="Epochs over which the learning rate rises from almost 0 (0 = off); steadies fine-tuning.",
    ),
    ParamSpec("image_size", "int", 224, 32, 2048, help="Side of the square input, in pixels."),
    ParamSpec(
        "resize",
        "choice",
        "stretch",
        choices=RESIZE_POLICIES,
        help="How a photo becomes the square input: stretch (the proportions change), letterbox (bands "
        "fill the rest) or center_crop (the edges are cut). Evaluation, pre-annotation and export use the "
        "same rule.",
    ),
    ParamSpec(
        "augmentation",
        "choice",
        "light",
        choices=("none", "light", "standard", "strong", "custom"),
        help="How much the training images are varied: a preset list of techniques, or custom (the list "
        "of the run's 'augmentations' option).",
    ),
    ParamSpec(
        "patience", "int", 0, 0, 100, help="Stop after this many epochs without improvement (0 = off)."
    ),
    ParamSpec(
        "amp",
        "choice",
        "auto",
        choices=("auto", "on", "off"),
        help="Mixed precision (float16) on a CUDA GPU: faster and lighter. auto and on use it on CUDA only; "
        "the CPU and Apple GPUs train in full precision.",
    ),
    ParamSpec("seed", "int", 42, 0, 2**31 - 1, help="Random seed (same seed, same data order)."),
    ParamSpec(
        "deterministic",
        "bool",
        False,
        help="Deterministic algorithms where PyTorch has them: the same configuration gives the same results "
        "on the same computer (slower on a GPU; on the CPU training is already repeatable).",
    ),
    ParamSpec(
        "fold_epoch",
        "choice",
        "best",
        choices=("best", "last"),
        help="The epoch a training keeps: best (by its own validation) or last (no choice by the validation, "
        "so the mean over the folds of a K-fold run is not optimistic).",
    ),
    ParamSpec(
        "start",
        "choice",
        "transfer",
        choices=STARTS,
        help="transfer: pretrained, only the head trains; finetune: pretrained, all trains; scratch: random.",
    ),
    ParamSpec(
        "backbone_lr_factor",
        "float",
        0.1,
        0.001,
        1.0,
        help="Fine-tuning: the backbone learns at lr times this factor.",
    ),
)
LABEL_SMOOTHING = ParamSpec(
    "label_smoothing", "float", 0.0, 0.0, 0.5, help="Softens the target classes.", group="model"
)
CLASS_WEIGHTS = ParamSpec(
    "class_weights",
    "choice",
    "none",
    choices=("none", "inverse"),
    help="inverse: rare classes weigh more in the loss (inverse of their frequency in the training part).",
    group="model",
)
SAMPLING = ParamSpec(
    "sampling",
    "choice",
    "uniform",
    choices=("uniform", "balanced", "repeat_factor"),
    help="How the training images are drawn: uniform (each once per epoch), balanced (every class about as "
    "often: images of rare classes come up more) or repeat_factor (images with a rare class are repeated, "
    "LVIS style). The validation and test parts are not touched.",
    group="model",
)
CLS_LOSS = ParamSpec(
    "loss",
    "choice",
    "cross_entropy",
    choices=("cross_entropy", "focal"),
    help="focal: counts the easy examples less, for imbalanced classes.",
    group="model",
)
FOCAL_GAMMA = ParamSpec(
    "focal_gamma",
    "float",
    2.0,
    0.0,
    5.0,
    help="Focal loss: how much easy examples are discounted.",
    group="model",
)
REG_LOSS = ParamSpec(
    "loss",
    "choice",
    "mse",
    choices=("mse", "mae", "huber"),
    help="mse: squared error; mae: absolute error, less pulled by outliers; huber: squared near the value, "
    "absolute far from it.",
    group="model",
)
HUBER_DELTA = ParamSpec(
    "huber_delta",
    "float",
    1.0,
    0.01,
    10.0,
    help="Huber loss: where it turns from squared to absolute, in standard deviations of the target.",
    group="model",
)
SEG_LOSS = ParamSpec(
    "loss",
    "choice",
    "cross_entropy",
    choices=("cross_entropy", "dice", "cross_entropy_dice"),
    help="dice and cross_entropy_dice make small classes count (a model that only predicts background).",
    group="model",
)
TRAINABLE_LAYERS = ParamSpec(
    "trainable_backbone_layers",
    "int",
    3,
    0,
    5,
    help="Backbone stages that train in fine-tuning.",
    group="model",
)
SCORE_THRESH = ParamSpec(
    "score_thresh", "float", 0.05, 0.0, 1.0, help="Lowest score a prediction needs to be kept.", group="model"
)
MOSAIC = ParamSpec("mosaic", "bool", True, help="Mosaic augmentation (four images in one).", group="model")
CLOSE_MOSAIC = ParamSpec(
    "close_mosaic", "int", 2, 0, 100, help="Turn mosaic off for the last N epochs.", group="model"
)
#: Tiles of large photos (#331): off at 0; the size is best near the model's input size.
TILE_PARAMS: tuple[ParamSpec, ...] = (
    ParamSpec(
        "tile_size",
        "int",
        0,
        0,
        4096,
        help="Train on square tiles of this many pixels cut from the photos (0 = whole photos): small "
        "objects keep their pixels. Best near the input size; pre-annotation then uses the same tiles.",
        group="model",
        multiple=32,
    ),
    ParamSpec(
        "tile_overlap",
        "float",
        0.2,
        0.0,
        0.5,
        help="Share of a tile the next one covers again, so an object on a border is whole in one of them.",
        group="model",
    ),
    ParamSpec(
        "tile_min_visible",
        "float",
        0.25,
        0.0,
        1.0,
        help="An object cut by a tile stays in it when at least this share of it is inside; smaller pieces "
        "are left out.",
        group="model",
    ),
)
#: Names of the tile settings.
TILE_PARAM_NAMES = tuple(p.name for p in TILE_PARAMS)
TV = TORCH_PACKAGES
TIMM = (*TORCH_PACKAGES, "timm")
ULTRA = ("ultralytics",)
SMP = (*TORCH_PACKAGES, "segmentation-models-pytorch")
HF = HF_PACKAGES
TRANSFORMER = {"lr": 0.0001}
#: Detectors keep the proportions of the photo by default (torchvision's own resize did too).
TV_DET = {
    "optimizer": "sgd",
    "lr": 0.005,
    "batch_size": 4,
    "weight_decay": 0.0005,
    "resize": "letterbox",
    "warmup_epochs": 1,  # detectors from COCO weights need a ramp (they had a fixed one before)
}
TV_SEG = {"lr": 0.0001, "batch_size": 4}
#: Ultralytics trains deterministically unless told otherwise: its default is kept (#327).
YOLO_DEFAULTS = {
    "optimizer": "sgd",
    "lr": 0.01,
    "batch_size": 8,
    "weight_decay": 0.0005,
    "deterministic": True,
}
#: Ultralytics decays the learning rate linearly or with a cosine (``cos_lr``); ``none`` keeps it constant.
YOLO_CHOICES: dict[str, tuple[str, ...]] = {"scheduler": ("none", "cosine")}
#: Ultralytics trains the whole network at one learning rate: no backbone factor to offer (#666); it always
#: keeps an EMA of the weights and clips the gradients at a norm of 10 by itself, so those options are not
#: offered either (#330).
YOLO_WITHOUT = ("backbone_lr_factor", "grad_clip", "ema")
FIXED_320: dict[str, tuple[float, float]] = {"image_size": (320, 320)}
