"""The dataset of the YOLO worker (``yolo_data.py``): label files, data YAML, fitted photos."""

import pytest
from PIL import Image
from worker_loader import load_worker
from yolo_cases import make_spec

torch = pytest.importorskip("torch", reason="the YOLO worker needs torch (CI job 'training workers')")


@pytest.fixture(scope="module")
def yolo_data():
    return load_worker("yolo_data")


def test_object_extent_and_label_lines(yolo_data):
    assert yolo_data.object_extent({"bbox": [0.1, 0.2, 0.3, 0.4]}) == pytest.approx([0.1, 0.2, 0.4, 0.6])
    assert yolo_data.object_extent({"polygons": [[[0.1, 0.2], [0.5, 0.2], [0.5, 0.9]]]}) == [
        0.1,
        0.2,
        0.5,
        0.9,
    ]
    assert yolo_data.object_extent({"keypoints": [[0.2, 0.2, 2], [0.8, 0.9, 0], [0.4, 0.6, 1]]}) == [
        0.2,
        0.2,
        0.4,
        0.6,
    ]
    assert (
        yolo_data.object_extent({}) is None
        and yolo_data.object_extent({"keypoints": [[0.5, 0.5, 0]]}) is None
    )
    box = {"label": 1, "bbox": [0.1, 0.2, 0.4, 0.6]}
    assert yolo_data.label_lines([box], "detection", 0) == ["1 0.300000 0.500000 0.400000 0.600000"]
    poly = {"label": 0, "polygons": [[[0.1, 0.1], [0.5, 0.1], [0.5, 0.5]], [[0, 0], [1, 1]]]}
    assert yolo_data.label_lines([poly], "instance", 0) == [
        "0 0.100000 0.100000 0.500000 0.100000 0.500000 0.500000"
    ]
    # #880: an object in two parts is one line (one instance), its rings joined at their closest points
    two = {
        "label": 1,
        "polygons": [[[0.1, 0.1], [0.2, 0.1], [0.2, 0.2]], [[0.5, 0.5], [0.6, 0.5], [0.6, 0.6]]],
    }
    (line,) = yolo_data.label_lines([two], "instance", 0)
    assert line == (
        "1 0.100000 0.100000 0.200000 0.100000 0.200000 0.200000 0.500000 0.500000 0.600000 0.500000"
        " 0.600000 0.600000 0.500000 0.500000 0.200000 0.200000"
    )
    pose = {"label": 0, "bbox": [0.1, 0.1, 0.4, 0.4], "keypoints": [[0.2, 0.2, 2], [0.3, 0.4, 1]]}
    assert yolo_data.label_lines([pose], "keypoints", 2) == [
        "0 0.300000 0.300000 0.400000 0.400000 0.200000 0.200000 2 0.300000 0.400000 1"
    ]
    assert (
        yolo_data.label_lines([pose], "keypoints", 3) == []
    )  # a pose with another number of points is left out
    assert (
        yolo_data.label_lines([{"label": 0, "bbox": [0.1, 0.1, 0, 0.4]}, {"label": 0}], "detection", 0) == []
    )


def test_move_object_follows_the_fit(yolo_data):
    layout = (100, 50, 0, 25)  # letterbox of a 2:1 photo in a 100 input
    moved = yolo_data.move_object({"label": 0, "bbox": [0.0, 0.0, 1.0, 1.0]}, layout, 100)
    assert moved["bbox"] == pytest.approx([0.0, 0.25, 1.0, 0.5])
    assert yolo_data.move_object({"label": 0}, None, 100) == {"label": 0}
    crop = (200, 100, -50, 0)  # a center crop of a 2:1 photo cuts a quarter on each side
    out = yolo_data.move_object(
        {
            "label": 0,
            "bbox": [0.0, 0.0, 0.5, 1.0],
            "keypoints": [[0.05, 0.5, 2], [0.5, 0.5, 1]],
            "polygons": [[[0.0, 0.0], [0.5, 0.0], [0.5, 1.0]]],
        },
        crop,
        100,
    )
    assert out["bbox"][0] == 0.0 and out["bbox"][2] == pytest.approx(0.5)  # cut at the left edge
    assert out["keypoints"][0] == [0.0, 0.0, 0]  # outside the crop: not labelled
    assert out["keypoints"][1] == pytest.approx([0.5, 0.5, 1])
    assert all(0.0 <= v <= 1.0 for ring in out["polygons"] for p in ring for v in p)


def test_data_yaml(yolo_data, tmp_path):
    text = yolo_data.data_yaml(tmp_path, ["a", "b c"], ["train", "val"], 0, None)
    assert "train: images/train" in text and "val: images/val" in text and "\ntest:" not in text
    assert '  0: "a"' in text and '  1: "b c"' in text and "kpt_shape" not in text
    pose = yolo_data.data_yaml(tmp_path, ["a"], ["train", "val", "test"], 2, [1, 0])
    assert "test: images/test" in pose and "kpt_shape: [2, 3]" in pose and "flip_idx: [1, 0]" in pose


def test_letterbox_links_the_photos_and_writes_one_label_file_each(yolo_data, tmp_path):
    spec = make_spec(tmp_path, resize="letterbox")
    spec["parts"]["test"] = spec["parts"]["val"][:1]
    root = tmp_path / "ds"
    yaml = yolo_data.prepare_dataset(spec, root, None)
    assert yaml == root / "data.yaml" and "test: images/test" in yaml.read_text()
    assert len(list((root / "images" / "train").iterdir())) == 2
    assert len(list((root / "images" / "test").iterdir())) == 1
    assert (root / "labels" / "train" / "000000.txt").read_text() == "0 0.350000 0.450000 0.500000 0.500000\n"
    with Image.open(next((root / "images" / "train").iterdir())) as image:
        assert image.size == (80, 40)  # not resized: Ultralytics letterboxes itself


@pytest.mark.parametrize("policy", ["stretch", "center_crop"])
def test_stretch_and_center_crop_fit_the_photo_and_its_labels(yolo_data, tmp_path, policy):
    spec = make_spec(tmp_path, resize=policy)
    root = tmp_path / "ds"
    yolo_data.prepare_dataset(spec, root, None)
    with Image.open(root / "images" / "train" / "000000.jpg") as image:
        assert image.size == (64, 64)
    _, cx, cy, bw, bh = (float(v) for v in (root / "labels" / "train" / "000000.txt").read_text().split())
    if policy == "stretch":
        assert (cx, cy, bw, bh) == pytest.approx((0.35, 0.45, 0.5, 0.5), abs=1e-5)
    else:  # a 2:1 photo cropped to its middle square: the box keeps its height and is cut at the edges
        assert 0.0 <= cx - bw / 2 and cx + bw / 2 <= 1.0 and bh == pytest.approx(0.5, abs=1e-5)


def test_images_without_objects_get_an_empty_label_file(yolo_data, tmp_path):
    spec = make_spec(tmp_path, resize="letterbox")
    spec["parts"]["train"][0]["objects"] = []
    root = tmp_path / "ds"
    yolo_data.prepare_dataset(spec, root, None)
    assert (root / "labels" / "train" / "000000.txt").read_text() == ""


def test_link_or_copy_falls_back_to_a_copy(yolo_data, tmp_path, monkeypatch):
    source = tmp_path / "a.txt"
    source.write_text("x")

    def refuse(*args):
        raise OSError("another disk")

    monkeypatch.setattr(yolo_data.os, "link", refuse)
    yolo_data.link_or_copy(source, tmp_path / "b.txt")
    assert (tmp_path / "b.txt").read_text() == "x"


def test_a_classification_dataset_has_one_folder_per_class_in_each_part(yolo_data, tmp_path):
    spec = make_spec(tmp_path, model="yolo11n-cls", task="classification", resize="stretch")
    for part in spec["parts"].values():
        for k, item in enumerate(part):
            item["label"] = k % 2
    root = tmp_path / "data"
    assert yolo_data.prepare_classification(spec, root, ["train", "val"], 64, "stretch") == root
    assert sorted(p.name for p in (root / "train").iterdir()) == ["0000", "0001"]
    assert len(list((root / "val" / "0001").iterdir())) == 1


def test_instance_line_keeps_the_hole_and_the_fit_moves_it(yolo_data):
    obj = {
        "label": 0,
        "polygons": [[[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]]],
        "holes": [[[0.4, 0.4], [0.6, 0.4], [0.6, 0.6], [0.4, 0.6]]],
    }
    (line,) = yolo_data.label_lines([obj], "instance", 0)
    assert len(line.split()) == 1 + 2 * 10  # 4 + 4 points and the two ends of the bridge
    moved = yolo_data.move_object(obj, (50, 100, 25, 0), 100)
    assert moved["holes"][0][0] == pytest.approx([0.25 + 0.4 * 0.5, 0.4])
