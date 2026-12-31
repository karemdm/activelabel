import importlib.util
import io
import json
import sys
from pathlib import Path

import numpy as np
import pytest
from api_client import make_client, upload
from sample_images import make_image

from activelabel.datasets.store import DatasetStore
from activelabel.labels.model import AnnotationSet, Label, save_annotations
from activelabel.labels.tasks import Task
from activelabel.training.catalog.registry import get_model
from activelabel.training.environment import processes
from activelabel.training.environment.processes import RunnerError, worker_script
from activelabel.training.runs import ranking as runs_ranking
from activelabel.training.runs import runner as queue_runner
from activelabel.training.runs.config import RunConfig
from activelabel.training.runs.spec import build_spec
from activelabel.training.runs.store import RunStore
from activelabel.training.workers import coco_metrics

WORKER = Path(__file__).parents[4] / "src" / "activelabel" / "training" / "workers" / "detection.py"


@pytest.fixture(scope="module")
def w():
    pytest.importorskip("torch", reason="the training workers import torch, absent from the app environment")
    spec = importlib.util.spec_from_file_location("detection_worker", WORKER)
    module = importlib.util.module_from_spec(spec)
    sys.modules["detection_worker"] = module
    spec.loader.exec_module(module)
    return module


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
        ({"metric": "kp_map50_95"}, "metric"),  # the points' mAP is for keypoints only (#1773)
        ({"task": "keypoints"}, "keypoints"),
        ({"parts": {"train": [1], "val": []}}, "validation"),
    ):
        file.write_text(json.dumps({**spec, **change}))
        with pytest.raises(w.SpecError, match=message):
            w.load_spec(file)
    assert w.KEYPOINT_METRICS[0] == "kp_map50_95"
    file.write_text(json.dumps({**spec, "metric": "mask_map50_95"}))
    with pytest.raises(w.SpecError, match="metric"):  # the masks' mAP is for instances only
        w.load_spec(file)
    file.write_text(json.dumps({**spec, "task": "instance", "metric": "mask_map50_95"}))
    assert w.load_spec(file)["metric"] == "mask_map50_95"


def test_torch_model(w):
    torch = pytest.importorskip("torch")
    pytest.importorskip("torchvision")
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
    with pytest.raises(RunnerError, match="is not supported"):
        worker_script("semantic")  # no segmentation.py there
    (tmp_path / "segmentation.py").write_text("")
    assert worker_script("semantic").name == "segmentation.py"
    with pytest.raises(RunnerError, match="is not supported"):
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
        assert spec["task"] == kind and spec["metric"] in ("map50_95", "miou", "kp_map50_95", "mask_map50_95")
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
    runner = queue_runner.TrainingRunner(tmp_path / "ws", det_project.store.dir)
    state = {"results": None, "error": "", "last": 0.0, "warnings": []}
    line = json.dumps({"event": "warning", "message": "boxes only"})
    with (tmp_path / "log.txt").open("w", encoding="utf-8") as log:
        for _ in range(2):
            target = runs_ranking.Target(
                store.path(n),
                tmp_path / "log.txt",
                lambda **f: store.update(n, **f),
                runs_ranking.EpochClock(1),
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


def _ssd_spec(tmp_path, lower=False):
    """A 3-epoch spec of the smallest torchvision detector on two copies of one image.

    Args:
        tmp_path: the test folder.
        lower: the selection metric is an error.

    Returns:
        The spec.
    """
    path = make_image(tmp_path / "a.png", size=(48, 48), seed=1, fmt="PNG")
    items = [{"path": str(path), "objects": [{"label": 0, "bbox": [0.2, 0.2, 0.4, 0.4]}]} for _ in range(2)]
    params = {
        "epochs": 3, "batch_size": 2, "lr": 0.001, "optimizer": "sgd", "weight_decay": 0.0,
        "scheduler": "plateau", "warmup_epochs": 0, "image_size": 64, "resize": "stretch",
        "augmentation": "none", "patience": 0, "seed": 1, "start": "scratch", "backbone_lr_factor": 0.1,
        "amp": "auto", "trainable_backbone_layers": 3, "score_thresh": 0.05,
    }  # fmt: skip
    return {
        "task": "detection", "model": "ssdlite320_mobilenet_v3_large", "family": "torchvision",
        "classes": ["a"], "start": "scratch", "params": params, "seed": 1, "metric": "map50_95", "fold": None,
        "parts": {"train": items, "val": items}, "output_dir": str(tmp_path / "out"), "device": "cpu",
        "augmentations": [], "digest": "d", "lower_is_better": lower,
    }  # fmt: skip


@pytest.mark.parametrize(("lower", "best"), [(True, 2), (False, 1)])
def test_the_best_epoch_follows_the_direction_of_the_metric(w, tmp_path, monkeypatch, lower, best):
    """#619: an error metric (lower is better) picks the epoch with the smallest value."""
    values = iter([0.5, 0.2, 0.4])
    monkeypatch.setattr(w, "evaluate", lambda *a, **k: {"map50": 0.0, "map50_95": next(values)})
    monkeypatch.setattr(w, "emit", lambda event, **fields: None)
    results = w.train(_ssd_spec(tmp_path, lower))
    assert results["best_epoch"] == best
    assert "cis" not in results["val"]  # the stand-in evaluation keeps no hits: no interval (#4235)


class _Evaluation:
    """A stand-in ``DetectionEvaluation`` whose mean IoU is given (None: no true objects)."""

    def __init__(self, iou):
        self.iou = iou

    def mean_iou(self, kind="boxes"):
        return self.iou

    def threshold_hits(self, classes):
        return []  # no hits: the validation part gets no interval


class _EvaluateWith:
    """An ``evaluate`` whose mAP stays the same and whose evaluation has the next of ``ious`` as mean IoU."""

    def __init__(self, ious):
        self.ious = iter(ious)

    def __call__(self, *args, evaluations=None, **kwargs):
        if evaluations is not None:
            evaluations.append(_Evaluation(next(self.ious)))
        return {"map50": 0.5, "map50_95": 0.31}


@pytest.mark.parametrize(
    ("ious", "best"),
    [
        ([0.41, 0.52, 0.47], 2),  # a tie goes to the epoch whose boxes overlap the truth more
        ([0.41, 0.41, 0.6], 3),
        ([0.41, 0.41, 0.41], 1),  # still tied: the first epoch stays
        ([None, None, None], 1),  # no IoU (no true objects): the first epoch stays
    ],
)
def test_a_tie_of_the_validation_goes_to_the_higher_mean_iou(w, tmp_path, monkeypatch, ious, best):
    """#4239, as the CL's #5204: the same mAP in every epoch, the mean best IoU decides."""
    monkeypatch.setattr(w, "evaluate", _EvaluateWith(ious))
    monkeypatch.setattr(w, "emit", lambda event, **fields: None)
    assert w.train(_ssd_spec(tmp_path))["best_epoch"] == best


def test_the_tie_of_an_epoch_follows_its_task(w):
    """#2233 and #4239: the PCK for keypoints, the mean best box or mask IoU otherwise, rounded."""
    evaluation = coco_metrics.DetectionEvaluation(1, "instance")
    truth = {"boxes": [[0.0, 0.0, 10.0, 10.0]], "labels": [0], "masks": [[[1, 0], [0, 0]]]}
    found = {"boxes": [[5.0, 0.0, 15.0, 10.0]], "scores": [0.9], "labels": [0], "masks": [[[1, 1], [0, 0]]]}
    evaluation.add({k: np.asarray(v) for k, v in found.items()}, {k: np.asarray(v) for k, v in truth.items()})
    assert w._tie({"task": "detection"}, {}, evaluation) == round(1 / 3, 5)
    assert w._tie({"task": "instance"}, {}, evaluation) == 0.5
    assert w._tie({"task": "keypoints"}, {"pck": 0.0921234}, None) == 0.09212
    assert w._tie({"task": "detection"}, {}, None) is None


def test_the_best_epoch_keeps_its_tie_and_an_older_run_its_pck(w):
    """A resumed run compares with the tie its best epoch kept; one from before #4239 has the PCK only."""
    assert w._ties({"task": "detection"}, 0.5, {"epoch": 1, "scores": {}, "tie": 0.4}) == (0.5, 0.4)
    assert w._ties({"task": "keypoints"}, 0.092, {"epoch": 1, "scores": {"pck": 0.046}}) == (0.092, 0.046)
    assert w._ties({"task": "detection"}, 0.5, {"epoch": 1, "scores": {"pck": 0.046}}) == (0.5, None)
    assert w._ties({"task": "detection"}, 0.5, {}) == (0.5, None)
