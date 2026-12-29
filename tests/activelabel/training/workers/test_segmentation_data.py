"""The images and masks of the segmentation worker (``segmentation_data.py``)."""

import pytest
from PIL import Image
from segmentation_cases import CLASSES, SQUARE
from worker_loader import load_worker

from activelabel.training.catalog import augmentations


@pytest.fixture(scope="module")
def data():
    return load_worker("segmentation_data")


def test_rasterize_polygons_over_each_other(data):
    big = [[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0]]
    objs = [{"label": 0, "polygons": [big]}, {"label": "dog", "polygons": [SQUARE]}]
    mask = data.rasterize_mask(objs, 20, 20, CLASSES)
    assert mask.size == (20, 20)
    assert mask.getpixel((2, 2)) == 2  # the later object (dog) is on top
    assert mask.getpixel((15, 15)) == 1  # cat elsewhere


def test_rasterize_background_box_only_and_degenerate(data):
    objs = [
        {"label": 1, "bbox": [0.5, 0.5, 0.5, 0.5]},  # box only -> filled rectangle
        {"label": 0, "polygons": [[[0.0, 0.0], [0.1, 0.1]]]},  # 2 points: no polygon, no box -> skipped
        {"label": 0},
    ]
    mask = data.rasterize_mask(objs, 10, 10, CLASSES)
    assert mask.getpixel((0, 0)) == 0  # background
    assert mask.getpixel((7, 7)) == 2
    assert dict((v, c) for c, v in mask.getcolors())[2] == 25
    assert {v for _, v in mask.getcolors()} == {0, 2}
    assert data.count_box_only({"train": [{"objects": objs}], "val": [{"objects": [objs[0]]}]}) == 2


def test_rasterize_a_square_with_pixel_edges(data):
    """#879: a polygon with edges on 50 and 60 paints 10 x 10 pixels, as pycocotools (PIL painted 11 x 11)."""
    ring = [[0.5, 0.5], [0.6, 0.5], [0.6, 0.6], [0.5, 0.6]]
    mask = data.rasterize_mask([{"label": 0, "polygons": [ring]}], 100, 100, CLASSES)
    assert dict((v, c) for c, v in mask.getcolors())[1] == 100
    with pytest.raises(data.SpecError):
        data.rasterize_mask([{"label": "bird", "bbox": [0, 0, 1, 1]}], 4, 4, CLASSES)
    with pytest.raises(data.SpecError):
        data.class_id(5, CLASSES)


def test_dataset_applies_the_techniques_to_image_and_mask(data, tmp_path):
    torch = pytest.importorskip("torch")
    Image.new("RGB", (40, 30), (120, 120, 120)).save(tmp_path / "a.png")
    items = [{"path": str(tmp_path / "a.png"), "objects": [{"label": 0, "polygons": [SQUARE]}]}]
    plain = data.SegmentationDataset(items, CLASSES, 16, [])[0][1]
    assert plain[2, 2] == 1 and plain[14, 14] == 0
    for level in ("none", "light", "standard", "strong"):
        techniques = augmentations.preset(level, "semantic")
        image, mask = data.SegmentationDataset(items, CLASSES, 16, techniques)[0]
        assert image.shape == (3, 16, 16) and mask.shape == (16, 16)
        assert set(mask.unique().tolist()) <= {0, 1, data.IGNORE}  # nearest: no invented class values
    flip = [{"name": "hflip", "params": {"p": 1.0}}]
    flipped = data.SegmentationDataset(items, CLASSES, 16, flip)[0][1]
    assert torch.equal(flipped, plain.flip(-1))
    with pytest.raises(data.augment.AugmentError):
        data.SegmentationDataset(items, CLASSES, 16, [{"name": "mixup", "params": {"alpha": 0.2}}])[0]


def test_dataset_gives_the_image_and_its_class_mask(data, tmp_path):
    torch = pytest.importorskip("torch")
    Image.new("RGB", (32, 24), (200, 10, 10)).save(tmp_path / "a.png")
    items = [{"path": str(tmp_path / "a.png"), "objects": [{"label": 1, "polygons": [SQUARE]}]}]
    image, mask = data.SegmentationDataset(items, CLASSES, 16, None)[0]
    assert image.shape == (3, 16, 16) and mask.shape == (16, 16) and mask.dtype == torch.long
    assert set(mask.unique().tolist()) == {0, 2}


def test_letterbox_bands_are_ignored_in_the_mask(data, tmp_path):
    """#2847: the bands are not part of the photo: IGNORE, not background."""
    Image.new("RGB", (32, 16), (200, 10, 10)).save(tmp_path / "wide.png")
    full = [[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0]]
    items = [{"path": str(tmp_path / "wide.png"), "objects": [{"label": 0, "polygons": [full]}]}]
    _, mask = data.SegmentationDataset(items, CLASSES, 16, None, "letterbox")[0]
    assert mask[0, 8] == data.IGNORE and mask[8, 8] == 1 and mask[15, 8] == data.IGNORE
    _, stretched = data.SegmentationDataset(items, CLASSES, 16, None)[0]
    assert stretched[0, 8] == 1


def test_pixel_counts_leave_out_the_letterbox_bands(data, tmp_path):
    """#2847: a 32x16 photo letterboxed to 16x16 is 16x8 of photo; the 2 bands of 4 rows are not counted."""
    Image.new("RGB", (32, 16), (200, 10, 10)).save(tmp_path / "wide.png")
    full = [[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0]]
    items = [{"path": str(tmp_path / "wide.png"), "objects": [{"label": 1, "polygons": [full]}]}]
    stretched = data.pixel_counts(items, CLASSES, 16, "stretch")
    assert stretched == [0, 0, 256]
    boxed = data.pixel_counts(items, CLASSES, 16, "letterbox")
    assert boxed == [0, 0, 128]


def test_pixel_counts_draw_the_masks_on_the_photo_as_shown(data, tmp_path, monkeypatch):
    """The EXIF rotation swaps width and height before the masks are drawn (as the training loader does)."""
    sizes = []
    real = data.rasterize_mask
    monkeypatch.setattr(data, "rasterize_mask", lambda o, w, h, c: sizes.append((w, h)) or real(o, w, h, c))
    plain, turned = tmp_path / "plain.jpg", tmp_path / "turned.jpg"
    Image.new("RGB", (32, 16)).save(plain)
    exif = Image.Exif()
    exif[0x0112] = 6  # rotated 90 degrees: shown 16 wide and 32 tall
    Image.new("RGB", (32, 16)).save(turned, exif=exif)
    for path in (plain, turned):
        data.pixel_counts([{"path": str(path), "objects": []}], CLASSES, 16, "stretch")
    assert sizes == [(32, 16), (16, 32)]


def test_the_training_loader_never_ends_with_one_image(data):
    """#998: the guard segmentation had is now the shared one."""
    items = [{"path": "x.png", "regions": []}] * 5
    gen = data.torch.Generator()
    assert len(data.make_loader(items, None, True, ["a"], 64, "stretch", 4, 0, gen)) == 1
    assert len(data.make_loader(items, None, False, ["a"], 64, "stretch", 4, 0, gen)) == 2


def test_the_loader_processes_last_the_whole_training(data):
    """#3501: new loader processes at every epoch cost seconds on Windows; without processes there is none."""
    items = [{"path": "x.png", "regions": []}] * 5
    gen = data.torch.Generator()
    assert data.make_loader(items, None, True, ["a"], 64, "stretch", 4, 2, gen).persistent_workers
    assert not data.make_loader(items, None, True, ["a"], 64, "stretch", 4, 0, gen).persistent_workers


def test_rasterize_leaves_a_hole_to_the_object_below(data):
    big = [[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0]]
    objs = [
        {"label": 0, "polygons": [big]},
        {
            "label": 1,
            "polygons": [[[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]]],
            "holes": [[[0.4, 0.4], [0.6, 0.4], [0.6, 0.6], [0.4, 0.6]]],
        },
    ]
    mask = data.rasterize_mask(objs, 20, 20, CLASSES)
    assert mask.getpixel((10, 10)) == 1  # the hole shows the cat below
    assert mask.getpixel((4, 4)) == 2


class MaxRng:
    """Random source that always answers the largest value (a certain rotation by the largest angle)."""

    def random(self):
        return 0.0

    def uniform(self, low, high):
        return high

    def randint(self, low, high):
        return high


def test_rotated_corners_are_ignored_in_the_training_mask(data, tmp_path, monkeypatch):
    """#2847: the corners a rotation uncovers are IGNORE in the mask, and the photo keeps its class."""
    Image.new("RGB", (32, 32), (200, 10, 10)).save(tmp_path / "a.png")
    full = [[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0]]
    items = [{"path": str(tmp_path / "a.png"), "objects": [{"label": 0, "polygons": [full]}]}]
    rotation = augmentations.validate([{"name": "rotation", "params": {"degrees": 45.0}}], "semantic")
    real = data.augment.augment_pair
    monkeypatch.setattr(data.augment, "augment_pair", lambda *a, **k: real(*a, rng=MaxRng(), **k))
    _, mask = data.SegmentationDataset(items, CLASSES, 32, rotation, "stretch")[0]
    assert mask[0, 0] == data.IGNORE and mask[16, 16] == 1
    assert set(mask.unique().tolist()) == {1, data.IGNORE}
