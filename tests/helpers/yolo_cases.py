"""Cases shared by the tests of the YOLO worker: the spec of a small run and fakes of Ultralytics' metrics."""

from pathlib import Path
from types import SimpleNamespace
from typing import Any

import numpy as np
from sample_images import make_image

from activelabel.training.catalog.augmentations import preset
from activelabel.training.catalog.registry import get_model

CLASSES = ["a", "b"]


def fake_metric(map50: float, map_: float, indexes: tuple[int, ...] = (0, 1)) -> SimpleNamespace:
    """A fake Ultralytics ``Metric``: the same AP for every class of ``indexes``."""
    return SimpleNamespace(
        map50=map50,
        map=map_,
        ap_class_index=list(indexes),
        ap50=[map50 for _ in indexes],
        ap=[map_ for _ in indexes],
    )


def fake_metrics(value: float, task: str = "detection") -> SimpleNamespace:
    """Fake Ultralytics validation metrics: boxes, plus masks or points for instances and pose."""
    metrics = SimpleNamespace(box=fake_metric(value + 0.1, value), nt_per_class=[5, 7])
    if task == "instance":
        metrics.seg = fake_metric(value + 0.2, value + 0.05)
    if task == "keypoints":
        metrics.pose = fake_metric(value + 0.3, value + 0.06)
    return metrics


def make_spec(
    tmp_path: Path, model: str = "yolov8n", task: str = "detection", **params: Any
) -> dict[str, Any]:
    """A spec with real images, the catalogue defaults and the given parameter changes."""
    defaults = {p.name: p.default for p in get_model(model).param_specs()}
    defaults.update({"epochs": 5, "image_size": 64, "batch_size": 2, **params})
    items = []
    for k in range(4):
        image = make_image(tmp_path / "src" / f"{k}.png", seed=k, size=(80, 40), fmt="PNG")
        objects = [{"label": k % 2, "bbox": [0.1, 0.2, 0.5, 0.5]}]
        if task == "instance":
            objects = [{"label": k % 2, "polygons": [[[0.1, 0.2], [0.6, 0.2], [0.6, 0.7]]]}]
        if task == "keypoints":
            points = [[0.2, 0.3, 2], [0.4, 0.5, 1]]
            objects = [{"label": 0, "bbox": [0.1, 0.2, 0.5, 0.5], "keypoints": points}]
        items.append({"path": str(image), "objects": objects})
    return {
        "task": task,
        "model": model,
        "family": "ultralytics",
        "start": "transfer",
        "params": defaults,
        "seed": defaults["seed"],
        "metric": "map50_95",
        "classes": CLASSES,
        "parts": {"train": items[:2], "val": items[2:]},
        "output_dir": str(tmp_path / "out"),
        "device": "cpu",
        "augmentations": preset("light", task),
        "digest": "d1",
        "num_keypoints": 2 if task == "keypoints" else 0,
    }


def curved_metric(indexes: tuple[int, ...] = (0, 1)) -> SimpleNamespace:
    """A fake ``Metric`` with Ultralytics' curves on 1000 confidences (precision 1, recall falling)."""
    px = np.linspace(0, 1, 1000)
    rows = len(indexes)
    return SimpleNamespace(
        **vars(fake_metric(0.5, 0.4, indexes)),
        px=px,
        p_curve=np.ones((rows, 1000)),
        r_curve=np.tile(1 - px, (rows, 1)),
        f1_curve=np.tile(2 * (1 - px) / (2 - px), (rows, 1)),
    )
