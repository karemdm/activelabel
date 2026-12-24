"""Tests of the values worked out from the labels of a project (``activelabel.labels.derived``)."""

from functools import partial

from activelabel.images.manifest import ImageRecord, Manifest
from activelabel.labels.derived import derived
from activelabel.labels.model import AnnotationSet, Label, load_annotations, save_annotations
from activelabel.labels.tasks import Task


def _build_count(calls, annotations):
    """Count the labels, noting each build in ``calls``."""
    calls.append(1)
    return sum(len(labels) for labels in annotations.images.values()) if annotations else 0


def _count(calls):
    return partial(_build_count, calls)


def test_a_value_is_kept_until_the_labels_or_the_images_change(tmp_path):
    """#2142: kept while nothing changed; a save is seen at once (no wait for the file clock)."""
    calls = []
    assert derived(tmp_path, "n", _count(calls)) == 0  # no labels yet
    save_annotations(tmp_path, AnnotationSet(Task.CLASSIFICATION, ["a"], {"x": [Label("a")]}, {}))
    assert derived(tmp_path, "n", _count(calls)) == 1
    assert derived(tmp_path, "n", _count(calls)) == 1 and len(calls) == 2  # kept
    annotations = load_annotations(tmp_path)
    annotations.images["y"] = [Label("a")]
    save_annotations(tmp_path, annotations)
    assert derived(tmp_path, "n", _count(calls)) == 2 and len(calls) == 3
    Manifest(tmp_path).add([ImageRecord("x", "x.jpg", "images/x.jpg", 1, 1, 1, "2026-01-01T00:00:00+00:00")])
    assert derived(tmp_path, "n", _count(calls)) == 2 and len(calls) == 4  # the images changed
    assert derived(tmp_path, "other", _count(calls)) == 2 and len(calls) == 5  # another value apart
