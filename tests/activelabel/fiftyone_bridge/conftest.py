"""Fixtures of the tests of fiftyone_bridge."""

import uuid

import fiftyone as fo
import pytest

from activelabel.fiftyone_bridge import app, push
from activelabel.fiftyone_bridge import datasets as bridge_datasets
from activelabel.labels.tasks import Task
from activelabel.workspace.projects import Project


@pytest.fixture(autouse=True)
def plugins(monkeypatch):
    """The App plugins are not turned on for the test process (no FiftyOne setting leaks to other tests)."""
    calls = []
    monkeypatch.setattr(app.fiftyone_plugin, "use_plugins", lambda: calls.append("plugins"))
    return calls


@pytest.fixture
def project(monkeypatch):
    unique = f"test-activelabel-{uuid.uuid4().hex[:8]}"
    monkeypatch.setattr(bridge_datasets, "dataset_name", lambda project_dir, pid: unique)
    monkeypatch.setattr(push, "dataset_name", lambda project_dir, pid: unique)
    yield Project(1, "t", "", Task.DETECTION, ["cat", "dog"])
    if fo.dataset_exists(unique):
        fo.delete_dataset(unique)


@pytest.fixture
def prefix(monkeypatch):
    """A unique dataset prefix: the tests never touch (or delete) a dataset they did not create."""
    unique = f"test-activelabel-{uuid.uuid4().hex[:8]}"
    monkeypatch.setattr(bridge_datasets, "DATASET_PREFIX", unique)
    yield unique
    for name in fo.list_datasets():
        if name.startswith(unique):
            fo.delete_dataset(name)
