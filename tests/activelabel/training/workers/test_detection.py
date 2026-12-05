import importlib.util
import io
import json
import sys
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest
from api_client import make_client, upload
from PIL import Image
from sample_images import make_image

from activelabel.datasets import DatasetStore
from activelabel.labels import AnnotationSet, Label, save_annotations
from activelabel.tasks import Task
from activelabel.training import processes
from activelabel.training import runner as runner_module
from activelabel.training.catalog import get_model
from activelabel.training.config import RunConfig
from activelabel.training.processes import RunnerError, worker_script
from activelabel.training.runner import build_spec
from activelabel.training.runs import RunStore

WORKER = Path(__file__).parents[4] / "src" / "activelabel" / "training" / "workers" / "detection.py"


@pytest.fixture(scope="module")
def w():
    pytest.importorskip("torch", reason="the training workers import torch, absent from the app environment")
    spec = importlib.util.spec_from_file_location("detection_worker", WORKER)
    module = importlib.util.module_from_spec(spec)
    sys.modules["detection_worker"] = module
    spec.loader.exec_module(module)
    return module


def test_iou(w):
    a = [[0, 0, 10, 10]]
    got = w.box_iou(a, [[0, 0, 10, 10], [5, 0, 15, 10], [20, 20, 30, 30]])[0]
    assert got == pytest.approx([1.0, 1 / 3, 0.0])
    assert w.box_iou([], a).shape == (0, 1)
    m1 = np.zeros((1, 4, 4), np.uint8)
    m1[0, :2] = 1
    m2 = np.zeros((1, 4, 4), np.uint8)
    m2[0, :, :1] = 1
    assert w.mask_iou(m1, m2)[0, 0] == pytest.approx(2 / 10)


def test_average_precision(w):
    assert w.average_precision([0.9], [True], 1) == 1.0
    assert w.average_precision([0.9], [True], 2) == pytest.approx(51 / 101)  # recall stops at 0.5
    assert w.average_precision([], [], 2) == 0.0
    # hit, miss, hit: precision 1, 1/2, 2/3 -> envelope 1, 2/3, 2/3; recall .5, .5, 1
    ap = w.average_precision([0.9, 0.8, 0.7], [True, False, True], 2)
    assert ap == pytest.approx((51 * 1.0 + 50 * 2 / 3) / 101)


def test_accumulator(w):
    acc = w.APAccumulator(2)
    gt = np.array([0, 1])
    ious = np.array([[1.0, 0.0], [0.0, 0.6]])  # class 1 matches up to IoU 0.60
    acc.add(np.array([0.9, 0.8]), np.array([0, 1]), gt, ious)
    out = acc.summary(["a", "b"])
    assert out["per_class"]["a"]["ap50_95"] == 1.0
    assert out["per_class"]["b"]["ap50"] == 1.0
    assert out["per_class"]["b"]["ap50_95"] == pytest.approx(0.3)  # thresholds .50 .55 .60 of ten
    assert out["map50"] == 1.0 and out["map50_95"] == pytest.approx(0.65)
    empty = w.APAccumulator(2)
    empty.add(np.array([0.5]), np.array([0]), np.array([], int), np.zeros((1, 0)))
    assert empty.summary(["a", "b"]) == {"map50": 0.0, "map50_95": 0.0, "per_class": {}}
    miss = w.APAccumulator(1)
    miss.add(np.array([]), np.array([], int), np.array([0]), np.zeros((0, 1)))
    assert miss.summary(["a"])["map50"] == 0.0


def test_accumulator_curves_follow_the_ap50_matching(w):
    acc = w.APAccumulator(2)
    ious = np.array([[0.9, 0.0], [0.3, 0.0], [0.0, 0.0]])  # the second "a" overlaps too little: wrong
    acc.add(np.array([0.9, 0.4, 0.2]), np.array([0, 0, 1]), np.array([0, 1]), ious)
    report = acc.curve_report(["a", "b"], "box")
    assert report["match"] == "box" and report["iou"] == 0.5
    assert len(report["confidence"]) == len(report["classes"]["a"]["f1"]) <= 101
    a, b = report["classes"]["a"], report["classes"]["b"]
    at = report["confidence"].index(0.5)
    assert (a["precision"][at], a["recall"][at]) == (1.0, 1.0)  # only the 0.9 detection is that confident
    assert (a["precision"][0], a["recall"][0]) == (0.5, 1.0)
    assert b["recall"] == [0.0] * len(b["recall"]) and a["support"] == 1 and b["support"] == 1


def test_accumulator_needs_the_half_iou_threshold(w):
    """ap50 must be the AP at IoU 0.5, never another threshold standing in for it."""
    with pytest.raises(ValueError, match="0.5"):
        w.APAccumulator(1, thresholds=[0.75])
    assert w.APAccumulator(1, thresholds=[0.5, 0.75]).thresholds == [0.5, 0.75]


def test_score_threshold_is_read_and_set_on_both_model_kinds(w):
    """Two-stage models keep it in roi_heads, one-stage ones on the model; a stand-in has none."""
    two = SimpleNamespace(roi_heads=SimpleNamespace(score_thresh=0.5))
    one = SimpleNamespace(score_thresh=0.3)
    w.set_score_thresh(two, 0.0)
    w.set_score_thresh(one, 0.0)
    assert w.get_score_thresh(two) == 0.0 and w.get_score_thresh(one) == 0.0
    assert w.get_score_thresh(SimpleNamespace()) is None


def test_targets(w):
    item = {
        "path": "x",
        "objects": [
            {"label": 1, "bbox": [0.1, 0.2, 0.5, 0.5]},
            {"label": 0, "polygons": [[[0.0, 0.0], [0.5, 0.0], [0.5, 0.5]]]},
            {"label": 0, "bbox": [0.1, 0.1, 0.0, 0.0]},  # no area: dropped
        ],
    }
    t = w.build_target(item, 100, 50, "detection", 0)
    assert t["boxes"].tolist() == [[10.0, 10.0, 60.0, 35.0], [0.0, 0.0, 50.0, 25.0]]
    assert t["labels"].tolist() == [2, 1] and "masks" not in t
    t = w.build_target(item, 100, 50, "instance", 0)
    assert t["masks"].shape == (2, 50, 100) and t["masks"][1].sum() > 0 and t["masks"][1, 40, 90] == 0
    empty = w.build_target({"path": "x", "objects": []}, 10, 8, "instance", 0)
    assert empty["boxes"].shape == (0, 4) and empty["masks"].shape == (0, 8, 10)


def test_polygon_mask_size(w):
    mask = w.polygon_mask([[[0, 0], [1, 0], [1, 1], [0, 1]]], 7, 5)
    assert mask.shape == (5, 7) and mask.sum() >= 30
    assert w.polygon_mask(None, 7, 5).sum() == 0


def test_polygon_mask_fills_a_square_with_pixel_edges_like_pycocotools(w):
    """#879: edges on 50 and 60 are 10 x 10 pixels (pycocotools); PIL drew 11 x 11 = 121."""
    mask = w.polygon_mask([[[0.5, 0.5], [0.6, 0.5], [0.6, 0.6], [0.5, 0.6]]], 100, 100)
    assert mask.sum() == 100 and mask[50:60, 50:60].all()


def test_keypoints(w):
    arr = w.keypoints_array([[0.5, 0.5, 2], [0.1, 0.1, 0]], 3, 10, 20)
    assert arr.tolist() == [[5.0, 10.0, 2.0], [0.0, 0.0, 0.0], [0.0, 0.0, 0.0]]
    item = {"path": "x", "objects": [{"label": 0, "keypoints": [[0.2, 0.2, 2], [0.4, 0.6, 1]]}]}
    t = w.build_target(item, 10, 10, "keypoints", 3)
    assert t["keypoints"].shape == (1, 3, 3) and t["boxes"].tolist() == [[2.0, 2.0, 4.0, 6.0]]
    gt = {"boxes": t["boxes"], "labels": t["labels"], "keypoints": t["keypoints"]}
    good = {**gt, "scores": np.array([0.9]), "keypoints": t["keypoints"] + 0.1}
    assert w.pck_counts(good, gt) == (2, 2)
    far = {**good, "keypoints": t["keypoints"] + 3.0}
    assert w.pck_counts(far, gt) == (0, 2)
    assert w.pck_counts({**good, "scores": np.array([0.1])}, gt) == (0, 2)


def test_spec(w, tmp_path):
    spec = {
        "task": "detection",
        "model": "fasterrcnn_resnet50_fpn",
        "family": "torchvision",
        "start": "transfer",
        "params": {},
        "classes": ["a"],
        "parts": {"train": [1], "val": [1]},
        "output_dir": "x",
        "metric": "map50_95",
    }
    file = tmp_path / "spec.json"
    file.write_text(json.dumps(spec))
    assert w.load_spec(file)["model"] == "fasterrcnn_resnet50_fpn"
    for change, message in (
        ({"task": "classification"}, "not classification"),
        ({"family": "ultralytics"}, "torchvision"),
        ({"metric": "accuracy"}, "metric"),
        ({"task": "keypoints"}, "keypoints"),
        ({"parts": {"train": [1], "val": []}}, "validation"),
    ):
        file.write_text(json.dumps({**spec, **change}))
        with pytest.raises(w.SpecError, match=message):
            w.load_spec(file)


def test_torch_model_and_dataset(w, tmp_path):
    torch = pytest.importorskip("torch")
    pytest.importorskip("torchvision")
    image = make_image(tmp_path / "i.png", fmt="PNG")
    item = {"path": str(image), "objects": [{"label": 0, "bbox": [0.1, 0.1, 0.5, 0.5]}]}
    tensor, target = w.DetectionDataset([item], "detection", 0)[0]
    assert tensor.shape[0] == 3 and target["boxes"].shape == (1, 4) and target["labels"].tolist() == [1]
    flip = [{"name": "hflip", "params": {"p": 1.0}}]
    flipped_tensor, flipped = w.DetectionDataset([item], "detection", 0, flip)[0]
    width = tensor.shape[2]
    x1, y1, x2, y2 = target["boxes"][0].tolist()
    assert flipped["boxes"][0].tolist() == pytest.approx([width - x2, y1, width - x1, y2], abs=1e-4)
    assert torch.allclose(flipped_tensor, tensor.flip(-1), atol=1e-5)
    spec = {
        "model": "fasterrcnn_mobilenet_v3_large_fpn",
        "start": "scratch",
        "classes": ["a", "b"],
        "params": {"image_size": 64, "lr": 0.01, "weight_decay": 0.0, "optimizer": "sgd"},
    }
    model = w.build_model(spec, pretrained=False)
    assert model.roi_heads.box_predictor.cls_score.out_features == 3
    assert w.make_optimizer(spec, model, torch).param_groups[0]["lr"] == 0.01


# -- runner ------------------------------------------------------------------------------------


def test_worker_mapping(tmp_path, monkeypatch):
    for kind in ("detection", "instance", "keypoints"):
        assert worker_script(kind).name == "detection.py"
    assert worker_script("classification").name == "classification.py"
    monkeypatch.setattr(processes, "WORKERS_DIR", tmp_path)
    with pytest.raises(RunnerError, match="comes later"):
        worker_script("semantic")  # no segmentation.py there
    (tmp_path / "segmentation.py").write_text("")
    assert worker_script("semantic").name == "segmentation.py"
    with pytest.raises(RunnerError, match="comes later"):
        worker_script("unknown")


@pytest.fixture
def det_project(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection", "classes": ["a", "b"]})
    paths = [make_image(tmp_path / "src" / f"{k}.png", seed=k, fmt="PNG") for k in range(10)]
    assert upload(client, 1, paths).status_code == 200
    ids = [r.id for r in state.manifest(1).all()]
    poly = [[[0.1, 0.1], [0.5, 0.1], [0.5, 0.5]]]
    kps = [[0.2, 0.2, 2], [0.3, 0.3, 1], [0.4, 0.4, 0]]
    images = {
        i: [
            Label("a", bbox=[0.1, 0.1, 0.3, 0.3], polygons=poly, keypoints=kps),
            Label("b"),
        ]
        for k, i in enumerate(ids[:9])
    }
    save_annotations(state.store.dir(1), AnnotationSet(Task.DETECTION, ["a", "b"], images, {}))
    assert client.post("/api/projects/1/datasets", json={}).status_code == 200
    return state


def test_build_spec_objects(det_project):
    project_dir = det_project.store.dir(1)
    version = DatasetStore(project_dir).read(1)
    run_dir = project_dir / "runs" / "r1"
    for model_id, kind in (
        ("fasterrcnn_resnet50_fpn", "detection"),
        ("maskrcnn_resnet50_fpn", "instance"),
        ("keypointrcnn_resnet50_fpn", "keypoints"),
        ("deeplabv3_resnet50", "semantic"),
    ):
        model = get_model(model_id)
        config = RunConfig(dataset=1, model=model_id)
        spec = build_spec(project_dir, config, model, run_dir, version)
        assert spec["task"] == kind and spec["metric"] in ("map50_95", "miou")
        items = [i for p in spec["parts"].values() for i in p]
        assert items and all("label" not in i and Path(i["path"]).is_absolute() for i in items)
        objects = [o for i in items for o in i["objects"]]
        assert objects and all(o["label"] == 0 for o in objects)  # the class "b" has no shape at all
        shapes = {
            "detection": {"bbox"},
            "instance": {"polygons"},  # the box comes from the polygons (#355)
            "semantic": {"polygons"},
            "keypoints": {"keypoints", "bbox"},
        }[kind]
        assert all(set(o) - {"label"} == shapes for o in objects)  # only what this kind trains on
        assert ("num_keypoints" in spec) == (kind == "keypoints")
        if kind == "keypoints":
            assert spec["num_keypoints"] == 3


def test_warning_event(det_project, tmp_path):
    store = RunStore(det_project.store.dir(1))
    n = store.create(RunConfig(dataset=1, model="fasterrcnn_resnet50_fpn"))["number"]
    runner = runner_module.TrainingRunner(tmp_path / "ws", det_project.store.dir)
    state = {"results": None, "error": "", "last": 0.0, "warnings": []}
    line = json.dumps({"event": "warning", "message": "boxes only"})
    with (tmp_path / "log.txt").open("w", encoding="utf-8") as log:
        for _ in range(2):
            target = runner_module._Target(
                store.path(n),
                tmp_path / "log.txt",
                lambda **f: store.update(n, **f),
                runner_module.EpochClock(1),
            )
            runner._handle(line, log, target, None, "val_map50_95", state)
    assert store.get(n)["warnings"] == [{"code": "", "params": {}, "message": "boxes only"}]
    coded = {"event": "warning", "message": "halved", "code": "batch_halved", "params": {"from": 8, "to": 4}}
    runner._handle(json.dumps(coded), io.StringIO(), target, None, "val_map50_95", state)
    assert store.get(n)["warnings"][-1] == {
        "code": "batch_halved",
        "params": {"from": 8, "to": 4},
        "message": "halved",
    }
    failed = {"event": "error", "message": "no memory", "code": "out_of_memory", "params": {"smallest": 1}}
    runner._handle(json.dumps(failed), io.StringIO(), target, None, "val_map50_95", state)
    assert (state["error_code"], state["error_params"]) == ("out_of_memory", {"smallest": 1})
    assert (tmp_path / "log.txt").read_text(encoding="utf-8").count("boxes only") == 2


def test_oks_and_keypoint_map(w):
    gt = np.array([[[10, 10, 2], [30, 10, 2], [20, 40, 0]]], dtype=np.float32)
    area = np.array([30.0 * 30.0])
    same = w.oks_matrix(gt.copy(), gt, area)
    assert same.shape == (1, 1) and same[0, 0] == pytest.approx(1.0)
    near = w.oks_matrix(gt + np.array([1, 1, 0], dtype=np.float32), gt, area)[0, 0]
    far = w.oks_matrix(gt + np.array([100, 100, 0], dtype=np.float32), gt, area)[0, 0]
    assert 0.9 < near < 1.0 and far < 0.01  # the unlabelled third point does not count
    assert w.oks_matrix(gt, np.zeros((1, 3, 3)), area)[0, 0] == 0.0
    assert w.oks_matrix(np.zeros((0, 3, 3)), gt, area).shape == (0, 1)
    acc = w.APAccumulator(1)
    acc.add([0.9], [0], [0], same)
    assert acc.summary(["a"])["map50_95"] == pytest.approx(1.0)
    wrong = w.APAccumulator(1)
    wrong.add([0.9], [0], [0], far)
    assert wrong.summary(["a"])["map50"] == 0.0


def test_ignored_objects_follow_coco(w):
    """#345: an ignored object is not counted, and a detection matching only it is neither TP nor FP."""
    ious = np.array([[0.9, 0.0], [0.0, 0.8], [0.0, 0.0]])  # det 0 on the object, det 1 on the ignored one
    acc = w.APAccumulator(1, thresholds=[0.5])
    acc.add([0.6, 0.95, 0.9], [0, 0, 0], [0, 0], ious, ignore=[False, True])
    # support 1; ranked: 0.95 dropped (matches only the ignored object), 0.9 false positive, 0.6 hit
    # -> precision 1/2 at recall 1: AP 0.5 (with 0.95 counted as a false positive it would be 1/3)
    out = acc.summary(["a"])["per_class"]["a"]
    assert out["support"] == 1 and out["ap50"] == pytest.approx(0.5)
    only = w.APAccumulator(1, thresholds=[0.5])
    only.add([0.9], [0], [0], np.array([[0.7]]), ignore=[True])
    assert only.summary(["a"]) == {"map50": 0.0, "map50_95": 0.0, "per_class": {}}


def test_oks_of_an_object_without_points_uses_its_enlarged_box(w):
    """COCO: with no labelled point, each predicted point is measured to the box enlarged 3x (0 inside)."""
    gt = np.zeros((1, 2, 3))
    box = np.array([[10.0, 10.0, 20.0, 20.0]])  # enlarged: 0..30 on both axes
    inside = np.array([[[5.0, 5.0, 1], [25.0, 25.0, 1]]])
    assert w.oks_matrix(inside, gt, [100.0], box)[0, 0] == pytest.approx(1.0)
    outside = np.array([[[40.0, 15.0, 1], [15.0, 15.0, 1]]])  # 10 px right of the enlarged box
    # sigma 1/2 -> variance 1, denominator 2 * 1 * 100: (exp(-100 / 200) + 1) / 2
    assert w.oks_matrix(outside, gt, [100.0], box)[0, 0] == pytest.approx((np.exp(-0.5) + 1) / 2)
    assert w.oks_matrix(inside, gt, [100.0])[0, 0] == 0.0  # without boxes: no fallback


def test_spec_refuses_labels_without_the_shape_of_the_model(det_project):
    project_dir = det_project.store.dir(1)
    version = DatasetStore(project_dir).read(1)
    ids = list(version["labels"])
    for i in ids[:2]:
        version["labels"][i] = [{"label": "a", "bbox": [0.1, 0.1, 0.3, 0.3]}]  # no polygon, no points
    run_dir = project_dir / "runs" / "r1"
    for model_id, what in (("maskrcnn_resnet50_fpn", "instance"), ("keypointrcnn_resnet50_fpn", "keypoints")):
        with pytest.raises(RunnerError, match=f"2 image.*{what}"):
            build_spec(
                project_dir, RunConfig(dataset=1, model=model_id), get_model(model_id), run_dir, version
            )
    spec = build_spec(
        project_dir,
        RunConfig(dataset=1, model="deeplabv3_resnet50"),
        get_model("deeplabv3_resnet50"),
        run_dir,
        version,
    )  # semantic segmentation may use a box instead of a polygon
    assert spec["task"] == "semantic"


def test_spec_drops_poses_with_another_number_of_points(det_project):
    project_dir = det_project.store.dir(1)
    version = DatasetStore(project_dir).read(1)
    ids = list(version["labels"])
    version["labels"][ids[0]][0]["keypoints"] = [[0.2, 0.2, 2], [0.3, 0.3, 2]]  # 2 points, the rest have 3
    version["labels"][ids[0]].append(
        {
            "label": "a",
            "bbox": [0.1, 0.1, 0.3, 0.3],
            "keypoints": [[0.2, 0.2, 2], [0.3, 0.3, 2], [0.4, 0.4, 2]],
        }
    )
    model = get_model("keypointrcnn_resnet50_fpn")
    spec = build_spec(
        project_dir, RunConfig(dataset=1, model=model.id), model, project_dir / "runs" / "r1", version
    )
    assert spec["num_keypoints"] == 3
    counts = {len(o["keypoints"]) for p in spec["parts"].values() for i in p for o in i["objects"]}
    assert counts == {3}


def test_dataset_fits_the_photo_and_its_boxes(w, tmp_path):
    Image.new("RGB", (200, 100)).save(tmp_path / "wide.png")
    item = {"path": str(tmp_path / "wide.png"), "objects": [{"label": 0, "bbox": [0.25, 0.25, 0.5, 0.5]}]}
    tensor, target = w.DetectionDataset([item], "detection", 0, None, 50, "letterbox")[0]
    assert tuple(tensor.shape) == (3, 50, 50)
    assert target["boxes"][0].tolist() == pytest.approx([12.5, 18.5, 37.5, 31], abs=0.6)


@pytest.mark.parametrize(("lower", "best"), [(True, 2), (False, 1)])
def test_the_best_epoch_follows_the_direction_of_the_metric(w, tmp_path, monkeypatch, lower, best):
    """#619: an error metric (lower is better) picks the epoch with the smallest value."""
    path = make_image(tmp_path / "a.png", size=(48, 48), seed=1, fmt="PNG")
    items = [{"path": str(path), "objects": [{"label": 0, "bbox": [0.2, 0.2, 0.4, 0.4]}]} for _ in range(2)]
    values = iter([0.5, 0.2, 0.4])
    monkeypatch.setattr(w, "evaluate", lambda *a: {"map50": 0.0, "map50_95": next(values)})
    monkeypatch.setattr(w, "emit", lambda event, **fields: None)
    params = {
        "epochs": 3, "batch_size": 2, "lr": 0.001, "optimizer": "sgd", "weight_decay": 0.0,
        "scheduler": "plateau", "warmup_epochs": 0, "image_size": 64, "resize": "stretch",
        "augmentation": "none", "patience": 0, "seed": 1, "start": "scratch", "backbone_lr_factor": 0.1,
        "amp": "auto", "trainable_backbone_layers": 3, "score_thresh": 0.05,
    }  # fmt: skip
    spec = {
        "task": "detection", "model": "ssdlite320_mobilenet_v3_large", "family": "torchvision",
        "classes": ["a"], "start": "scratch", "params": params, "seed": 1, "metric": "map50_95", "fold": None,
        "parts": {"train": items, "val": items}, "output_dir": str(tmp_path / "out"), "device": "cpu",
        "augmentations": [], "digest": "d", "lower_is_better": lower,
    }  # fmt: skip
    assert w.train(spec)["best_epoch"] == best


class StandInDetector:
    """The same detections for every image: a cat on the cat, a dog on the other cat, a stray cat."""

    def __init__(self, torch):
        self.torch = torch

    def eval(self):
        return self

    def __call__(self, images):
        t = self.torch
        out = {
            "boxes": t.tensor([[0, 0, 10, 10], [20, 20, 30, 30], [50, 50, 60, 60]], dtype=t.float32),
            "scores": t.tensor([0.9, 0.8, 0.3]),
            "labels": t.tensor([1, 2, 1]),  # 1-based, as torchvision answers (0 is the background)
        }
        return [out for _ in images]


def test_evaluate_writes_curves_the_suggestion_and_the_matrix_of_objects(w):
    torch = w.torch
    target = {
        "boxes": torch.tensor([[0, 0, 10, 10], [20, 20, 30, 30]], dtype=torch.float32),
        "labels": torch.tensor([1, 1]),
    }
    loader = [([torch.zeros(3, 64, 64)], [target])]
    spec = {"task": "detection", "classes": ["cat", "dog"]}
    val = w.evaluate(StandInDetector(torch), loader, spec, "cpu", torch)
    assert set(val["curves"]["classes"]) == {"cat"} and val["curves"]["match"] == "box"
    # one cat right at any confidence up to 0.9; the stray cat (0.3) only lowers the precision below it
    assert val["suggested_threshold"] == pytest.approx(0.6, abs=0.01)
    confusion = val["confusion"]
    assert confusion["classes"] == ["cat", "dog"] and confusion["threshold"] == val["suggested_threshold"]
    assert confusion["matrix"] == [[1, 1, 0], [0, 0, 0], [0, 0, 0]]  # the cat found, the cat called a dog
    test = w.evaluate(StandInDetector(torch), loader, spec, "cpu", torch, 0.2)
    assert "suggested_threshold" not in test and test["confusion"]["threshold"] == 0.2
    assert test["confusion"]["matrix"] == [[1, 1, 0], [0, 0, 0], [1, 0, 0]]  # the stray cat counts at 0.2
