"""datasets"""

import fiftyone as fo
import pytest
from fiftyone_cases import _sample, _video_manifest, attribute_project, build, plain_dataset

from activelabel.core.storage import write_json
from activelabel.fiftyone_bridge import datasets as bridge_datasets
from activelabel.fiftyone_bridge import edits, fields, push
from activelabel.fiftyone_bridge import video as video_fiftyone
from activelabel.fiftyone_bridge.labels import labels_from_fo
from activelabel.fiftyone_bridge.names import recorded_name
from activelabel.labels.model import AnnotationSet, Label
from activelabel.labels.tasks import Task
from activelabel.workspace.projects import Project
from activelabel.workspace.tasks_store import TaskStore

pytestmark = pytest.mark.integration


def test_dataset_names_differ_between_workspaces(tmp_path, prefix):
    one, two = tmp_path / "ws1" / "1", tmp_path / "ws2" / "1"  # the same project id in two workspaces
    one.mkdir(parents=True), two.mkdir(parents=True)
    name_one, name_two = bridge_datasets.dataset_name(one, 1), bridge_datasets.dataset_name(two, 1)
    assert name_one != name_two and name_one.startswith(f"{prefix}-1-") and name_two.startswith(prefix)
    assert bridge_datasets.dataset_name(one, 1) == name_one  # chosen once, recorded in the project folder
    assert recorded_name(one) == name_one


def test_dataset_of_earlier_versions_keeps_its_name(tmp_path, prefix):
    manifest = build(tmp_path)
    legacy = plain_dataset(f"{prefix}-1", manifest)
    assert bridge_datasets.dataset_name(tmp_path, 1) == legacy.name
    dataset = push.sync_dataset(Project(1, "t", "", Task.DETECTION, ["cat"]), manifest, None)
    assert dataset.name == legacy.name and len(dataset) == 3


def test_dataset_of_another_workspace_is_not_adopted(tmp_path, prefix):
    mine, other = tmp_path / "mine", tmp_path / "other"
    mine.mkdir()
    manifest = build(other)
    foreign = plain_dataset(f"{prefix}-1", manifest)
    name = bridge_datasets.dataset_name(mine, 1)
    assert name != foreign.name and len(fo.load_dataset(foreign.name)) == 3
    empty = fo.Dataset(f"{prefix}-2", persistent=True)  # empty: whose it is cannot be told
    assert bridge_datasets.dataset_name(mine, 2) != empty.name


def test_delete_dataset_removes_only_the_projects_own(tmp_path, prefix):
    mine, other = tmp_path / "mine", tmp_path / "other"
    mine.mkdir()
    foreign_manifest = build(other)
    foreign = fo.Dataset(f"{prefix}-1", persistent=True)
    foreign.add_samples(
        [fo.Sample(filepath=str(foreign_manifest.file_path(r).resolve())) for r in foreign_manifest.all()]
    )
    dataset = push.sync_dataset(Project(1, "t", "", Task.DETECTION, ["cat"]), build(mine), None)
    assert bridge_datasets.delete_dataset(mine, 1, recorded_name(mine)) is True
    assert not fo.dataset_exists(dataset.name) and fo.dataset_exists(foreign.name)
    assert (
        bridge_datasets.delete_dataset(mine, 1, None) is False
    )  # the plain name holds another workspace's images
    assert fo.dataset_exists(foreign.name)


def test_delete_dataset_of_earlier_versions_after_the_folder_is_gone(tmp_path, prefix):
    manifest = build(tmp_path)
    legacy = plain_dataset(f"{prefix}-1", manifest)
    assert bridge_datasets.delete_dataset(tmp_path, 1, None) is True and not fo.dataset_exists(legacy.name)
    assert bridge_datasets.delete_dataset(tmp_path, 1, None) is False  # nothing left; never raises


def test_label_tags_are_written_into_fiftyone(tmp_path, project):
    manifest = build(tmp_path)
    labels = {"i0": [Label("cat", bbox=[0.1, 0.1, 0.2, 0.2], tags=["hard"]), Label("dog", bbox=[0, 0, 1, 1])]}
    dataset = push.sync_dataset(project, manifest, AnnotationSet(Task.DETECTION, ["cat", "dog"], labels, {}))
    sample = dataset.match(fo.ViewField("image_id") == "i0").first()
    assert [list(d.tags) for d in sample.ground_truth.detections] == [["hard"], []]


def test_classification_ground_truth_is_one_class(tmp_path, project):
    manifest = build(tmp_path, 2)
    project.task = Task.CLASSIFICATION
    labels = {"i0": [Label("cat"), Label("dog")]}
    gt = AnnotationSet(Task.CLASSIFICATION, ["cat", "dog"], labels, {})
    dataset = push.sync_dataset(project, manifest, gt)
    sample = dataset.match(fo.ViewField("image_id") == "i0").first()
    assert sample.ground_truth.label == "cat"
    assert dataset.match(fo.ViewField("image_id") == "i1").first().ground_truth is None


def test_video_task_view_groups_frames(tmp_path, project):
    manifest = _video_manifest(tmp_path)
    store = TaskStore(tmp_path)
    store.load()  # migration: every image in "Task 1"
    store.delete(1)
    store.create("Clips", images=["v0", "v1", "v2", "v3"], source={"video": "va"})
    dataset = push.sync_dataset(project, manifest, None)
    sample = dataset.match(fo.ViewField("image_id") == "v0").first()
    assert (sample.video, sample.frame_number, sample.time) == ("va", 30, 3.0)
    view = dataset.load_saved_view("task-2")
    assert view._is_dynamic_groups  # noqa: SLF001
    assert len(view) == 2  # two videos, two groups
    assert view.get_dynamic_group("va").values("frame_number") == [10, 30]


def test_sync_publishes_the_stored_videos_as_a_video_dataset(tmp_path, project):
    manifest = _video_manifest(tmp_path)
    (tmp_path / "videos").mkdir()
    (tmp_path / "videos" / "va.mp4").write_bytes(b"x")  # only "va" is stored: "vb" is left out
    info = {"id": "va", "name": "a.mp4", "fps": 10.0, "frames": 40, "duration": 4.0, "width": 64,
            "height": 48, "size_bytes": 1}  # fmt: skip
    write_json(tmp_path / "videos.json", [info])
    labels = {
        "v0": [Label("cat", bbox=[0.1, 0.1, 0.2, 0.2])],
        "v2": [Label("cat", bbox=[0.2, 0.2, 0.2, 0.2], score=0.5)],
    }
    dataset = push.sync_dataset(project, manifest, AnnotationSet(Task.DETECTION, ["cat", "dog"], labels, {}))
    name = video_fiftyone.video_dataset_name(dataset.name)
    try:
        videos = fo.load_dataset(name)
        assert videos.values("video") == ["va"] and sorted(videos.first().frames.keys()) == [11, 31]
        assert videos.first().frames[11]["predictions"].detections[0].label == "cat"  # the pre-annotation
        assert videos.load_saved_view(f"{video_fiftyone.CLASS_VIEW_PREFIX}cat").values("support") == [
            [11, 31]
        ]
    finally:
        assert bridge_datasets.delete_dataset(tmp_path, 1, dataset.name) is True
    assert not fo.dataset_exists(name)


def test_an_editable_dataset_is_marked_for_the_annotate_mode_plugin(tmp_path, project):
    """The App plugin opens the image window in Annotate mode only for a dataset marked editable."""
    manifest = build(tmp_path, 1)
    cat = {"i0": [Label("cat", bbox=[0.1, 0.1, 0.2, 0.2])]}
    dataset = push.sync_dataset(project, manifest, AnnotationSet(Task.DETECTION, ["cat", "dog"], cat, {}))
    assert dataset.info[edits.EDITABLE_INFO] is True
    assert dataset.info["project_id"] == project.id


def test_polygons_are_written_closed_and_filled_and_new_ones_default_to_that(tmp_path, project):
    """#457: closed+filled polygons; the label schema makes polylines drawn in the App closed and filled."""
    project.task = Task.SEGMENTATION
    manifest = build(tmp_path, 1)
    labels = {"i0": [Label("cat", polygons=[[[0.1, 0.1], [0.5, 0.1], [0.5, 0.5]]])]}
    dataset = push.sync_dataset(project, manifest, AnnotationSet(Task.SEGMENTATION, ["cat"], labels, {}))
    polyline = dataset.first().ground_truth.polylines[0]
    assert polyline.closed and polyline.filled
    attributes = {a["name"]: a for a in dataset.label_schemas[fields.GROUND_TRUTH]["attributes"]}
    assert attributes["closed"]["default"] is True and attributes["filled"]["default"] is True


def test_sync_stops_when_the_progress_callback_raises(tmp_path, project):
    manifest = build(tmp_path, 3)

    def stop(done, total):
        raise RuntimeError("cancelled")

    with pytest.raises(RuntimeError, match="cancelled"):
        push.sync_dataset(project, manifest, None, stop)


def test_label_origins_of_a_classification_are_empty(tmp_path, project):
    project.task = Task.CLASSIFICATION
    manifest = build(tmp_path, 1)
    labels = {"i0": [Label("cat")]}
    dataset = push.sync_dataset(project, manifest, AnnotationSet(Task.CLASSIFICATION, ["cat"], labels, {}))
    assert edits.label_origins(dataset, ["i0"], Task.CLASSIFICATION) == {}
    assert not _sample(dataset, "i0")[fields.LABEL_REFS]


def test_the_values_are_written_and_a_default_is_an_empty_field(tmp_path, project):
    manifest = build(tmp_path, 1)
    attribute_project(project)
    labels = {"i0": [Label("cat", bbox=[0.1, 0.1, 0.2, 0.2], attributes={"color": "blue", "age": 2.5})]}
    dataset = push.sync_dataset(project, manifest, AnnotationSet(Task.DETECTION, ["cat"], labels, {}))
    det = dataset.first().ground_truth.detections[0]
    assert (det.color, det.age) == ("blue", 2.5)
    assert getattr(det, "ok", None) is None and getattr(det, "note", None) is None
    (read,) = labels_from_fo(dataset.first().ground_truth, Task.DETECTION)
    assert read.attributes == {"color": "blue", "age": 2.5}


def test_the_far_end_of_a_duplicate_chain_is_no_duplicate_in_fiftyone(tmp_path, project):
    """#910: A kept, B flagged against it, C chained through B only: C has no duplicate_of nor group."""
    manifest = build(tmp_path)
    manifest.update({"i1": {"issues": ["near_duplicate"]}})
    write_json(tmp_path / "curation.json", {"duplicate_of": {"i1": "i0", "i2": "i0"}})
    dataset = push.sync_dataset(project, manifest, None)
    value = {s.image_id: (s.duplicate_of, s.duplicate_group) for s in dataset}
    assert value == {"i0": (None, "i0"), "i1": ("i0", "i0"), "i2": (None, None)}
    assert len(dataset.load_saved_view("curation - near duplicates")) == 2
