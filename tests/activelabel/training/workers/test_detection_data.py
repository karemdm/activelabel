"""The images and targets of the detection worker (``detection_data.py``)."""

import pytest
from PIL import Image
from sample_images import make_image
from worker_loader import load_worker


@pytest.fixture(scope="module")
def d():
    return load_worker("detection_data")


def test_targets(d):
    item = {
        "path": "x",
        "objects": [
            {"label": 1, "bbox": [0.1, 0.2, 0.5, 0.5]},
            {"label": 0, "polygons": [[[0.0, 0.0], [0.5, 0.0], [0.5, 0.5]]]},
            {"label": 0, "bbox": [0.1, 0.1, 0.0, 0.0]},  # no area: dropped
        ],
    }
    t = d.build_target(item, 100, 50, "detection", 0)
    assert t["boxes"].tolist() == [[10.0, 10.0, 60.0, 35.0], [0.0, 0.0, 50.0, 25.0]]
    assert t["labels"].tolist() == [2, 1] and "masks" not in t
    t = d.build_target(item, 100, 50, "instance", 0)
    assert t["masks"].shape == (2, 50, 100) and t["masks"][1].sum() > 0 and t["masks"][1, 40, 90] == 0
    empty = d.build_target({"path": "x", "objects": []}, 10, 8, "instance", 0)
    assert empty["boxes"].shape == (0, 4) and empty["masks"].shape == (0, 8, 10)


def test_polygon_mask_size(d):
    mask = d.polygon_mask([[[0, 0], [1, 0], [1, 1], [0, 1]]], 7, 5)
    assert mask.shape == (5, 7) and mask.sum() >= 30
    assert d.polygon_mask(None, 7, 5).sum() == 0


def test_polygon_mask_fills_a_square_with_pixel_edges_like_pycocotools(d):
    """#879: edges on 50 and 60 are 10 x 10 pixels (pycocotools); PIL drew 11 x 11 = 121."""
    mask = d.polygon_mask([[[0.5, 0.5], [0.6, 0.5], [0.6, 0.6], [0.5, 0.6]]], 100, 100)
    assert mask.sum() == 100 and mask[50:60, 50:60].all()


def test_keypoints(d):
    arr = d.keypoints_array([[0.5, 0.5, 2], [0.1, 0.1, 0]], 3, 10, 20)
    assert arr.tolist() == [[5.0, 10.0, 2.0], [0.0, 0.0, 0.0], [0.0, 0.0, 0.0]]
    item = {"path": "x", "objects": [{"label": 0, "keypoints": [[0.2, 0.2, 2], [0.4, 0.6, 1]]}]}
    t = d.build_target(item, 10, 10, "keypoints", 3)
    assert t["keypoints"].shape == (1, 3, 3) and t["boxes"].tolist() == [[2.0, 2.0, 4.0, 6.0]]


def test_dataset_flips_the_image_and_its_boxes(d, tmp_path):
    torch = pytest.importorskip("torch")
    image = make_image(tmp_path / "i.png", fmt="PNG")
    item = {"path": str(image), "objects": [{"label": 0, "bbox": [0.1, 0.1, 0.5, 0.5]}]}
    tensor, target = d.DetectionDataset([item], "detection", 0)[0]
    assert tensor.shape[0] == 3 and target["boxes"].shape == (1, 4) and target["labels"].tolist() == [1]
    flip = [{"name": "hflip", "params": {"p": 1.0}}]
    flipped_tensor, flipped = d.DetectionDataset([item], "detection", 0, flip)[0]
    width = tensor.shape[2]
    x1, y1, x2, y2 = target["boxes"][0].tolist()
    assert flipped["boxes"][0].tolist() == pytest.approx([width - x2, y1, width - x1, y2], abs=1e-4)
    assert torch.allclose(flipped_tensor, tensor.flip(-1), atol=1e-5)


def test_dataset_fits_the_photo_and_its_boxes(d, tmp_path):
    Image.new("RGB", (200, 100)).save(tmp_path / "wide.png")
    item = {"path": str(tmp_path / "wide.png"), "objects": [{"label": 0, "bbox": [0.25, 0.25, 0.5, 0.5]}]}
    tensor, target = d.DetectionDataset([item], "detection", 0, None, 50, "letterbox")[0]
    assert tuple(tensor.shape) == (3, 50, 50)
    assert target["boxes"][0].tolist() == pytest.approx([12.5, 18.5, 37.5, 31], abs=0.6)


def test_visible_size_leaves_out_the_letterbox_bands(d):
    """#886: the object sizes are relative to the photo, not to the bands letterbox adds."""
    assert d.visible_size((64, 32, 0, 16), 64) == (64, 32)  # an 80 x 40 photo letterboxed into 64 x 64
    assert d.visible_size((128, 64, -32, 0), 64) == (64, 64)  # the same photo center-cropped


def test_the_training_loader_never_ends_with_one_image(d):
    """#998: SSDlite failed on a last batch of 1 image (batch norm)."""
    items = [{"path": "x.png", "boxes": [], "labels": []}] * 5
    gen = d.torch.Generator()
    assert len(d.make_loader(items, True, "detection", 0, [], 64, "stretch", 4, 0, gen)) == 1
    assert len(d.make_loader(items, False, "detection", 0, [], 64, "stretch", 4, 0, gen)) == 2


def test_the_loader_processes_last_the_whole_training(d):
    """#3501: new loader processes at every epoch cost seconds on Windows; without processes there is none."""
    items = [{"path": "x.png", "boxes": [], "labels": []}] * 5
    gen = d.torch.Generator()
    assert d.make_loader(items, True, "detection", 0, [], 64, "stretch", 4, 2, gen).persistent_workers
    assert not d.make_loader(items, True, "detection", 0, [], 64, "stretch", 4, 0, gen).persistent_workers


def test_polygon_mask_takes_the_holes_out(d):
    assert (
        d.polygon_mask([[[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]]], 10, 10).sum()
        - d.polygon_mask(
            [[[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]]],
            10,
            10,
            [[[0.4, 0.4], [0.6, 0.4], [0.6, 0.6], [0.4, 0.6]]],
        ).sum()
        == 4
    )
