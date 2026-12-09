"""Shared builders of the tests of fiftyone_bridge."""

import threading

import fiftyone as fo
from sample_images import make_image

from activelabel.fiftyone_bridge import app
from activelabel.images.manifest import ImageRecord, Manifest
from activelabel.labels.attributes import check_attributes
from activelabel.labels.model import Label
from activelabel.labels.tasks import Task


def build(tmp_path, count=3):
    manifest = Manifest(tmp_path)
    records = []
    for i in range(count):
        make_image(tmp_path / "images" / f"i{i}.png", seed=i)
        records.append(ImageRecord(f"i{i}", f"i{i}.png", f"images/i{i}.png", 64, 48, 1, "2026"))
    manifest.add(records)
    metrics = {"brightness": 10.0, "contrast": 5.0, "sharpness": 2.0}
    manifest.update({"i0": {"metrics": metrics, "issues": ["dark"]}})
    return manifest


def plain_dataset(name, manifest):
    """A dataset as earlier versions created it: the plain name, samples with the project's images."""
    dataset = fo.Dataset(name, persistent=True)
    dataset.add_samples([fo.Sample(filepath=str(manifest.file_path(r).resolve())) for r in manifest.all()])
    return dataset


class Stuck:
    """A call that never answers until released (a FiftyOne server that accepts and never replies)."""

    def __init__(self) -> None:
        self.release = threading.Event()
        self.calls = 0

    def __call__(self, *args, **kwargs):
        self.calls += 1
        self.release.wait(10)


def _boom():
    raise ValueError("boom")


class FakeSession:
    """An App session: records what it is asked to show; ``hang`` makes switching block."""

    def __init__(self, port, hang=None):
        self.port, self.hang, self.closed, self.shown = port, hang, False, []

    @property
    def dataset(self):
        return None

    @dataset.setter
    def dataset(self, value):
        if self.hang is not None:
            self.hang.wait(10)
        self.shown.append(value)

    def close(self):
        self.closed = True


def launch_holding_the_lock(dataset, view, port, task, job):
    return f"locked={app._session_lock.locked()} port={port} task={task} job={job}"


def _video_manifest(tmp_path):
    manifest = Manifest(tmp_path)
    records = []
    for i in range(4):  # two videos, frames added out of order
        make_image(tmp_path / "images" / f"v{i}.png", seed=i)
        video, frame = ("va", "vb")[i % 2], (3 - i) * 10
        records.append(
            ImageRecord(
                f"v{i}", f"v{i}.png", f"images/v{i}.png", 64, 48, 1, "2026",
                video=video, frame=frame, time=frame / 10,
            )
        )  # fmt: skip
    manifest.add(records)
    return manifest


def _not_connected():
    raise RuntimeError("Client is not connected")


def values(**found):
    return [Label(target, value=number) for target, number in found.items()]


def _sample(dataset, image_id):
    return dataset.match(fo.ViewField("image_id") == image_id).first()


def attribute_project(project, task=Task.DETECTION):
    """The project with a text, a number, a bool and a choice attribute."""
    project.task = task
    project.attributes = check_attributes(
        [
            {"name": "color", "type": "choice", "options": ["red", "blue"]},
            {"name": "age", "type": "number"},
            {"name": "ok", "type": "bool"},
            {"name": "note", "type": "text"},
        ]
    )
    return project
