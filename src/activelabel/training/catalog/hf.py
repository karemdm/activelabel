"""The Hugging Face transformer models."""

from __future__ import annotations

from dataclasses import replace

from activelabel.training.catalog.smp import SMP_LIMITS
from activelabel.training.catalog.types import (
    CLASS_WEIGHTS,
    HF,
    SAMPLING,
    SCORE_THRESH,
    SEG_LOSS,
    TRAINABLE_LAYERS,
    ModelSpec,
)

#: Hugging Face transformers models (#606): ``(architecture key, checkpoint, architecture, variant, project
#: type, kind, input size, parameters in millions)``. The checkpoints are public and not gated on the Hub.
#: Mask2Former sizes (#671): Swin-T and Swin-S as the Hub's model pages give them, Swin-B from the paper
#: (arXiv 2112.01527, the "#params." of the COCO instance segmentation table).
HF_MODELS = (
    *(
        (
            "segformer",
            f"nvidia/mit-b{k}",
            "SegFormer (transformers)",  # the smp family has SegFormers too (#671)
            f"B{k}",
            "segmentation",
            "semantic",
            512,
            m,
        )
        for k, m in enumerate((3.8, 13.7, 27.5, 47.3, 64.1, 84.7))
    ),
    ("detr", "facebook/detr-resnet-50", "DETR", "ResNet-50", "detection", "detection", 640, 41.3),
    ("detr", "facebook/detr-resnet-101", "DETR", "ResNet-101", "detection", "detection", 640, 60.2),
    ("rtdetr", "PekingU/rtdetr_r18vd", "RT-DETR", "R18", "detection", "detection", 640, 20.0),
    ("rtdetr", "PekingU/rtdetr_r34vd", "RT-DETR", "R34", "detection", "detection", 640, 31.0),
    ("rtdetr", "PekingU/rtdetr_r50vd", "RT-DETR", "R50", "detection", "detection", 640, 42.0),
    ("rtdetr", "PekingU/rtdetr_r101vd", "RT-DETR", "R101", "detection", "detection", 640, 76.0),
    *(
        (
            "mask2former",
            f"facebook/mask2former-swin-{s}-coco-instance",
            "Mask2Former",
            v,
            "segmentation",
            "instance",
            640,
            m,
        )
        for s, v, m in (("tiny", "Swin-T", 47.5), ("small", "Swin-S", 68.8), ("base", "Swin-B", 107.0))
    ),
)
#: Weights whose license on the Hub is "other" (NVIDIA's SegFormer, Meta's Mask2Former): read it before use.
_OTHER_LICENCE = ("segformer", "mask2former")
_HF_LICENCE_NOTE = "The Hub lists these weights' license as 'other': read it before any commercial use."
_HF_OBJECT = {
    "optimizer": "adamw",
    "lr": 0.0001,
    "batch_size": 4,
    "weight_decay": 0.0001,
    "resize": "letterbox",
}
_HF_SEG = {"optimizer": "adamw", "lr": 0.00006, "batch_size": 4}
#: The whole encoder of a transformers detector trains in fine-tuning: the number of stages is fixed.
_HF_TRAINABLE = replace(
    TRAINABLE_LAYERS,
    default=5,
    min=5,
    max=5,
    help="transformers models train their whole encoder in fine-tuning.",
)


def hf_spec(entry: tuple[str, str, str, str, str, str, int, float | None]) -> ModelSpec:
    """A Hugging Face transformers model, trained by the segmentation or the detection worker.

    Args:
        entry: a row of :data:`HF_MODELS`.

    Returns:
        The model spec: id ``hf_<architecture>_<checkpoint name>``, built as ``<architecture>:<checkpoint>``.
    """
    key, checkpoint, arch, variant, ptype, kind, size, millions = entry
    name = checkpoint.split("/")[-1].replace("-", "_").lower()
    semantic = kind == "semantic"
    return ModelSpec(
        f"hf_{key}_{name}",
        f"{arch} {variant}",
        (ptype,),
        "transformers",
        kind,
        HF,
        size,
        notes=_HF_LICENCE_NOTE if key in _OTHER_LICENCE else "",
        weights_licence="other" if key in _OTHER_LICENCE else "",
        params=(CLASS_WEIGHTS, SAMPLING, SEG_LOSS) if semantic else (_HF_TRAINABLE, SCORE_THRESH, SAMPLING),
        defaults=_HF_SEG if semantic else _HF_OBJECT,
        limits=SMP_LIMITS if semantic else {},
        arch=arch,
        variant=variant,
        params_m=millions,
        builder=f"{key}:{checkpoint}",
    )
