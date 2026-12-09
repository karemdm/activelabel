"""hf"""

from activelabel.training.catalog import registry
from activelabel.training.catalog.registry import get_model


def test_transformers_offers_segformer_detr_rtdetr_and_mask2former():
    """#606 step 2: Hugging Face models, architecture and variant, built from their Hub checkpoint."""
    hf = [m for m in registry.MODELS if m.family == "transformers"]
    assert {m.arch for m in hf} == {"SegFormer (transformers)", "DETR", "RT-DETR", "Mask2Former"} and len(
        hf
    ) == 15
    assert {m.task_kind for m in hf} == {"semantic", "detection", "instance"}
    detr = get_model("hf_detr_detr_resnet_50")
    assert (detr.library_name, detr.types, "transformers" in detr.packages) == (
        "detr:facebook/detr-resnet-50",
        ("detection",),
        True,
    )
    assert detr.param("trainable_backbone_layers").min == detr.param("trainable_backbone_layers").max == 5
    assert (
        get_model("hf_segformer_mit_b0").task_kind == "semantic"
        and "other" in get_model("hf_segformer_mit_b0").notes
    )
    assert get_model("hf_mask2former_mask2former_swin_tiny_coco_instance").types == ("segmentation",)


def test_the_two_segformer_families_say_which_they_are():
    """#671: smp and transformers both have SegFormers; the name says the family."""
    smp, hf = get_model("smp_segformer_mit_b0"), get_model("hf_segformer_mit_b0")
    assert (smp.arch, smp.label) == ("SegFormer (smp)", "SegFormer (smp) MiT-B0")
    assert (hf.arch, hf.label) == ("SegFormer (transformers)", "SegFormer (transformers) B0")


def test_mask2former_sizes_are_the_published_ones_and_smp_parameters_stay_unknown():
    """#671: published sizes only; smp publishes encoder sizes, so only its file size is filled (#997)."""
    sizes = [
        get_model(f"hf_mask2former_mask2former_swin_{s}_coco_instance").params_m
        for s in ("tiny", "small", "base")
    ]
    assert sizes == [47.5, 68.8, 107.0]
    assert all(m.params_m is None for m in registry.MODELS if m.family == "smp")
