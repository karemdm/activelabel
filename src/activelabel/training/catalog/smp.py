"""The segmentation_models_pytorch models: decoders and encoders."""

from __future__ import annotations

from activelabel.training.catalog.types import CLASS_WEIGHTS, SAMPLING, SEG_LOSS, SMP, TV_SEG, ModelSpec

#: segmentation_models_pytorch decoders (#606): ``(class name, label)``; each is offered with every encoder of
#: :data:`SMP_ENCODERS` (Segformer with its own Mix Transformer encoders).
SMP_DECODERS = (
    ("Unet", "U-Net"),
    ("UnetPlusPlus", "U-Net++"),
    ("DeepLabV3Plus", "DeepLabV3+"),
    ("FPN", "FPN"),
    ("PSPNet", "PSPNet"),
    ("Linknet", "LinkNet"),
    ("MAnet", "MA-Net"),
    ("PAN", "PAN"),
    ("UPerNet", "UPerNet"),
)
#: Encoders with ImageNet weights in segmentation_models_pytorch: ``(encoder name, label)``.
SMP_ENCODERS = (("resnet34", "ResNet-34"), ("resnet50", "ResNet-50"), ("mobilenet_v2", "MobileNetV2"))
SMP_SEGFORMER_ENCODERS = (("mit_b0", "MiT-B0"), ("mit_b1", "MiT-B1"), ("mit_b2", "MiT-B2"))
#: What a run downloads for an smp model is its encoder's ImageNet weights (the decoder starts from random
#: weights), so the file size is the encoder's, in MiB (the catalog turns them into MB). ``params_m`` stays
#: empty: it would be the parameters of the whole network, which smp does not publish.
#: ResNet-34, ResNet-50 and MobileNetV2: the file sizes the torchvision model tables give for the ImageNet
#: checkpoints smp loads (https://pytorch.org/vision/stable/models.html).
#: MiT-B0/B1/B2: no file size is published; four bytes per parameter on the encoder parameters of Table 6 of
#: the SegFormer paper (Xie et al., 2021, arXiv:2105.15203): 3.4, 13.1 and 24.2 million.
_SMP_ENCODER_MB = {
    "resnet34": 83.3,
    "resnet50": 97.8,
    "mobilenet_v2": 13.6,
    "mit_b0": 13.0,
    "mit_b1": 50.0,
    "mit_b2": 92.3,
}
#: At least 128 pixels (an old limit of PAN, kept); smp also needs a multiple of 32 (:data:`_SMP_MULTIPLES`).
SMP_LIMITS: dict[str, tuple[float, float]] = {"image_size": (128, 2048)}
#: smp refuses sides that are not a multiple of the encoder's output stride: the form and the server say so
#: before anything is installed (#671; the worker checks it too).
_SMP_MULTIPLES = {"image_size": 32}


def _smp(decoder: str, decoder_label: str, encoder: str, encoder_label: str) -> ModelSpec:
    """A semantic segmentation model of segmentation_models_pytorch: a decoder on an encoder.

    Args:
        decoder: the smp class name (``Unet``...).
        decoder_label: the decoder's name shown to people (``U-Net``...).
        encoder: the smp encoder name (``resnet34``...).
        encoder_label: the encoder's name shown to people.

    Returns:
        The model spec: id ``smp_<decoder>_<encoder>``, built by smp as ``<decoder>:<encoder>``.
    """
    return ModelSpec(
        f"smp_{decoder.lower()}_{encoder}",
        f"{decoder_label} {encoder_label}",
        ("segmentation",),
        "smp",
        "semantic",
        SMP,
        512,
        params=(CLASS_WEIGHTS, SAMPLING, SEG_LOSS),
        defaults=TV_SEG,
        limits=SMP_LIMITS,
        multiples=_SMP_MULTIPLES,
        arch=decoder_label,
        variant=encoder_label,
        file_mb=_SMP_ENCODER_MB[encoder],
        builder=f"{decoder}:{encoder}",
    )


def smp_models() -> list[ModelSpec]:
    """The segmentation_models_pytorch models (trained by the segmentation worker).

    Returns:
        One spec per decoder and encoder.
    """
    out = [_smp(d, dl, e, el) for d, dl in SMP_DECODERS for e, el in SMP_ENCODERS]
    # the family in the name: the transformers family has SegFormers too (#671)
    return out + [_smp("Segformer", "SegFormer (smp)", e, el) for e, el in SMP_SEGFORMER_ENCODERS]
