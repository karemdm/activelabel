"""torchvision"""

import pytest

from activelabel.training.catalog import registry
from activelabel.training.catalog.registry import get_model


def test_every_torchvision_classifier_is_offered_grouped_by_architecture():
    """#618: all the torchvision classification networks, each with its architecture, variant and size."""
    classifiers = [
        m for m in registry.MODELS if m.task_kind == "classification" and m.family == "torchvision"
    ]
    assert len(classifiers) == 80 and len({m.id for m in registry.MODELS}) == len(registry.MODELS)
    archs = {m.arch for m in classifiers}
    for arch in (
        "ResNet",
        "ResNeXt",
        "Wide ResNet",
        "DenseNet",
        "VGG",
        "MobileNet",
        "EfficientNet",
        "EfficientNetV2",
        "RegNetX",
        "RegNetY",
        "ConvNeXt",
        "ViT",
        "Swin",
        "Swin V2",
        "MaxViT",
        "ShuffleNet V2",
        "SqueezeNet",
        "MNASNet",
        "GoogLeNet",
        "Inception",
        "AlexNet",
    ):
        assert arch in archs, arch
    sizes = {m.id: m.image_size for m in classifiers}
    assert (
        sizes["tv_efficientnet_b7"],
        sizes["efficientnet_v2_s"],
        sizes["inception_v3"],
        sizes["vit_h_14"],
    ) == (
        600,
        384,
        299,
        518,
    )
    assert (
        get_model("vit_h_14").param("image_size").min == 518 == get_model("vit_h_14").param("image_size").max
    )
    assert get_model("inception_v3").param("image_size").min == 75
    assert (
        get_model("vit_l_16").param("batch_size").default == 2
        and get_model("vgg16").param("batch_size").default == 4
    )
    assert get_model("resnet18").param("batch_size").default == 8


def test_the_catalogue_describes_architecture_variant_and_size_of_each_model():
    """The dialog builds family, architecture and variant fields from these (#632)."""
    for model in registry.MODELS:
        data = model.as_dict()
        assert data["arch"] and isinstance(data["variant"], str) and data["experimental"] is False
    resnet = get_model("resnet50").as_dict()
    assert (resnet["arch"], resnet["variant"], resnet["params_m"]) == ("ResNet", "50", 25.6)
    assert resnet["file_mb"] == pytest.approx(25.6 * 4e6 / 2**20, abs=0.1)
    assert get_model("maskrcnn_resnet50_fpn").as_dict()["arch"] == "Mask R-CNN"


def test_torchvision_and_timm_networks_of_the_same_name_have_their_own_ids():
    """timm's EfficientNet-B0 keeps its id (older runs); torchvision's is built by its own name."""
    timm_b0, tv_b0 = get_model("efficientnet_b0"), get_model("tv_efficientnet_b0")
    assert (timm_b0.family, timm_b0.library_name) == ("timm", "efficientnet_b0")
    assert (tv_b0.family, tv_b0.library_name, tv_b0.arch, tv_b0.variant) == (
        "torchvision",
        "efficientnet_b0",
        "EfficientNet",
        "B0",
    )
    assert get_model("resnet18").library_name == "resnet18"


def test_timm_offers_its_classification_families_under_its_own_ids():
    """#617: timm's families with arch and variant; a name torchvision also has gets ``timm_``."""
    timm = [m for m in registry.MODELS if m.family == "timm" and m.task_kind == "classification"]
    assert len(timm) >= 100 and all(m.task_kind == "classification" and "timm" in m.packages for m in timm)
    for arch in (
        "ResNet",
        "MobileNetV4",
        "EfficientNet",
        "GhostNet",
        "MobileViT",
        "ConvNeXt V2",
        "NFNet",
        "ViT",
        "DeiT",
        "Swin",
        "BEiT",
        "EVA-02",
        "CaiT",
        "CoAtNet",
        "MaxViT",
        "FastViT",
    ):
        assert any(m.arch == arch for m in timm), arch
    assert get_model("efficientnet_b0").family == get_model("efficientnet_b3").family == "timm"  # older runs
    assert (get_model("timm_resnet50").library_name, get_model("resnet50").family) == (
        "resnet50",
        "torchvision",
    )
    eva = get_model("eva02_base_patch14_448").param("image_size")
    assert eva.default == eva.min == eva.max == 448  # fixed position embeddings
    fastvit = get_model("fastvit_t8").param("image_size")
    assert fastvit.default == 256 and fastvit.min < 256


def test_regression_models_start_without_augmentation():
    """#2846: every preset changes some targets: regression starts at none, its classifier at light."""
    regression = registry.models_for("regression")
    assert regression
    assert {m.param("augmentation").default for m in regression} == {"none"}
    assert get_model("resnet18").param("augmentation").default == "light"
    assert get_model("reg_resnet18").param("lr").default == get_model("resnet18").param("lr").default
