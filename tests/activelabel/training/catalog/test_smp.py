"""smp"""

import pytest

from activelabel.core.errors import CodedError
from activelabel.training.catalog import registry
from activelabel.training.catalog import types as catalog_types
from activelabel.training.catalog.registry import get_model


def test_smp_models_have_a_download_size():
    """#997: the download of an smp model is its encoder's weights, so no model leaves the size empty."""
    smp_models = [m for m in registry.MODELS if m.family == "smp"]
    assert all(m.as_dict()["file_mb"] for m in smp_models)
    assert get_model("smp_unet_resnet34").as_dict()["file_mb"] == 83.3  # the published checkpoint size
    assert get_model("smp_segformer_mit_b0").as_dict()["file_mb"] == round(3.4 * 4 * 1e6 / 2**20, 1)


def test_smp_offers_decoders_on_encoders_for_semantic_segmentation():
    """#606: the smp family, decoder as architecture and encoder as variant, installed only when used."""
    smp_models = [m for m in registry.MODELS if m.family == "smp"]
    assert len(smp_models) == 9 * 3 + 3 and all(m.task_kind == "semantic" for m in smp_models)
    unet = get_model("smp_unet_resnet34")
    assert (unet.arch, unet.variant, unet.library_name) == ("U-Net", "ResNet-34", "Unet:resnet34")
    assert "segmentation-models-pytorch" in unet.packages and unet.image_size % 32 == 0
    assert unet.param("image_size").min == 128
    assert all(m.param("image_size").multiple == 32 for m in smp_models)  # #671: refused before training
    with pytest.raises(CodedError) as refused:
        unet.param("image_size").check(300)
    assert refused.value.code == "param_not_multiple"
    assert get_model("smp_segformer_mit_b2").library_name == "Segformer:mit_b2"
    assert "smp" in catalog_types.FAMILIES
