"""Fixtures of the FiftyOne round-trip tests: an isolated dataset prefix and one project per label type."""

import uuid

import fiftyone as fo
import pytest
from fiftyone_roundtrip_rig import (
    ROOT_PREFIX,
    cls_truth,
    det_truth,
    kp_truth,
    make_scene,
    seg_truth,
)

from activelabel.fiftyone_bridge import app
from activelabel.fiftyone_bridge import datasets as bridge_datasets
from activelabel.labels.tasks import Task


@pytest.fixture(autouse=True)
def fiftyone_env(monkeypatch):
    """Unique dataset names, no App, and every dataset made by a test deleted afterwards."""
    unique = f"{ROOT_PREFIX}-{uuid.uuid4().hex[:8]}"
    monkeypatch.setattr(bridge_datasets, "DATASET_PREFIX", unique)
    monkeypatch.setattr(app, "launch_app", lambda *args, **kwargs: "http://fake-app/datasets/x")
    yield unique
    for name in fo.list_datasets():
        if name.startswith(unique):
            fo.delete_dataset(name)


@pytest.fixture
def det_scene(tmp_path):
    """A detection project."""
    return make_scene(tmp_path, Task.DETECTION, ["cat", "dog"], det_truth())


@pytest.fixture
def seg_scene(tmp_path):
    """A segmentation project."""
    return make_scene(tmp_path, Task.SEGMENTATION, ["cat", "dog"], seg_truth())


@pytest.fixture
def kp_scene(tmp_path):
    """A keypoints project (three points per person)."""
    return make_scene(tmp_path, Task.KEYPOINTS, ["person", "dog"], kp_truth())


@pytest.fixture
def cls_scene(tmp_path):
    """A classification project."""
    return make_scene(tmp_path, Task.CLASSIFICATION, ["cat", "dog", "bird"], cls_truth())
