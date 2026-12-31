"""Tests of the export of a selection of images (``activelabel.exporting.selection``)."""

import zipfile

import pytest
from sample_images import make_image

from activelabel.core.errors import CodedError
from activelabel.exporting.selection import export_selection, selection_data
from activelabel.images.ingest import ingest_files
from activelabel.images.manifest import Manifest
from activelabel.labels.model import AnnotationSet, Label, save_annotations
from activelabel.labels.tasks import Task
from activelabel.workspace.projects import Project


def _project(tmp_path, task, classes):
    folder = tmp_path / "p"
    manifest = Manifest(folder)
    files = []
    for k in range(4):
        path = make_image(tmp_path / "src" / f"{k}.png", seed=k, fmt="PNG")
        files.append((path.name, path.open("rb")))
    ingest_files(manifest, files)
    for _, stream in files:
        stream.close()
    ids = [r.id for r in manifest.all()]
    project = Project(id=1, name="P", description="", task=task, classes=list(classes))
    return folder, project, ids


def test_a_classification_image_without_a_label_or_waiting_for_review_is_left_out(tmp_path):
    folder, project, ids = _project(tmp_path, Task.CLASSIFICATION, ["cat"])
    images = {ids[0]: [Label("cat")], ids[1]: [Label("dog")], ids[2]: [Label("cat", score=0.9)]}
    save_annotations(folder, AnnotationSet(Task.CLASSIFICATION, ["cat"], images, {}))
    data = selection_data(folder, project, [ids[0], ids[1], ids[2], ids[3], "unknown", ids[0]])
    assert data["parts"] == {"train": [ids[0], ids[1]]} and data["left_out"] == 2
    assert data["classes"] == ["cat", "dog"]  # a class only the labels have comes after the project's


def test_nothing_exportable_is_refused(tmp_path):
    folder, project, ids = _project(tmp_path, Task.CLASSIFICATION, ["cat"])
    with pytest.raises(CodedError, match="None of the selected images"):
        selection_data(folder, project, ids)


def test_a_detection_image_without_objects_goes_in_with_an_empty_label_file(tmp_path):
    folder, project, ids = _project(tmp_path, Task.DETECTION, ["a"])
    boxes = {ids[0]: [Label("a", bbox=[0, 0, 1, 1])]}
    save_annotations(folder, AnnotationSet(Task.DETECTION, ["a"], boxes, {}))
    target = tmp_path / "out.zip"
    summary = export_selection(folder, project, ids[:2], "yolo", target)
    assert summary["images"] == 2 and summary["groups"] == {"train": 2} and summary["left_out"] == 0
    names = zipfile.ZipFile(target).namelist()
    assert sum(n.startswith("labels/train/") for n in names) == 2
