"""The networks of the classification worker (``classification_model.py``)."""

import pytest
from worker_loader import load_worker

from activelabel.training.catalog.torchvision import _TV_CLASSIFIERS


@pytest.fixture(scope="module")
def networks():
    return load_worker("classification_model")


def test_head_path_finds_the_classifier_layer_of_each_architecture(networks):
    assert (
        networks.head_path("resnet18") == "fc" and networks.head_path("mobilenet_v3_large") == "classifier.3"
    )


@pytest.mark.parametrize(
    ("model_id", "layer"),
    [
        ("mobilenet_v2", "Linear"),
        ("squeezenet1_1", "Conv2d"),
        ("densenet121", "Linear"),
        ("shufflenet_v2_x0_5", "Linear"),
        ("mnasnet0_5", "Linear"),
        ("efficientnet_b0", "Linear"),
    ],
)
def test_build_model_replaces_the_head_of_each_architecture(networks, model_id, layer):
    """#618: every architecture's classifier layer is found and gets one output per class."""
    spec = {
        "classes": ["a", "b", "c"],
        "model": model_id,
        "family": "torchvision",
        "params": {"image_size": 96},
    }
    model, head = networks.build_model(spec, False)
    assert type(head).__name__ == layer
    model.eval()
    with networks.torch.no_grad():
        assert tuple(model(networks.torch.zeros(1, 3, 96, 96)).shape) == (1, 3)


def test_networks_with_auxiliary_heads_give_plain_logits_in_training(networks):
    spec = {
        "classes": ["a", "b"],
        "model": "googlenet",
        "family": "torchvision",
        "params": {"image_size": 96},
    }
    model, _ = networks.build_model(spec, False)
    model.train()
    assert isinstance(model(networks.torch.zeros(2, 3, 96, 96)), networks.torch.Tensor)  # no GoogLeNetOutputs


def skip_weight_download(networks, monkeypatch):
    """Let torchvision build "pretrained" networks offline: the weights are neither fetched nor loaded."""
    monkeypatch.setattr(networks.torchvision.models.WeightsEnum, "get_state_dict", lambda self, **kw: {})
    monkeypatch.setattr(networks.torch.nn.Module, "load_state_dict", lambda self, state, *a, **kw: None)


#: RegNets compute their layer widths with tensors, which a network built without memory ("meta") cannot
#: read: they are built for real, except the largest (2.6 GB of weights).
BUILT_FOR_REAL = "regnet"
TOO_LARGE = ("regnet_y_128gf",)


@pytest.mark.parametrize(
    ("model_id", "side"), [(entry[0], entry[5]) for entry in _TV_CLASSIFIERS if entry[0] not in TOO_LARGE]
)
def test_every_catalog_network_builds_with_pretrained_weights(networks, monkeypatch, model_id, side):
    """#993: GoogLeNet and Inception V3 failed with "transfer" (their weights need the auxiliary heads)."""
    skip_weight_download(networks, monkeypatch)
    spec = {"classes": ["a", "b"], "model": model_id, "family": "torchvision", "params": {"image_size": side}}
    with networks.torch.device("cpu" if model_id.startswith(BUILT_FOR_REAL) else "meta"):
        model, head = networks.build_model(spec, True)
    assert head.out_channels == 2 if isinstance(head, networks.torch.nn.Conv2d) else head.out_features == 2
    if model_id in networks.NO_AUX:
        assert model.aux_logits is False
        assert all(getattr(model, name) is None for name in networks.NO_AUX[model_id])


def test_a_pretrained_googlenet_gives_plain_logits_in_training(networks, monkeypatch):
    skip_weight_download(networks, monkeypatch)
    spec = {
        "classes": ["a", "b"],
        "model": "googlenet",
        "family": "torchvision",
        "params": {"image_size": 96},
    }
    model, _ = networks.build_model(spec, True)
    model.train()
    assert tuple(model(networks.torch.zeros(2, 3, 96, 96)).shape) == (2, 2)


def test_networks_with_a_fixed_input_refuse_another_size(networks):
    for model_id, side in (("vit_b_32", 224), ("vit_h_14", 518), ("maxvit_t", 224)):
        spec = {
            "classes": ["a"],
            "model": model_id,
            "family": "torchvision",
            "params": {"image_size": side + 32},
        }
        with pytest.raises(networks.SpecError, match=f"only takes {side} pixel"):
            networks.build_model(spec, False)


class FakeTimm:
    """Stands for the timm package: records what it builds."""

    def __init__(self, torch) -> None:
        self.torch, self.calls = torch, []

    def create_model(self, name, pretrained, num_classes=1000):
        self.calls.append((name, pretrained, num_classes))
        model = self.torch.nn.Sequential(self.torch.nn.Flatten(), self.torch.nn.Linear(12, num_classes))
        model.pretrained_cfg = {"mean": (0.5, 0.5, 0.5), "std": (0.5, 0.5, 0.5)}
        model.get_classifier = lambda: model[1]
        return model


def test_a_timm_model_is_built_by_its_timm_name_with_its_own_normalisation(networks, monkeypatch):
    """#617: the worker asks timm for the network and reads the mean and std its weights expect."""
    fake = FakeTimm(networks.torch)
    monkeypatch.setattr(networks, "timm", fake)
    spec = {"classes": ["a", "b"], "model": "resnet50", "family": "timm", "params": {"image_size": 224}}
    model, head = networks.build_model(spec, True)
    assert fake.calls == [("resnet50", True, 2)] and head is model[1]
    assert networks.normalisation(model) == ((0.5, 0.5, 0.5), (0.5, 0.5, 0.5))
    assert networks.normalisation(networks.torch.nn.Linear(2, 2)) == (networks.MEAN, networks.STD)


def test_an_imagenet_network_keeps_its_published_classifier(networks, monkeypatch):
    """#728: a public classification model is the network as published, with its 1000 ImageNet outputs."""
    fake = FakeTimm(networks.torch)
    monkeypatch.setattr(networks, "timm", fake)
    model = networks.imagenet_network({"model": "convnext_tiny", "family": "timm"})
    assert fake.calls == [("convnext_tiny", True, 1000)] and model[1].out_features == 1000
    asked = []
    monkeypatch.setattr(
        networks.torchvision.models, "tiny_net", lambda weights: asked.append(weights) or "net", raising=False
    )
    assert networks.imagenet_network({"model": "tiny_net", "family": "torchvision"}) == "net"
    assert asked == ["DEFAULT"]
    with pytest.raises(networks.SpecError, match="no model 'nope'"):
        networks.imagenet_network({"model": "nope", "family": "torchvision"})
    monkeypatch.setattr(networks, "timm", None)
    with pytest.raises(ImportError, match="timm is not installed"):
        networks.imagenet_network({"model": "convnext_tiny", "family": "timm"})
