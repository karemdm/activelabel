"""push"""

import os
import subprocess
import sys

import fiftyone as fo
import pytest
from fiftyone_cases import build

from activelabel.fiftyone_bridge import edits, fields, push
from activelabel.images.manifest import EXCLUDED
from activelabel.images.tags import set_tags
from activelabel.labels.model import AnnotationSet, Label
from activelabel.labels.tasks import Task
from activelabel.workspace.projects import Project
from activelabel.workspace.tasks_store import TaskStore

pytestmark = pytest.mark.integration


def test_two_workspaces_do_not_overwrite_each_other(tmp_path, prefix):
    datasets = []
    for workspace, count in (("ws1", 3), ("ws2", 1)):
        folder = tmp_path / workspace
        folder.mkdir()
        datasets.append(
            push.sync_dataset(Project(1, "t", "", Task.DETECTION, ["cat"]), build(folder, count), None)
        )
    assert datasets[0].name != datasets[1].name
    assert len(fo.load_dataset(datasets[0].name)) == 3 and len(fo.load_dataset(datasets[1].name)) == 1


def test_sync_is_idempotent_and_removes(tmp_path, project):
    manifest = build(tmp_path)
    labels = {"i0": [Label("cat", bbox=[0.1, 0.1, 0.2, 0.2])]}
    annotations = AnnotationSet(Task.DETECTION, ["cat", "dog"], labels, {})
    dataset = push.sync_dataset(project, manifest, annotations)
    assert dataset.persistent and len(dataset) == 3
    again = push.sync_dataset(project, manifest, annotations)
    assert len(again) == 3
    sample = again.match(fo.ViewField("image_id") == "i0").first()
    assert sample.quality_issues == ["dark"] and sample.brightness == 10.0 and sample.image_size == [64, 48]
    assert sample.ground_truth.detections[0].label == "cat"
    assert "curation - quality issues" in again.list_saved_views()
    assert "curation - near duplicates" in again.list_saved_views()
    assert len(again.load_saved_view("curation - dark")) == 1
    manifest.set_status(["i1"], EXCLUDED, "x")
    manifest.delete(["i2"])
    again = push.sync_dataset(project, manifest, annotations)
    assert len(again) == 2
    assert len(again.match_tags("excluded")) == 1
    assert len(again.load_saved_view("curation - excluded")) == 1


def test_a_new_sample_starts_with_the_stored_tags(tmp_path, project):
    manifest = build(tmp_path)
    set_tags(tmp_path, {"i0": ["check", "hard"]})
    dataset = push.sync_dataset(project, manifest, None)
    assert edits.sample_tags(dataset, ["i0", "i1"]) == {"i0": ["check", "hard"], "i1": []}
    set_tags(tmp_path, {"i0": ["other"], "i1": ["new"]})  # an existing sample keeps the tags it has
    again = push.sync_dataset(project, manifest, None)
    assert edits.sample_tags(again, ["i0", "i1"]) == {"i0": ["check", "hard"], "i1": []}


def test_other_tasks_declare_fields(tmp_path, project):
    manifest = build(tmp_path, 1)
    project.task = Task.SEGMENTATION
    labels = {"i0": [Label("cat", polygons=[[[0.1, 0.1], [0.5, 0.1], [0.5, 0.5]]])]}
    dataset = push.sync_dataset(project, manifest, AnnotationSet(Task.SEGMENTATION, ["cat"], labels, {}))
    assert dataset.first().ground_truth.polylines[0].filled
    project.task = Task.KEYPOINTS
    kp = {"i0": [Label("p", keypoints=[[0.1, 0.2, 2], [0.0, 0.0, 0]])]}
    dataset = push.sync_dataset(project, manifest, AnnotationSet(Task.KEYPOINTS, ["p"], kp, {}))
    assert len(dataset.first().ground_truth.keypoints) == 1
    project.task = Task.CLASSIFICATION
    dataset = push.sync_dataset(project, manifest, None)
    assert dataset.get_field("ground_truth").document_type is fo.Classification


def test_refresh_after_task_deleted(tmp_path, project):
    manifest = build(tmp_path, 3)
    store = TaskStore(tmp_path)
    store.load()  # migration: every image in "Task 1"
    store.remove_images(["i2"])
    store.create("B", images=["i2"])
    dataset = push.sync_dataset(project, manifest, None)
    assert {"task-1", "task-2"} <= set(dataset.list_saved_views())
    manifest.delete(store.delete(1))  # the images of the deleted task go away too
    dataset = push.sync_dataset(project, manifest, None)
    assert "task-1" not in dataset.list_saved_views() and "task-2" in dataset.list_saved_views()
    assert dataset.distinct("task") == [2]


def test_an_edit_made_outside_a_session_is_kept(tmp_path, project):
    """A task opened for a look can be edited in the App too: the next refresh must not overwrite it."""
    manifest = build(tmp_path, 2)
    cat = [Label("cat", bbox=[0.1, 0.1, 0.2, 0.2])]
    dataset = push.sync_dataset(
        project, manifest, AnnotationSet(Task.DETECTION, ["cat", "dog"], {"i0": cat}, {})
    )
    sample = dataset.match(fo.ViewField("image_id") == "i0").first()
    sample[fields.GROUND_TRUTH].detections[0].label = "dog"  # edited in the App, no session open
    sample.save()
    dog = [Label("dog", bbox=[0.5, 0.5, 0.2, 0.2])]
    again = push.sync_dataset(
        project, manifest, AnnotationSet(Task.DETECTION, ["cat", "dog"], {"i1": dog}, {})
    )
    shown = {s["image_id"]: s[fields.GROUND_TRUTH] for s in again}
    assert shown["i0"].detections[0].label == "dog" and shown["i0"].detections[0].bounding_box == [
        0.1,
        0.1,
        0.2,
        0.2,
    ]
    assert shown["i1"].detections[0].label == "dog"  # not edited: refreshed from the project


def test_sync_reports_how_many_images_it_has_handled(tmp_path, project):
    manifest = build(tmp_path, 3)
    seen = []
    push.sync_dataset(project, manifest, None, lambda done, total: seen.append((done, total)))
    assert seen[0] == (0, 3) and seen[-1] == (3, 3)  # from none to all, in the order the work is done
    assert [done for done, _ in seen] == sorted(done for done, _ in seen)
    seen.clear()
    push.sync_dataset(project, manifest, None, lambda done, total: seen.append((done, total)))  # refresh
    assert seen[0] == (0, 3) and seen[-1] == (3, 3)


def _app_port(value):
    """The ``APP_PORT`` of a new process whose ``ACTIVELABEL_FIFTYONE_PORT`` is ``value`` (unset for None)."""
    code = "from activelabel.fiftyone_bridge import app as b; print(b.APP_PORT)"
    env = {k: v for k, v in os.environ.items() if k != "ACTIVELABEL_FIFTYONE_PORT"}
    if value is not None:
        env["ACTIVELABEL_FIFTYONE_PORT"] = value
    out = subprocess.run([sys.executable, "-c", code], env=env, capture_output=True, text=True, check=True)
    return int(out.stdout.strip())


def test_the_app_port_is_5161_unless_the_environment_names_another():
    port = _app_port
    assert (port(None), port(""), port("5183")) == (5161, 5161, 5183)


def test_a_removed_target_loses_its_field_and_a_new_type_its_fields(tmp_path, project):
    project.task, project.classes = Task.REGRESSION, ["age", "height"]
    manifest = build(tmp_path, 1)
    dataset = push.sync_dataset(project, manifest, None)
    project.classes = ["age"]
    dataset = push.sync_dataset(project, manifest, None)
    assert "ground_truth_height" not in dataset.get_field_schema()
    project.task, project.classes = Task.CLASSIFICATION, ["cat"]
    dataset = push.sync_dataset(project, manifest, None)
    schema = dataset.get_field_schema()
    assert "ground_truth_age" not in schema and fields.GROUND_TRUTH in schema
    assert fields.fields_of(dataset) == {}


def test_a_change_of_project_type_drops_the_predictions_of_the_old_type(tmp_path, project):
    manifest = build(tmp_path, 1)
    pre = {"i0": [Label("cat", bbox=[0.1, 0.1, 0.2, 0.2], score=0.5)]}
    push.sync_dataset(project, manifest, AnnotationSet(Task.DETECTION, ["cat"], pre, {}))
    project.task = Task.CLASSIFICATION
    dataset = push.sync_dataset(project, manifest, AnnotationSet(Task.CLASSIFICATION, ["cat"], {}, {}))
    assert dataset.get_field(fields.PREDICTIONS).document_type is fo.Classification
    project.task = Task.REGRESSION
    dataset = push.sync_dataset(project, manifest, AnnotationSet(Task.REGRESSION, ["cat"], {}, {}))
    assert fields.PREDICTIONS not in dataset.get_field_schema()
    assert fields.prediction_values(dataset, Task.REGRESSION) == [None]
