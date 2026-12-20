"""Grad-CAM maps with small networks built without pretrained weights (nothing is downloaded).

Each torchvision family with a target layer in the catalogue is checked on its smallest network; a timm
network is stood in for by a small module with ``forward_features`` and ``forward_head`` (timm is not
installed where these tests run).
"""

import json

import numpy as np
import pytest

torch = pytest.importorskip("torch")
pytest.importorskip("torchvision")

from PIL import Image  # noqa: E402

from activelabel.training.catalog.gradcam_layers import TARGET_LAYERS  # noqa: E402
from activelabel.training.workers import classification, gradcam  # noqa: E402
from activelabel.training.workers.common import SpecError  # noqa: E402

CLASSES = ["cat", "dog", "fox"]
SIZE = 64
#: The smallest torchvision network of each family that has a target layer.
SMALLEST = {
    "ResNet": "resnet18",
    "ResNeXt": "resnext50_32x4d",
    "Wide ResNet": "wide_resnet50_2",
    "RegNetX": "regnet_x_400mf",
    "RegNetY": "regnet_y_400mf",
    "EfficientNet": "efficientnet_b0",
    "EfficientNetV2": "efficientnet_v2_s",
    "MobileNet": "mobilenet_v3_small",
    "DenseNet": "densenet121",
    "ConvNeXt": "convnext_tiny",
    "VGG": "vgg11",
}


class TimmLike(torch.nn.Module):
    """A tiny network with timm's split: ``forward_features`` then ``forward_head``."""

    def __init__(self):
        super().__init__()
        self.stem = torch.nn.Conv2d(3, 8, 3, stride=2, padding=1)
        self.head = torch.nn.Linear(8, len(CLASSES))

    def forward_features(self, x):
        return torch.relu(self.stem(x))

    def forward_head(self, features):
        return self.head(features.mean(dim=(2, 3)))

    def forward(self, x):
        return self.forward_head(self.forward_features(x))


def build(model_id):
    torch.manual_seed(0)
    spec = {"model": model_id, "family": "torchvision", "classes": CLASSES, "params": {"image_size": SIZE}}
    return classification.build_model(spec, False)[0].eval()


def batch():
    return torch.rand(1, 3, SIZE, SIZE, generator=torch.Generator().manual_seed(1))


def test_every_torchvision_family_has_its_smallest_network_here():
    families = {arch for family, arch in TARGET_LAYERS if family == "torchvision"}
    assert families == set(SMALLEST)


@pytest.mark.parametrize("arch", sorted(SMALLEST))
def test_the_target_layer_of_each_torchvision_family_gives_a_map(arch):
    model = build(SMALLEST[arch])
    cam, probabilities = gradcam.class_map(model, TARGET_LAYERS[("torchvision", arch)], batch(), 1)
    assert cam.dim() == 4 and cam.shape[:2] == (1, 1) and cam.shape[2] > 1
    assert float(cam.min()) >= 0 and float(cam.max()) <= 1
    assert len(probabilities) == len(CLASSES) and sum(probabilities) == pytest.approx(1, abs=1e-4)


def test_a_timm_network_is_explained_by_its_features():
    torch.manual_seed(0)
    cam, _ = gradcam.class_map(TimmLike().eval(), gradcam.FEATURES, batch(), 0)
    assert tuple(cam.shape) == (1, 1, SIZE // 2, SIZE // 2)


def test_a_layer_the_network_lacks_or_without_a_map_is_refused():
    model = build("resnet18")
    with pytest.raises(SpecError, match="no layer"):
        gradcam.module_at(model, "layer9")
    with pytest.raises(SpecError, match="map of features"):
        gradcam.scores_and_features(model, "fc", batch())
    assert gradcam.module_at(model, "layer4.0") is model.layer4[0]


def test_the_map_goes_back_to_the_photo_with_its_resize_policy():
    photo = Image.new("RGB", (200, 100), (0, 0, 0))
    cam = torch.zeros(1, 1, 4, 4)
    cam[..., :, :2] = 1.0  # the left half of the input is hot
    for policy in ("stretch", "letterbox", "center_crop"):
        shown = gradcam.overlay(photo, cam, SIZE, policy, 100)
        assert shown.size == (100, 50)
    stretched = gradcam.overlay(photo, cam, SIZE, "stretch", 100)
    left, right = stretched.getpixel((10, 25)), stretched.getpixel((90, 25))
    assert left[0] > left[2] and right[2] > right[0]  # red where the map is high, blue where it is low


def test_the_colours_run_from_blue_to_red():
    rgb = gradcam.colour(np.array([[0.0, 0.5, 1.0]]))
    assert rgb[0, 0, 2] > rgb[0, 0, 0] and rgb[0, 2, 0] > rgb[0, 2, 2] and rgb[0, 1, 1] == 255


def test_a_saved_model_is_explained_for_its_prediction_and_the_labelled_class(tmp_path):
    model = build("resnet18")
    torch.save(
        {"state_dict": model.state_dict(), "image_size": SIZE, "resize": "letterbox"}, tmp_path / "best.pt"
    )
    paths = []
    for k, colour in enumerate([(200, 30, 30), (30, 200, 30)]):
        path = tmp_path / f"{k}.png"
        Image.new("RGB", (90, 60), colour).save(path)
        paths.append(path)
    (tmp_path / "bad.png").write_bytes(b"no")
    predicted = CLASSES[
        int(
            model(
                classification.eval_transform(SIZE, "letterbox")(
                    Image.open(paths[0]).convert("RGB")
                ).unsqueeze(0)
            ).argmax()
        )
    ]
    other = next(c for c in CLASSES if c != predicted)
    spec = {
        "checkpoint": str(tmp_path / "best.pt"),
        "worker": classification.__name__,
        "build": {
            "model": "resnet18",
            "family": "torchvision",
            "classes": CLASSES,
            "params": {"image_size": SIZE},
            "start": "scratch",
        },
        "classes": CLASSES,
        "layer": "layer4",
        "items": [
            {"id": "a", "path": str(paths[0]), "truth": other},
            {"id": "b", "path": str(paths[1]), "truth": None},
            {"id": "c", "path": str(tmp_path / "bad.png"), "truth": "cat"},
        ],
        "output_dir": str(tmp_path / "out"),
        "max_side": 45,
    }
    (tmp_path / "spec.json").write_text(json.dumps(spec))
    result = gradcam.explain(gradcam.load_spec(str(tmp_path / "spec.json")))
    first, second = result["images"]
    assert result["unreadable"] == 1
    assert first["predicted"] == predicted and first["truth"] == other and 0 < first["score"] <= 1
    assert first["files"] == {"predicted": "a_predicted.jpg", "truth": "a_truth.jpg"}
    assert set(second["files"]) == {"predicted"}
    with Image.open(tmp_path / "out" / "a_truth.jpg") as picture:
        assert picture.size == (45, 30)


def test_the_labelled_class_shares_the_picture_when_the_model_is_right(tmp_path):
    model = build("resnet18")
    photo = Image.new("RGB", (32, 32), (90, 90, 90))
    data = classification.eval_transform(SIZE, "stretch")(photo).unsqueeze(0)
    best = CLASSES[int(model(data).argmax())]
    item = {"id": "x", "path": "", "truth": best}
    found = gradcam.item_maps(model, "layer4", data, photo, item, CLASSES, tmp_path, (SIZE, "stretch", 32))
    assert found["files"] == {"predicted": "x_predicted.jpg", "truth": "x_predicted.jpg"}


def test_a_spec_without_its_fields_is_refused(tmp_path):
    (tmp_path / "spec.json").write_text(json.dumps({"checkpoint": "x"}))
    with pytest.raises(SpecError, match="lacks"):
        gradcam.load_spec(str(tmp_path / "spec.json"))
    assert gradcam.main(["gradcam.py", str(tmp_path / "spec.json")]) == 1


def test_only_the_images_the_model_gets_wrong_get_maps_up_to_the_count(tmp_path):
    model = build("resnet18")
    checkpoint = {"state_dict": model.state_dict(), "image_size": SIZE, "resize": "stretch"}
    torch.save(checkpoint, tmp_path / "best.pt")
    items = []
    for k, colour in enumerate([(200, 30, 30), (30, 200, 30), (30, 30, 200)]):
        path = tmp_path / f"{k}.png"
        Image.new("RGB", (40, 40), colour).save(path)
        data = classification.eval_transform(SIZE, "stretch")(Image.open(path).convert("RGB")).unsqueeze(0)
        best = CLASSES[int(model(data).argmax())]
        truth = best if k == 0 else next(c for c in CLASSES if c != best)
        items.append({"id": f"i{k}", "name": f"{k}.png", "path": str(path), "truth": truth})
    spec = {
        "checkpoint": str(tmp_path / "best.pt"),
        "worker": classification.__name__,
        "build": {
            "model": "resnet18",
            "family": "torchvision",
            "classes": CLASSES,
            "params": {"image_size": SIZE},
            "start": "scratch",
        },
        "classes": CLASSES,
        "layer": "layer4",
        "items": items,
        "output_dir": str(tmp_path / "out"),
        "count": 1,
        "only_wrong": True,
    }
    result = gradcam.explain(spec)
    assert [image["id"] for image in result["images"]] == ["i1"]
    assert result["images"][0]["name"] == "1.png"
