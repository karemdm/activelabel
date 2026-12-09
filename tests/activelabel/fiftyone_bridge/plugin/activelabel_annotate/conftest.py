"""Datasets of the annotate plugin tests (boxes, a polygon, pre-annotations) and a reader of their boxes."""

from __future__ import annotations

import uuid

import fiftyone as fo
import pytest


@pytest.fixture
def dataset(tmp_path):
    ds = fo.Dataset(f"test-activelabel-delete-{uuid.uuid4().hex[:8]}")
    boxes = [
        fo.Detection(label="cat", bounding_box=[0.1, 0.2, 0.2, 0.2]),
        fo.Detection(label="cat", bounding_box=[0.5, 0.5, 0.2, 0.2]),
        fo.Detection(label="dog", bounding_box=[0.7, 0.1, 0.1, 0.1]),
    ]
    ds.add_sample(fo.Sample(filepath=str(tmp_path / "a.png"), ground_truth=fo.Detections(detections=boxes)))
    yield ds
    ds.delete()


@pytest.fixture
def polygons(tmp_path):
    ds = fo.Dataset(f"test-activelabel-delete-{uuid.uuid4().hex[:8]}")
    poly = fo.Polyline(label="cat", points=[[(0.3, 0.4), (0.5, 0.4), (0.4, 0.6)]], closed=True, filled=True)
    ds.add_sample(fo.Sample(filepath=str(tmp_path / "b.png"), ground_truth=fo.Polylines(polylines=[poly])))
    yield ds
    ds.delete()


# -- pre-annotations (#701) -------------------------------------------------------------
@pytest.fixture
def predicted(tmp_path):
    """Two images: one ground-truth box each, and pre-annotations of 0.9, 0.5 and 0.2 (with a model)."""
    ds = fo.Dataset(f"test-activelabel-accept-{uuid.uuid4().hex[:8]}")
    samples = []
    for k in range(2):
        truth = fo.Detections(detections=[fo.Detection(label="cat", bounding_box=[0.0, 0.0, 0.1, 0.1])])
        pre = fo.Detections(
            detections=[
                fo.Detection(
                    label="cat", bounding_box=[0.1, 0.1, 0.2, 0.2], confidence=0.9, activelabel_model="m1"
                ),
                fo.Detection(
                    label="dog", bounding_box=[0.5, 0.5, 0.2, 0.2], confidence=0.5, activelabel_model="m1"
                ),
                fo.Detection(
                    label="dog", bounding_box=[0.7, 0.1, 0.1, 0.1], confidence=0.2, activelabel_model="m1"
                ),
            ]
        )
        samples.append(fo.Sample(filepath=str(tmp_path / f"p{k}.png"), ground_truth=truth, predictions=pre))
    ds.add_samples(samples)
    yield ds
    ds.delete()


def read_boxes(sample, name):
    value = sample[name]
    return [] if value is None else [(d.label, d.confidence) for d in value.detections]


@pytest.fixture
def boxes():
    """The (label, confidence) of the boxes of a field of a sample."""
    return read_boxes
