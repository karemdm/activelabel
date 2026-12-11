"""The networks of the segmentation worker (``segmentation_model.py``)."""

import pytest
from segmentation_cases import CLASSES, FakeSmp
from worker_loader import load_worker


@pytest.fixture(scope="module")
def networks():
    return load_worker("segmentation_model")


def test_an_smp_model_is_built_by_decoder_and_encoder_and_answers_like_torchvision(networks, monkeypatch):
    """#606: ``Unet:resnet34`` becomes smp's Unet on resnet34; the output is ``{"out": logits}``."""
    fake = FakeSmp(networks.torch)
    monkeypatch.setattr(networks, "smp", fake)
    model = networks.build_model({"model": "Unet:resnet34", "family": "smp", "classes": CLASSES}, True)
    assert fake.calls == [("Unet", "resnet34", "imagenet", 3)]
    assert tuple(model(networks.torch.zeros(1, 3, 32, 32))["out"].shape) == (1, 3, 32, 32)
    assert networks.head_modules(model) == [model.net.decoder, model.net.segmentation_head]
    networks.build_model({"model": "FPN:mobilenet_v2", "family": "smp", "classes": CLASSES}, False)
    assert fake.calls[-1] == ("FPN", "mobilenet_v2", None, 3)


def test_a_voc_network_keeps_its_published_classifier(networks, monkeypatch):
    """#728: a public semantic model is the torchvision network as published (background + 20 VOC outputs)."""
    asked = []
    monkeypatch.setattr(
        networks.torchvision.models.segmentation,
        "lraspp_mobilenet_v3_large",
        lambda weights: asked.append(weights) or "net",
    )
    assert networks.voc_network({"model": "lraspp_mobilenet_v3_large"}) == "net" and asked == ["DEFAULT"]
    for name in ("nope", "fcn_resnet101"):  # unknown to torchvision, or not one of the worker's networks
        with pytest.raises(networks.SpecError, match="no segmentation model"):
            networks.voc_network({"model": name})


def test_smp_needs_its_package(networks, monkeypatch):
    monkeypatch.setattr(networks, "smp", None)
    with pytest.raises(networks.SpecError, match="not installed"):
        networks.build_model({"model": "Unet:resnet34", "family": "smp", "classes": CLASSES}, True)
