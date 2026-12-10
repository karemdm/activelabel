"""Preview of the augmentation: the training's own functions, with the labels drawn where they moved."""

import json

import numpy as np
import pytest
from PIL import Image
from worker_loader import load_worker

WIDTH, HEIGHT = 96, 72
LEFT, RIGHT = (20, 30), (70, 30)  # pixel centres of keypoints 0 and 1
FLIP = [{"name": "hflip", "params": {"p": 1.0, "flip_pairs": [[0, 1]]}}]
GREY = (90, 90, 90)
HALF = [[[0.0, 0.0], [0.5, 0.0], [0.5, 1.0], [0.0, 1.0]]]  # the left half of the image


@pytest.fixture(scope="module")
def worker():
    """The preview worker (skipped without torch)."""
    return load_worker("augment_preview")


@pytest.fixture
def photo(tmp_path):
    """A grey photo on disk."""
    path = tmp_path / "photo.png"
    Image.new("RGB", (WIDTH, HEIGHT), GREY).save(path)
    return path


def spec_of(path, kind, out, **extra):
    """A preview spec of one pose: a box and two points (relative coordinates)."""
    points = [[x / WIDTH, y / HEIGHT, 2] for x, y in (LEFT, RIGHT)]
    item = {"path": str(path), "objects": [{"label": 0, "bbox": [0.1, 0.2, 0.7, 0.5], "keypoints": points}]}
    return {
        "kind": kind,
        "item": item,
        "classes": ["person"],
        "num_keypoints": 2,
        "augmentations": FLIP,
        "count": 2,
        "seed": 3,
        "output_dir": str(out),
        "max_side": 512,
        **extra,
    }


def near(picture, xy, rgb):
    """Whether the pixel at ``xy`` has the colour ``rgb``."""
    return np.abs(np.asarray(picture)[xy[1], xy[0]].astype(int) - rgb).max() <= 2


def drawn(worker, photo, spec, entries, seed=0):
    """One variant of the photo."""
    with Image.open(photo) as image:
        return worker.variant(image.convert("RGB"), spec, entries, seed)


def test_a_flip_moves_the_box_and_swaps_the_left_and_right_points(worker, photo, tmp_path):
    picture, kept = drawn(worker, photo, spec_of(photo, "keypoints", tmp_path), FLIP)
    # mirrored, point 0 sits at the mirror of point 1: the pair traded places
    assert near(picture, (WIDTH - RIGHT[0], RIGHT[1]), worker.colour(0, 2))
    assert near(picture, (WIDTH - LEFT[0], LEFT[1]), worker.colour(1, 2))
    assert kept == 1
    # the right edge of the box (x = 0.8) is now on the left
    assert near(picture, (WIDTH - round(0.8 * WIDTH), 50), worker.colour(0, 1))


def test_the_unchanged_picture_keeps_the_points_in_place(worker, photo, tmp_path):
    picture, _ = drawn(worker, photo, spec_of(photo, "keypoints", tmp_path), [])
    assert near(picture, LEFT, worker.colour(0, 2))
    assert near(picture, RIGHT, worker.colour(1, 2))


@pytest.mark.parametrize(("kind", "kept"), [("instance", 1), ("semantic", None)])
def test_masks_are_tinted_where_they_moved(worker, photo, tmp_path, kind, kept):
    spec = spec_of(photo, kind, tmp_path)
    spec["item"]["objects"] = [{"label": 0, "polygons": HALF}]
    picture, count = drawn(worker, photo, spec, FLIP)
    pixels = np.asarray(picture)
    assert count == kept
    assert tuple(pixels[36, 10]) == GREY  # the left half moved to the right
    assert tuple(pixels[36, 80]) != GREY


def test_preview_writes_the_unchanged_picture_and_the_variants(worker, photo, tmp_path):
    spec = spec_of(photo, "classification", tmp_path / "out", image_size=32, resize="stretch")
    spec["item"] = {"path": str(photo), "label": 0}
    spec["augmentations"] = [
        {"name": "hflip", "params": {"p": 0.5}},
        {"name": "mixup", "params": {"alpha": 0.2}},
    ]
    results = worker.preview(spec)
    assert results["files"] == ["variant_0.jpg", "variant_1.jpg", "variant_2.jpg"]
    assert results["objects"] == [None, None, None]
    assert results["skipped"] == ["mixup"]
    with Image.open(tmp_path / "out" / "variant_1.jpg") as written:
        assert written.size == (32, 32)


def test_the_same_seed_draws_the_same_variant(worker, photo, tmp_path):
    rotation = [{"name": "rotation", "params": {"degrees": 30.0}}]
    first, _ = drawn(worker, photo, spec_of(photo, "detection", tmp_path), rotation, 5)
    again, _ = drawn(worker, photo, spec_of(photo, "detection", tmp_path), rotation, 5)
    assert np.array_equal(np.asarray(first), np.asarray(again))


def test_large_pictures_are_shrunk(worker):
    picture, scale = worker.shrink(Image.new("RGB", (800, 400)), 200)
    assert picture.size == (200, 100)
    assert scale == 0.25
    same, one = worker.shrink(Image.new("RGB", (50, 40)), 200)
    assert same.size == (50, 40)
    assert one == 1.0


def test_object_kinds_refuse_classification_techniques(worker, photo, tmp_path):
    spec = spec_of(photo, "detection", tmp_path)
    spec["augmentations"] = [{"name": "mixup", "params": {"alpha": 0.2}}]
    with pytest.raises(worker.augment.AugmentError):
        worker.preview(spec)


@pytest.mark.parametrize(
    ("change", "message"),
    [({"kind": "video"}, "Unknown kind"), ({"count": 0}, "from 1 to"), ({"seed": None}, "no 'seed'")],
)
def test_load_spec_checks_the_spec(worker, photo, tmp_path, change, message):
    spec = {**spec_of(photo, "detection", tmp_path), **change}
    spec = {k: v for k, v in spec.items() if v is not None}
    path = tmp_path / "spec.json"
    path.write_text(json.dumps(spec), encoding="utf-8")
    with pytest.raises(worker.SpecError, match=message):
        worker.load_spec(path)


def test_main_reports_done_with_the_files(worker, photo, tmp_path, capsys):
    path = tmp_path / "spec.json"
    path.write_text(json.dumps(spec_of(photo, "keypoints", tmp_path / "out")), encoding="utf-8")
    assert worker.main(["augment_preview.py", str(path)]) == 0
    done = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
    assert done["event"] == "done"
    assert done["results"]["objects"] == [1, 1, 1]
