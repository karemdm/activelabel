"""Training on tiles (#331): the objects clipped to each tile and the dataset version cut into tiles."""

import pytest
from PIL import Image

from activelabel.core.errors import CodedError
from activelabel.training.inference import tiling


def test_settings_are_none_for_whole_photos():
    assert tiling.settings({}) is None and tiling.settings({"tile_size": 0}) is None
    assert tiling.settings({"tile_size": 640, "tile_overlap": 0.1, "tile_min_visible": 0.5}) == {
        "size": 640,
        "overlap": 0.1,
        "min_visible": 0.5,
    }


def test_a_box_is_clipped_to_its_tile_with_the_share_inside():
    # a 40x20 box at photo pixels (80, 10)-(120, 30), half inside the tile (0, 0)-(100, 100)
    box, visible = tiling.clip_box([0.4, 0.05, 0.2, 0.1], 200, 200, (0, 0, 100, 100))
    assert box == pytest.approx([0.8, 0.1, 0.2, 0.2]) and visible == pytest.approx(0.5)
    inside, whole = tiling.clip_box([0.6, 0.1, 0.1, 0.1], 200, 200, (100, 0, 200, 100))
    assert inside == pytest.approx([0.2, 0.2, 0.2, 0.2]) and whole == pytest.approx(1.0)
    assert tiling.clip_box([0.0, 0.0, 0.1, 0.1], 200, 200, (100, 100, 200, 200)) is None  # outside
    assert (
        tiling.clip_box([0.499, 0.0, 0.1, 0.1], 200, 200, (0, 0, 100, 100)) is None
    )  # a sliver under a pixel


def test_a_ring_is_clipped_to_the_tile():
    square = [(50.0, 50.0), (150.0, 50.0), (150.0, 150.0), (50.0, 150.0)]
    clipped = tiling.clip_ring(square, (0, 0, 100, 100))
    assert tiling.ring_area(clipped) == pytest.approx(2500.0)
    assert {(round(x), round(y)) for x, y in clipped} == {(50, 50), (100, 50), (100, 100), (50, 100)}
    assert tiling.clip_ring(square, (200, 200, 300, 300)) == []
    triangle = [(0.0, 0.0), (200.0, 0.0), (0.0, 200.0)]  # its long side crosses the tile
    assert tiling.ring_area(tiling.clip_ring(triangle, (50, 50, 150, 150))) == pytest.approx(5000.0)


def test_polygons_keep_the_rings_inside_relative_to_the_tile():
    rings = [
        [[0.25, 0.25], [0.75, 0.25], [0.75, 0.75], [0.25, 0.75]],
        [[0.9, 0.9], [0.95, 0.9], [0.95, 0.95]],
    ]
    kept, visible = tiling.clip_polygons(rings, 200, 200, (0, 0, 100, 100))
    assert len(kept) == 1  # the small triangle is in another tile
    assert sorted(map(tuple, kept[0])) == [
        pytest.approx((0.5, 0.5)),
        pytest.approx((0.5, 1.0)),
        pytest.approx((1.0, 0.5)),
        pytest.approx((1.0, 1.0)),
    ]
    assert visible == pytest.approx(2500.0 / (10000.0 + 50.0))  # the triangle is 10 x 10 px / 2
    assert tiling.clip_polygons(rings, 200, 200, (180, 0, 200, 20)) is None
    thin = [[[0.0, 0.0], [1.0, 0.0], [1.0, 0.501], [0.0, 0.501]]]
    assert tiling.clip_polygons(thin, 200, 200, (0, 100, 200, 200)) is None  # 0.2 px of it inside


def test_objects_below_the_visible_share_are_left_out_of_the_tile():
    objects = [
        {"label": 0, "bbox": [0.4, 0.05, 0.2, 0.1]},  # half inside
        {"label": 1, "bbox": [0.45, 0.2, 0.1, 0.1]},  # 50% too (x 90..110)
        {"label": 2, "bbox": [0.1, 0.1, 0.1, 0.1]},  # whole
        {"label": 3, "polygons": [[[0.1, 0.3], [0.2, 0.3], [0.2, 0.4]]]},  # whole triangle
        {"label": 4},  # no shape
    ]
    tile = (0, 0, 100, 100)
    assert [o["label"] for o in tiling.tile_objects(objects, 200, 200, tile, 0.6)] == [2, 3]
    assert [o["label"] for o in tiling.tile_objects(objects, 200, 200, tile, 0.49)] == [0, 1, 2, 3]


def _photo(path, size=(300, 100), suffix=".png"):
    file = path / f"photo{suffix}"
    Image.new("RGB", size, (20, 20, 20)).save(file)
    return str(file)


def _spec(path, tile_size=100, train_objects=None, val_objects=None, min_visible=0.25):
    one = [{"label": 0, "bbox": [0.1, 0.1, 0.05, 0.1]}]  # a small object in the first tile
    return {
        "seed": 7,
        "params": {"tile_size": tile_size, "tile_overlap": 0.0, "tile_min_visible": min_visible, "epochs": 1},
        "parts": {
            "train": [{"path": _photo(path), "objects": one if train_objects is None else train_objects}],
            "val": [
                {"path": _photo(path, suffix=".jpg"), "objects": one if val_objects is None else val_objects}
            ],
            "test": [],
        },
        "digest": "d",
    }


def test_a_run_without_tiles_keeps_its_spec(tmp_path):
    spec = _spec(tmp_path, tile_size=0)
    assert tiling.cut(spec, tmp_path / "tiles") is spec
    assert not (tmp_path / "tiles").exists()


def test_the_dataset_is_cut_into_tiles_and_the_empty_ones_thinned_in_training(tmp_path):
    spec = _spec(tmp_path)
    calls = []
    out = tiling.cut(spec, tmp_path / "tiles", lambda: calls.append(1))
    assert len(calls) == 2  # once per photo: cancelling stops between photos
    train, val = out["parts"]["train"], out["parts"]["val"]
    # three tiles of 100 px: the training keeps the one with the object and one empty tile of the two
    assert len(train) == 2 and len(val) == 3
    assert train[0]["objects"] == [{"label": 0, "bbox": pytest.approx([0.3, 0.1, 0.15, 0.1])}]
    assert train[1]["objects"] == []
    for item in train + val:
        with Image.open(item["path"]) as tile:
            assert tile.size == (100, 100)
    assert val[0]["path"].endswith(".jpg") and train[0]["path"].endswith(".png")
    assert out["tiling"] == {
        "size": 100,
        "overlap": 0.0,
        "min_visible": 0.25,
        "photos": {"train": 1, "val": 1, "test": 0},
        "tiles": {"train": 2, "val": 3, "test": 0},
    }
    assert out["digest"] == "d" and spec["parts"]["train"][0]["path"].endswith("photo.png")  # a new spec
    again = tiling.cut(spec, tmp_path / "again")
    assert [i["path"][-12:] for i in again["parts"]["train"]] == [i["path"][-12:] for i in train]  # the seed


def test_a_photo_without_objects_gives_one_training_tile(tmp_path):
    spec = _spec(tmp_path)
    spec["parts"]["train"].append({"path": spec["parts"]["train"][0]["path"], "objects": []})
    out = tiling.cut(spec, tmp_path / "tiles")
    assert len(out["parts"]["train"]) == 3


def test_tiles_that_lose_every_object_are_refused(tmp_path):
    with pytest.raises(CodedError) as error:
        tiling.cut(_spec(tmp_path, val_objects=[]), tmp_path / "tiles")
    assert error.value.code == "tiles_no_objects" and error.value.params == {"part": "val"}
    cut_in_half = [{"label": 0, "bbox": [0.3, 0.1, 0.1, 0.1]}]  # x 90..120 crosses the tile border at 100
    with pytest.raises(CodedError):
        tiling.cut(_spec(tmp_path, train_objects=cut_in_half, min_visible=0.9), tmp_path / "t2")


def test_an_unreadable_photo_is_refused(tmp_path):
    spec = _spec(tmp_path)
    bad = tmp_path / "bad.png"
    bad.write_text("not an image", encoding="utf-8")
    spec["parts"]["train"][0]["path"] = str(bad)
    with pytest.raises(CodedError) as error:
        tiling.cut(spec, tmp_path / "tiles")
    assert error.value.code == "tiles_unreadable_image"


def test_the_exif_rotation_is_applied_before_cutting(tmp_path):
    file = tmp_path / "turned.jpg"
    exif = Image.Exif()
    exif[0x0112] = 6  # shown turned by 90 degrees: 100 wide and 300 high
    Image.new("RGB", (300, 100)).save(file, exif=exif)
    spec = _spec(tmp_path)
    spec["parts"]["val"] = [{"path": str(file), "objects": [{"label": 0, "bbox": [0.1, 0.1, 0.1, 0.05]}]}]
    out = tiling.cut(spec, tmp_path / "tiles")
    assert out["parts"]["val"][0]["objects"][0]["bbox"] == pytest.approx([0.1, 0.3, 0.1, 0.15])
    assert len(out["parts"]["val"]) == 3


def test_holes_are_clipped_with_their_object_and_dropped_outside_the_tile():
    ring = [[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0]]
    inside, outside = [[0.1, 0.1], [0.2, 0.1], [0.2, 0.2]], [[0.8, 0.8], [0.9, 0.8], [0.9, 0.9]]
    (kept,) = tiling.tile_objects(
        [{"label": 0, "polygons": [ring], "holes": [inside, outside]}], 200, 200, (0, 0, 100, 100), 0.1
    )
    assert kept["holes"] == [[[0.2, 0.2], [0.4, 0.2], [0.4, 0.4]]]
    (bare,) = tiling.tile_objects(
        [{"label": 0, "polygons": [ring], "holes": [outside]}], 200, 200, (0, 0, 100, 100), 0.1
    )
    assert "holes" not in bare
