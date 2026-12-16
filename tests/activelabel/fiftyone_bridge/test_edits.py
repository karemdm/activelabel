"""edits"""

import fiftyone as fo
import pytest
from fiftyone_cases import _sample, build, values

from activelabel.annotate import sessions
from activelabel.annotations.links import label_hash
from activelabel.fiftyone_bridge import edits, fields, push
from activelabel.labels.model import AnnotationSet, Label
from activelabel.labels.tasks import Task

pytestmark = pytest.mark.integration


def test_sample_tags_leave_out_the_tags_activelabel_uses(tmp_path, project):
    manifest = build(tmp_path)
    dataset = push.sync_dataset(project, manifest, None)
    sample = dataset.match(fo.ViewField("image_id") == "i0").first()
    sample.tags = ["check", "excluded", "exclude", "blurry"]
    sample.save()
    assert edits.sample_tags(dataset, ["i0", "i1", "nope"]) == {"i0": ["check", "blurry"], "i1": []}
    assert edits.sample_tags(dataset, []) == {}


def test_open_session_keeps_only_the_images_edited_in_fiftyone(tmp_path, project):
    manifest = build(tmp_path)
    cat, dog = [Label("cat", bbox=[0.1, 0.1, 0.2, 0.2])], [Label("dog", bbox=[0.5, 0.5, 0.2, 0.2])]
    old = AnnotationSet(Task.DETECTION, ["cat", "dog"], {"i0": cat, "i1": cat}, {})
    dataset = push.sync_dataset(project, manifest, old)
    assert edits.edited_images(dataset, ["i0", "i1", "i2"], Task.DETECTION) == set()
    sessions.create(tmp_path, "fiftyone", "all", ["i0", "i1"], [], {})
    sample = dataset.match(fo.ViewField("image_id") == "i0").first()
    sample[fields.GROUND_TRUTH].detections[0].bounding_box = [0.2, 0.2, 0.2, 0.2]  # edited in the App
    sample.save()
    assert edits.edited_images(dataset, ["i0", "i1"], Task.DETECTION) == {"i0"}

    new = AnnotationSet(Task.DETECTION, ["cat", "dog"], {"i0": dog, "i1": dog}, {})
    again = push.sync_dataset(project, manifest, new)
    view = again.match(fo.ViewField("image_id").is_in(["i0", "i1"]))
    shown = {s["image_id"]: s[fields.GROUND_TRUTH].detections[0] for s in view}
    assert shown["i0"].label == "cat" and shown["i0"].bounding_box == [0.2, 0.2, 0.2, 0.2]  # edit kept
    assert shown["i1"].label == "dog"  # not edited in FiftyOne: shows the new project labels
    assert edits.written_labels(again, ["i0", "i1"]) == {"i0": label_hash(cat), "i1": label_hash(dog)}


def test_a_sample_without_a_fingerprint_counts_as_edited(tmp_path, project):
    """A dataset written by an earlier version: its edits cannot be told apart, so they are kept."""
    manifest = build(tmp_path, count=1)
    dataset = push.sync_dataset(project, manifest, None)
    sample = dataset.first()
    assert not edits.is_edited(sample, Task.DETECTION)
    sample[fields.WRITTEN] = None
    sample.save()
    assert edits.is_edited(sample, Task.DETECTION)


def test_a_value_edited_in_the_app_is_kept_and_read_back(tmp_path, project):
    project.task, project.classes = Task.REGRESSION, ["age"]
    manifest = build(tmp_path, 2)
    first = AnnotationSet(Task.REGRESSION, ["age"], {"i0": values(age=31.0), "i1": values(age=5.0)}, {})
    dataset = push.sync_dataset(project, manifest, first)
    sample = dataset.match(fo.ViewField("image_id") == "i0").first()
    sample["ground_truth_age"] = 33.5  # edited in the App
    sample.save()
    assert edits.edited_images(dataset, ["i0", "i1"], Task.REGRESSION) == {"i0"}
    second = AnnotationSet(Task.REGRESSION, ["age"], {"i0": values(age=40.0), "i1": values(age=6.0)}, {})
    again = push.sync_dataset(project, manifest, second)
    shown = {s["image_id"]: s["ground_truth_age"] for s in again}
    assert shown == {"i0": 33.5, "i1": 6.0}  # the edit stays; the other image follows the project
    view = again.match(fo.ViewField("image_id").is_in(["i0", "i1"]))
    truths = dict(
        zip(
            view.values("image_id"),
            fields.truth_values(view, Task.REGRESSION, {"age": "ground_truth_age"}),
            strict=True,
        )
    )
    assert truths == {"i0": {"age": 33.5}, "i1": {"age": 6.0}}
    edits.restore_project_labels(again, ["i0"], Task.REGRESSION, {"i0": values(age=40.0)})
    assert again.match(fo.ViewField("image_id") == "i0").first()["ground_truth_age"] == 40.0
    assert edits.edited_images(again, ["i0"], Task.REGRESSION) == set()


def test_label_origins_follow_the_ids_and_leave_out_images_without_any(tmp_path, project):
    manifest = build(tmp_path, 3)
    cat, dog = Label("cat", bbox=[0.1, 0.1, 0.2, 0.2]), Label("dog", bbox=[0.5, 0.5, 0.2, 0.2])
    labels = {"i0": [cat, dog], "i1": [cat]}
    dataset = push.sync_dataset(project, manifest, AnnotationSet(Task.DETECTION, ["cat", "dog"], labels, {}))
    sample = _sample(dataset, "i0")
    sample[fields.GROUND_TRUTH].detections.append(fo.Detection(label="cat", bounding_box=[0, 0, 0.1, 0.1]))
    sample[fields.GROUND_TRUTH].detections[0].bounding_box = [0.7, 0.7, 0.2, 0.2]  # moved far, same id
    sample.save()
    origins = edits.label_origins(dataset, ["i0", "i1", "i2"], Task.DETECTION)
    assert origins == {"i0": [label_hash([cat]), label_hash([dog]), None], "i1": [label_hash([cat])]}
    assert edits.label_origins(dataset, [], Task.DETECTION) == {}


def test_edit_stamp_moves_only_when_a_sample_of_those_images_is_saved(tmp_path, project):
    manifest = build(tmp_path)
    dataset = push.sync_dataset(project, manifest, None)
    ids = ["i0", "i1"]
    first = edits.edit_stamp(dataset, ids)
    assert edits.edit_stamp(dataset, ids) == first and first.startswith("2:")
    other = dataset.match(fo.ViewField("image_id") == "i2").first()
    other.tags = ["look"]
    other.save()
    assert edits.edit_stamp(dataset, ids) == first  # another image
    sample = dataset.match(fo.ViewField("image_id") == "i0").first()
    sample.tags = ["look"]
    sample.save()
    assert edits.edit_stamp(dataset, ids) != first
    assert edits.edit_stamp(dataset, ["missing"]) == "0:"
