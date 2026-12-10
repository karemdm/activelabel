"""Projects with a dataset version and a fake device count, for the tests of the training API modules."""

from pathlib import Path
from typing import Any

import pytest
from api_client import make_client, upload
from fastapi.testclient import TestClient
from sample_images import make_image

from activelabel.labels.model import AnnotationSet, Label, save_annotations
from activelabel.labels.tasks import Task
from activelabel.training.environment import setup as environment
from activelabel.web.core.state import AppState

#: the runs of the first project
RUNS = "/api/projects/1/runs"

#: a run on the first version with a model that needs no licence
BODY = {"dataset": 1, "model": "fasterrcnn_resnet50_fpn"}


def training_project(tmp_path: Path, kfold: int | None = None) -> tuple[TestClient, AppState]:
    """A detection project with 20 labelled images and a dataset version.

    Args:
        tmp_path: pytest's temporary folder.
        kfold: number of folds of the version (None without K-fold).

    Returns:
        The test client and the app state.
    """
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection", "classes": ["a", "b"]})
    paths = [make_image(tmp_path / "src" / f"{k}.png", seed=k, fmt="PNG") for k in range(20)]
    assert upload(client, 1, paths).status_code == 200
    ids = [r.id for r in state.manifest(1).all()]
    images = {i: [Label("a" if k % 3 else "b", bbox=[0, 0, 0.5, 0.5])] for k, i in enumerate(ids)}
    save_annotations(state.store.dir(1), AnnotationSet(Task.DETECTION, ["a", "b"], images, {}))
    assert client.post("/api/projects/1/datasets", json={"kfold": kfold}).status_code == 200
    return client, state


def pose_project(tmp_path: Path, schema: dict[str, Any]) -> TestClient:
    """A keypoints project with 20 labelled images and a dataset version.

    Args:
        tmp_path: pytest's temporary folder.
        schema: ``keypoint_names`` and ``keypoint_flip_pairs`` of the project.

    Returns:
        The test client.
    """
    client, state = make_client(tmp_path)
    state.store.create(
        "P", "", "keypoints", ["a"], schema.get("keypoint_names", ()), schema.get("keypoint_flip_pairs")
    )
    paths = [make_image(tmp_path / "src" / f"{k}.png", seed=k, fmt="PNG") for k in range(20)]
    assert upload(client, 1, paths).status_code == 200
    ids = [r.id for r in state.manifest(1).all()]
    pose = Label("a", bbox=[0, 0, 0.5, 0.5], keypoints=[[0.1, 0.1, 2], [0.2, 0.2, 2], [0.3, 0.3, 2]])
    save_annotations(state.store.dir(1), AnnotationSet(Task.KEYPOINTS, ["a"], {i: [pose] for i in ids}, {}))
    assert client.post("/api/projects/1/datasets", json={}).status_code == 200
    return client


def fake_gpus(monkeypatch: pytest.MonkeyPatch, count: int = 0, mps: bool = False) -> None:
    """Make the training environment see this many GPUs (and Apple's MPS or not).

    Args:
        monkeypatch: pytest's monkeypatch.
        count: number of GPUs.
        mps: whether MPS is there.
    """
    monkeypatch.setattr(environment.TrainingEnvironment, "gpu_count", lambda self: count)
    monkeypatch.setattr(environment.TrainingEnvironment, "mps_hint", staticmethod(lambda: mps))
