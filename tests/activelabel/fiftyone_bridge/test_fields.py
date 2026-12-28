"""fields"""

import math

import fiftyone as fo
import pytest
from fiftyone_cases import _sample, attribute_project, build, values

from activelabel.annotations.links import label_hash
from activelabel.fiftyone_bridge import app, edits, fields, push, sessions, views
from activelabel.fiftyone_bridge.labels import fingerprint, labels_from_fo
from activelabel.labels.attributes import AttributeSpec, check_attributes
from activelabel.labels.model import AnnotationSet, Label
from activelabel.labels.tasks import Task

pytestmark = pytest.mark.integration


def test_open_fiftyone_session_keeps_its_ground_truth(tmp_path, project):
    manifest = build(tmp_path)
    cat = Label("cat", bbox=[0.1, 0.1, 0.2, 0.2])
    dataset = push.sync_dataset(project, manifest, AnnotationSet(Task.DETECTION, ["cat"], {}, {}))
    sessions.create(tmp_path, "fiftyone", "all", ["i0"], [], {})
    sample = dataset.match(fo.ViewField("image_id") == "i0").first()
    sample[fields.GROUND_TRUTH] = fields._ground_truth(Task.DETECTION, [cat])  # edited in the App
    sample.save()
    annotations = AnnotationSet(Task.DETECTION, ["cat"], {"i0": [], "i1": [cat]}, {})
    again = push.sync_dataset(project, manifest, annotations)
    kept = again.match(fo.ViewField("image_id") == "i0").first()[fields.GROUND_TRUTH]
    assert len(kept.detections) == 1  # not overwritten by the (empty) project labels
    other = again.match(fo.ViewField("image_id") == "i1").first()[fields.GROUND_TRUTH]
    assert len(other.detections) == 1  # images outside the session are refreshed


def test_a_keypoint_without_visibility_counts_as_visible():
    label = Label("p", keypoints=[[0.1, 0.2], [0.3, 0.4, 2], [0.5, 0.6, 0]])  # [x, y] has no third value
    pose = fields._ground_truth(Task.KEYPOINTS, [label]).keypoints[0]
    assert list(pose.points[0]) == [0.1, 0.2] and list(pose.points[1]) == [0.3, 0.4]
    assert pose.points[2][0] != pose.points[2][0]  # not labeled: NaN
    assert pose.visibility == [2, 2, 0]


def test_an_edit_in_activelabel_is_shown_unless_fiftyone_holds_edits(tmp_path, project):
    """#588: a sample is rewritten with the edited labels; one edited in the App keeps its edits."""
    manifest = build(tmp_path, count=2)
    cat = [Label("cat", bbox=[0.1, 0.1, 0.2, 0.2])]
    dataset = push.sync_dataset(project, manifest, AnnotationSet(Task.DETECTION, ["cat"], {"i0": cat}, {}))
    dog = [Label("dog", bbox=[0.3, 0.3, 0.2, 0.2])]
    assert views.show_project_labels(dataset, "i0", Task.DETECTION, dog)
    sample = dataset.match(fo.ViewField("image_id") == "i0").first()
    assert sample[fields.GROUND_TRUTH].detections[0].label == "dog"
    assert sample[fields.WRITTEN_LABELS] == label_hash(dog) and not edits.is_edited(sample, Task.DETECTION)
    sample[fields.GROUND_TRUTH].detections[0].bounding_box = [0.5, 0.5, 0.2, 0.2]  # edited in the App
    sample.save()
    assert not views.show_project_labels(dataset, "i0", Task.DETECTION, cat)
    assert (
        dataset.match(fo.ViewField("image_id") == "i0").first()[fields.GROUND_TRUTH].detections[0].label
        == "dog"
    )
    assert not views.show_project_labels(dataset, "missing", Task.DETECTION, cat)


@pytest.mark.parametrize(
    ("task", "labels"),
    [
        (Task.DETECTION, {"i0": [Label("cat", bbox=[0.1, 0.1, 0.2, 0.2])]}),
        (Task.SEGMENTATION, {"i0": [Label("cat", polygons=[[[0.1, 0.1], [0.5, 0.1], [0.5, 0.5]]])]}),
        (Task.CLASSIFICATION, {"i0": [Label("cat")]}),
    ],
)
def test_ground_truth_can_be_edited_in_the_app_with_the_projects_classes(tmp_path, project, task, labels):
    """#392: the App's Annotate mode only edits a field with an active label schema."""
    project.task = task
    manifest = build(tmp_path, 2)
    dataset = push.sync_dataset(project, manifest, AnnotationSet(task, ["cat", "dog"], labels, {}))
    assert dataset.active_label_schemas == [fields.GROUND_TRUTH, fields.PREDICTIONS]  # #701: same schema
    assert dataset.label_schemas[fields.GROUND_TRUTH]["classes"] == ["cat", "dog"]
    assert dataset.label_schemas[fields.PREDICTIONS]["classes"] == ["cat", "dog"]
    project.classes = ["cat", "dog", "bird"]
    again = push.sync_dataset(project, manifest, AnnotationSet(task, project.classes, labels, {}))
    assert again.label_schemas[fields.GROUND_TRUTH]["classes"] == ["cat", "dog", "bird"]


def test_the_app_shows_only_the_labels_and_hides_the_internal_fields(tmp_path, project):
    """#699: only ground_truth (and the pre-annotations, #701) are drawn; ActiveLabel's fields are folded."""
    manifest = build(tmp_path, 2)
    labels = {"i0": [Label("cat", bbox=[0.1, 0.1, 0.2, 0.2])]}
    dataset = push.sync_dataset(project, manifest, AnnotationSet(Task.DETECTION, ["cat"], labels, {}))
    assert list(dataset.app_config.active_fields.paths) == [fields.GROUND_TRUTH, fields.PREDICTIONS]
    groups = {g.name: g for g in dataset.app_config.sidebar_groups}
    internal = groups[fields.INTERNAL_GROUP]
    assert fields.WRITTEN in internal.paths and internal.expanded is False
    assert all(fields.WRITTEN not in g.paths for g in groups.values() if g.name != fields.INTERNAL_GROUP)
    before = [(g.name, list(g.paths)) for g in dataset.app_config.sidebar_groups]
    app.tidy_app(dataset)  # a second call changes nothing
    assert [(g.name, list(g.paths)) for g in dataset.app_config.sidebar_groups] == before


def test_keypoints_are_shown_but_not_editable_in_the_app(tmp_path, project):
    """The FiftyOne App (1.22) cannot edit keypoints: no label schema, the labels are only shown."""
    project.task = Task.KEYPOINTS
    manifest = build(tmp_path, 1)
    kp = {"i0": [Label("cat", keypoints=[[0.1, 0.2, 2], [0.3, 0.4, 2]])]}
    dataset = push.sync_dataset(project, manifest, AnnotationSet(Task.KEYPOINTS, ["cat"], kp, {}))
    assert app.enable_editing(dataset, project) is False
    assert fields.GROUND_TRUTH not in dataset.active_label_schemas
    assert dataset.info[edits.EDITABLE_INFO] is False  # the App plugin leaves it in Explore mode
    assert dataset.info[fields.TASK_INFO] == "keypoints"  # and offers "Edit in ActiveLabel" (#807)


def test_the_edit_panel_shows_only_what_a_person_edits(tmp_path, project):
    """confidence, index, mask_path and the free attributes dict are not offered in the App's edit panel."""
    manifest = build(tmp_path, 1)
    cat = {"i0": [Label("cat", bbox=[0.1, 0.1, 0.2, 0.2])]}
    dataset = push.sync_dataset(project, manifest, AnnotationSet(Task.DETECTION, ["cat", "dog"], cat, {}))
    names = {a["name"] for a in dataset.label_schemas[fields.GROUND_TRUTH]["attributes"]}
    assert not names & fields.HIDDEN_ATTRIBUTES
    assert dataset.label_schemas[fields.GROUND_TRUTH]["classes"] == ["cat", "dog"]


def test_target_fields_are_one_float_field_per_target():
    assert fields.target_fields(["age", "Idade média", "age!", ""]) == {
        "age": "ground_truth_age",
        "Idade média": "ground_truth_idade_média",
        "age!": "ground_truth_age_2",
        "": "ground_truth_target",
    }


def test_a_regression_project_has_a_float_field_per_target(tmp_path, project):
    project.task, project.classes = Task.REGRESSION, ["age", "height"]
    manifest = build(tmp_path, 2)
    truth = AnnotationSet(Task.REGRESSION, project.classes, {"i0": values(age=31.0, height=1.75)}, {})
    dataset = push.sync_dataset(project, manifest, truth)
    assert fields.GROUND_TRUTH not in dataset.get_field_schema()
    shown = {s["image_id"]: (s["ground_truth_age"], s["ground_truth_height"]) for s in dataset}
    assert shown == {"i0": (31.0, 1.75), "i1": (None, None)}
    assert fields.fields_of(dataset) == {"age": "ground_truth_age", "height": "ground_truth_height"}
    assert not set(dataset.active_label_schemas) & {"ground_truth_age", "ground_truth_height"}  # view only
    assert app.enable_editing(dataset, project) is False
    assert edits.edited_images(dataset, ["i0", "i1"], Task.REGRESSION) == set()


def test_the_refs_map_each_detection_to_the_hash_of_its_project_label(tmp_path, project):
    manifest = build(tmp_path, 2)
    cat, dog = Label("cat", bbox=[0.1, 0.1, 0.2, 0.2]), Label("dog", bbox=[0.5, 0.5, 0.2, 0.2])
    no_box = Label("cat")  # nothing to draw: not written, not in the refs
    labels = {"i0": [cat, no_box, dog]}
    dataset = push.sync_dataset(project, manifest, AnnotationSet(Task.DETECTION, ["cat", "dog"], labels, {}))
    sample = _sample(dataset, "i0")
    detections = sample[fields.GROUND_TRUTH].detections
    assert len(detections) == 2
    assert sample[fields.LABEL_REFS] == {
        detections[0].id: label_hash([cat]),
        detections[1].id: label_hash([dog]),
    }
    assert label_hash([no_box]) not in sample[fields.LABEL_REFS].values()
    assert not _sample(dataset, "i1")[fields.LABEL_REFS]


def test_mark_applied_refs_the_labels_read_exactly_as_project_labels(tmp_path, project):
    manifest = build(tmp_path, 2)
    cat, dog = Label("cat", bbox=[0.1, 0.1, 0.2, 0.2]), Label("dog", bbox=[0.5, 0.5, 0.2, 0.2])
    dataset = push.sync_dataset(
        project, manifest, AnnotationSet(Task.DETECTION, ["cat", "dog"], {"i0": [cat, dog]}, {})
    )
    sample = _sample(dataset, "i0")
    detections = sample[fields.GROUND_TRUTH].detections
    detections[0].bounding_box = [0.7, 0.7, 0.2, 0.2]  # moved in the App
    sample.save()
    moved = Label("cat", bbox=[0.7, 0.7, 0.2, 0.2])
    assert edits.mark_applied(dataset, ["i0", "i1"], Task.DETECTION, {"i0": [moved, dog]}) == 2
    sample = _sample(dataset, "i0")
    ids = [d.id for d in sample[fields.GROUND_TRUTH].detections]
    assert sample[fields.LABEL_REFS] == {ids[0]: label_hash([moved]), ids[1]: label_hash([dog])}
    assert sample[fields.WRITTEN_LABELS] == label_hash([moved, dog])
    # a label the project did not take as it is has no ref
    assert edits.mark_applied(dataset, ["i0"], Task.DETECTION, {"i0": [dog]}) == 1
    assert _sample(dataset, "i0")[fields.LABEL_REFS] == {ids[1]: label_hash([dog])}
    assert not _sample(dataset, "i1")[fields.LABEL_REFS]


def test_mark_applied_leaves_an_image_edited_after_the_pull_still_edited(tmp_path, project):
    manifest = build(tmp_path, 2)
    cat, dog = Label("cat", bbox=[0.1, 0.1, 0.2, 0.2]), Label("dog", bbox=[0.5, 0.5, 0.2, 0.2])
    dataset = push.sync_dataset(
        project, manifest, AnnotationSet(Task.DETECTION, ["cat", "dog"], {"i0": [cat], "i1": [dog]}, {})
    )
    for image_id in ("i0", "i1"):  # edited in the App, then pulled
        sample = _sample(dataset, image_id)
        sample[fields.GROUND_TRUTH].detections[0].bounding_box = [0.6, 0.6, 0.2, 0.2]
        sample.save()
    marks = edits.fingerprints(dataset, ["i0", "i1"], Task.DETECTION)
    sample = _sample(dataset, "i1")  # a second edit after the pull
    sample[fields.GROUND_TRUTH].detections[0].bounding_box = [0.8, 0.8, 0.1, 0.1]
    sample.save()
    taken = Label("cat", bbox=[0.6, 0.6, 0.2, 0.2])
    count = edits.mark_applied(dataset, ["i0", "i1"], Task.DETECTION, {"i0": [taken], "i1": [dog]}, marks)
    assert count == 1
    assert edits.edited_images(dataset, ["i0", "i1"], Task.DETECTION) == {"i1"}
    assert _sample(dataset, "i0")[fields.WRITTEN_LABELS] == label_hash([taken])


# -- pre-annotations in their own field (#701) ---------------------------------------------
def test_pre_annotations_are_written_to_predictions_with_score_and_model(tmp_path, project):
    manifest = build(tmp_path, 2)
    cat = Label("cat", bbox=[0.1, 0.1, 0.2, 0.2])
    dog = Label("dog", bbox=[0.5, 0.5, 0.2, 0.2], score=0.75, model="m3")
    labels = {"i0": [cat, dog], "i1": [dog]}
    dataset = push.sync_dataset(project, manifest, AnnotationSet(Task.DETECTION, ["cat", "dog"], labels, {}))
    sample = _sample(dataset, "i0")
    assert [d.label for d in sample[fields.GROUND_TRUTH].detections] == ["cat"]
    (pre,) = sample[fields.PREDICTIONS].detections
    assert (pre.label, pre.confidence, pre["activelabel_model"]) == ("dog", 0.75, "m3")
    assert _sample(dataset, "i1")[fields.GROUND_TRUTH] is None
    assert not edits.edited_images(dataset, ["i0", "i1"], Task.DETECTION)
    ids = [sample[fields.GROUND_TRUTH].detections[0].id, pre.id]
    assert sample[fields.LABEL_REFS] == {ids[0]: label_hash([cat]), ids[1]: label_hash([dog])}
    assert edits.label_origins(dataset, ["i0"], Task.DETECTION) == {
        "i0": [label_hash([cat]), label_hash([dog])]
    }


def test_a_pre_annotation_moved_deleted_or_accepted_in_the_app_is_an_edit(tmp_path, project):
    manifest = build(tmp_path, 3)
    dog = Label("dog", bbox=[0.5, 0.5, 0.2, 0.2], score=0.75, model="m3")
    labels = {f"i{k}": [dog] for k in range(3)}
    dataset = push.sync_dataset(project, manifest, AnnotationSet(Task.DETECTION, ["cat", "dog"], labels, {}))
    moved = _sample(dataset, "i0")
    moved[fields.PREDICTIONS].detections[0].bounding_box = [0.4, 0.5, 0.2, 0.2]
    moved.save()
    deleted = _sample(dataset, "i1")
    deleted[fields.PREDICTIONS].detections = []
    deleted.save()
    accepted = _sample(dataset, "i2")
    box = accepted[fields.PREDICTIONS].detections.pop()
    box.confidence = None
    accepted[fields.GROUND_TRUTH] = fo.Detections(detections=[box])
    accepted.save()
    assert edits.edited_images(dataset, ["i0", "i1", "i2"], Task.DETECTION) == {"i0", "i1", "i2"}
    edits.mark_applied(dataset, ["i2"], Task.DETECTION, {"i2": [Label("dog", bbox=[0.5, 0.5, 0.2, 0.2])]})
    sample = _sample(dataset, "i2")
    assert sample[fields.LABEL_REFS] == {box.id: label_hash([dog])}  # the accepted label keeps its origin
    assert edits.edited_images(dataset, ["i2"], Task.DETECTION) == set()


def test_without_pre_annotations_the_fingerprint_is_the_one_of_ground_truth(tmp_path, project):
    manifest = build(tmp_path, 1)
    labels = {"i0": [Label("cat", bbox=[0.1, 0.1, 0.2, 0.2])]}
    dataset = push.sync_dataset(project, manifest, AnnotationSet(Task.DETECTION, ["cat"], labels, {}))
    sample = _sample(dataset, "i0")
    assert sample[fields.WRITTEN] == fingerprint(sample[fields.GROUND_TRUTH], Task.DETECTION)
    assert sample[fields.PREDICTIONS] is None


def test_pose_pre_annotations_are_written_with_one_confidence_per_point(tmp_path, project):
    """Before #701 a pose with a score could not be written at all (FiftyOne wants a list of confidences)."""
    project.task = Task.KEYPOINTS
    manifest = build(tmp_path, 1)
    pose = Label(
        "cat", bbox=[0.1, 0.1, 0.5, 0.5], keypoints=[[0.2, 0.2, 2.0], [0.4, 0.4, 2.0]], score=0.6, model="m1"
    )
    dataset = push.sync_dataset(project, manifest, AnnotationSet(Task.KEYPOINTS, ["cat"], {"i0": [pose]}, {}))
    (written,) = _sample(dataset, "i0")[fields.PREDICTIONS].keypoints
    assert written.confidence == [0.6, 0.6]
    assert fields.predictions_of(_sample(dataset, "i0"), Task.REGRESSION) is None


def test_the_edit_panel_offers_each_attribute_by_its_type():
    """#702: a checkbox, a dropdown of the options, or a text box (also for a number, as a float)."""
    assert fields.attribute_schema(AttributeSpec("ok", "bool", [], True)) == {
        "name": "ok",
        "type": "bool",
        "component": "checkbox",
        "default": True,
    }
    assert fields.attribute_schema(AttributeSpec("size", "number", [], 2)) == {
        "name": "size",
        "type": "float",
        "component": "text",
        "default": 2.0,
    }
    assert fields.attribute_schema(AttributeSpec("color", "choice", ["red", "blue"], "blue")) == {
        "name": "color",
        "type": "str",
        "component": "dropdown",
        "values": ["red", "blue"],
        "default": "blue",
    }
    assert fields.attribute_schema(AttributeSpec("note", "text", [], "hi")) == {
        "name": "note",
        "type": "str",
        "component": "text",
        "default": "hi",
    }


def test_the_schema_attributes_of_the_project_replace_the_generated_ones():
    specs = [AttributeSpec("color", "text"), AttributeSpec("ok", "bool")]
    others = [{"name": "closed", "type": "bool", "default": True}, {"name": "color", "type": "int"}]
    out = fields.with_attributes(others, specs)
    assert [a["name"] for a in out] == ["closed", "color", "ok"]
    assert out[1]["type"] == "str" and out[0] == others[0]
    assert fields.with_attributes(out, specs) == out  # a second call changes nothing
    assert fields.with_attributes(others, []) == others


def test_the_values_of_a_label_are_a_copy_of_its_attributes():
    label = Label("cat", attributes={"color": "red"})
    values = fields._values(label)
    assert values == {"color": "red"}
    values["x"] = 1
    assert label.attributes == {"color": "red"}
    assert fields._values(Label("cat")) == {}


def test_the_attributes_are_declared_with_their_types_on_both_label_fields(tmp_path, project):
    manifest = build(tmp_path, 1)
    attribute_project(project)
    dataset = push.sync_dataset(project, manifest, None)
    kinds = {"color": fo.StringField, "age": fo.FloatField, "ok": fo.BooleanField, "note": fo.StringField}
    for field_name in fields.LABEL_FIELDS:
        for name, kind in kinds.items():
            assert isinstance(dataset.get_field(f"{field_name}.detections.{name}"), kind)
    assert dataset.info[fields.ATTRIBUTES_INFO] == {
        "color": "choice",
        "age": "number",
        "ok": "bool",
        "note": "text",
    }


@pytest.mark.parametrize(
    ("task", "path", "label"),
    [
        (Task.CLASSIFICATION, "", Label("cat")),
        (Task.SEGMENTATION, ".polylines", Label("cat", polygons=[[[0.1, 0.1], [0.5, 0.1], [0.5, 0.5]]])),
        (Task.KEYPOINTS, ".keypoints", Label("cat", keypoints=[[0.1, 0.2, 2]])),
    ],
)
def test_the_attributes_are_declared_below_the_labels_of_every_task(tmp_path, project, task, path, label):
    manifest = build(tmp_path, 1)
    attribute_project(project, task)
    dataset = push.sync_dataset(project, manifest, None)
    for field_name in fields.LABEL_FIELDS:
        assert isinstance(dataset.get_field(f"{field_name}{path}.age"), fo.FloatField)
    values = {"age": 3.0, "ok": True}
    labelled = Label(**{**label.__dict__, "attributes": values})
    dataset = push.sync_dataset(project, manifest, AnnotationSet(task, ["cat"], {"i0": [labelled]}, {}))
    (read,) = labels_from_fo(dataset.first()[fields.GROUND_TRUTH], task)
    assert read.attributes == values


def test_the_label_schema_offers_the_attributes_in_the_edit_panel(tmp_path, project):
    manifest = build(tmp_path, 1)
    attribute_project(project)
    cat = {"i0": [Label("cat", bbox=[0.1, 0.1, 0.2, 0.2])]}
    dataset = push.sync_dataset(project, manifest, AnnotationSet(Task.DETECTION, ["cat"], cat, {}))
    for field_name in fields.LABEL_FIELDS:
        offered = {a["name"]: a for a in dataset.label_schemas[field_name]["attributes"]}
        assert {"color", "age", "ok", "note"} <= set(offered)
        assert offered["ok"]["component"] == "checkbox" and offered["color"]["values"] == ["red", "blue"]
        assert not set(offered) & fields.HIDDEN_ATTRIBUTES


def test_an_attribute_whose_type_changed_is_declared_again_and_a_removed_one_goes(tmp_path, project):
    manifest = build(tmp_path, 1)
    attribute_project(project)
    labels = {"i0": [Label("cat", bbox=[0.1, 0.1, 0.2, 0.2], attributes={"note": "hello", "age": 2.0})]}
    dataset = push.sync_dataset(project, manifest, AnnotationSet(Task.DETECTION, ["cat"], labels, {}))
    assert dataset.first().ground_truth.detections[0].note == "hello"
    project.attributes = check_attributes(
        [
            {"name": "note", "type": "bool"},
            {"name": "age", "type": "number"},
        ]  # note: text -> bool; color, ok gone
    )
    labels = {"i0": [Label("cat", bbox=[0.1, 0.1, 0.2, 0.2], attributes={"note": "hello", "age": 2.0})]}
    dataset = push.sync_dataset(project, manifest, AnnotationSet(Task.DETECTION, ["cat"], labels, {}))
    for field_name in fields.LABEL_FIELDS:
        assert isinstance(dataset.get_field(f"{field_name}.detections.note"), fo.BooleanField)
        assert not dataset.has_field(f"{field_name}.detections.color")
        assert not dataset.has_field(f"{field_name}.detections.ok")
        assert isinstance(dataset.get_field(f"{field_name}.detections.age"), fo.FloatField)
    det = dataset.first().ground_truth.detections[0]
    assert (
        getattr(det, "note", None) is None and det.age == 2.0
    )  # "hello" does not fit a bool: dropped by the clean-up
    assert dataset.info[fields.ATTRIBUTES_INFO] == {"note": "bool", "age": "number"}
    project.attributes = []
    dataset = push.sync_dataset(project, manifest, None)
    assert dataset.info[fields.ATTRIBUTES_INFO] == {}
    assert not dataset.has_field("ground_truth.detections.note")


def test_a_dense_ring_is_thinned_before_the_app_gets_it(tmp_path, project):
    """#3328: vertices a pixel apart make a click on a vertex add a point instead of moving it."""
    circle = [
        (0.5 + 0.3 * math.cos(2 * math.pi * k / 400), 0.5 + 0.3 * math.sin(2 * math.pi * k / 400))
        for k in range(400)
    ]
    thin = fields.thin_ring(circle)
    assert 3 <= len(thin) < 100
    assert (
        max(min(fields._distance(p, a, b) for a, b in zip(thin, thin[1:], strict=False)) for p in circle)
        <= fields.RING_TOLERANCE * 1.01
    )
    square = [(0.1, 0.1), (0.9, 0.1), (0.9, 0.9), (0.1, 0.9)]
    assert fields.thin_ring(square) == square  # a hand-drawn ring is left as it is
    line = [(k / 100, 0.5) for k in range(100)]
    assert len(fields.thin_ring(line)) >= 3  # never fewer than a polygon needs
