"""Round trips of moved shapes, edit counts, pre-annotations and attributes."""

from dataclasses import replace
from typing import Any

import fiftyone as fo
import pytest
from fiftyone_roundtrip_rig import (
    EPS,
    Scene,
    apply,
    assert_counts,
    assert_project,
    assert_same,
    base_url,
    dataset_of,
    det_truth,
    edit,
    flow,
    fo_dump,
    make_scene,
    per_class,
    pull,
    put_truth,
    sample_of,
    seg_truth,
    send,
    square,
)

from activelabel.fiftyone_bridge import edits, fields, push
from activelabel.fiftyone_bridge.plugin.activelabel_annotate import labels as app_plugin
from activelabel.labels.model import Label, load_annotations
from activelabel.labels.tasks import Task

pytestmark = pytest.mark.integration


def move_cat_far(sample: Any) -> None:
    """Move the first detection of img0 so far that it shares no area with where it was.

    Args:
        sample: the sample to change in place.
    """
    sample.ground_truth.detections[0].bounding_box = [0.1, 0.6, 0.3, 0.375]


def move_cat_far_again(sample: Any) -> None:
    """Move the first detection of img0 far once more, to another empty place.

    Args:
        sample: the sample to change in place.
    """
    sample.ground_truth.detections[0].bounding_box = [0.8, 0.05, 0.15, 0.2]


def move_polygon_far(sample: Any) -> None:
    """Move the first polygon of img0 (and its ring) far from where it was.

    Args:
        sample: the sample to change in place.
    """
    sample.ground_truth.polylines[0].points = [[(0.6, 0.7), (0.9, 0.7), (0.75, 0.95)]]


def test_a_box_moved_far_in_the_app_is_one_edit_and_the_next_round_trip_agrees(det_scene):
    session, _ = flow(det_scene)
    edit(det_scene, 0, move_cat_far)
    diff = pull(det_scene, session)
    assert_counts(diff, added=0, removed=0, edited=1, images=1)
    assert per_class(diff) == {"cat": (0, 0, 1)}
    reply = apply(det_scene, session)
    assert reply.status_code == 200, reply.text
    applied = reply.json()["applied"]
    assert (applied["added"], applied["removed"], applied["edited"]) == (0, 0, 1)
    truth = det_truth()
    moved = Label("cat", bbox=[0.1, 0.6, 0.3, 0.375], track=3)
    assert_project(det_scene, {**truth, 0: [moved, truth[0][1]]})
    # the sample after the apply is the project: nothing is left to bring back, and a second far move
    # of the same label is again one edit
    session2, _ = flow(det_scene)
    assert_counts(pull(det_scene, session2), 0, 0, 0, 0)
    edit(det_scene, 0, move_cat_far_again)
    again = pull(det_scene, session2)
    assert_counts(again, added=0, removed=0, edited=1, images=1)
    assert apply(det_scene, session2).status_code == 200
    assert scene_boxes(det_scene, 0)[0] == pytest.approx([0.8, 0.05, 0.15, 0.2], abs=EPS)


def scene_boxes(scene: Scene, index: int) -> list[list[float]]:
    """The boxes of one image in the project.

    Args:
        scene: the project.
        index: image index.

    Returns:
        The box of each label of the image.
    """
    return [lb.bbox for lb in scene.labels()[scene.ids[index]]]


def test_a_polygon_moved_far_in_the_app_is_one_edit(seg_scene):
    session, _ = flow(seg_scene)
    edit(seg_scene, 0, move_polygon_far)
    diff = pull(seg_scene, session)
    assert_counts(diff, added=0, removed=0, edited=1, images=1)
    assert per_class(diff) == {"cat": (0, 0, 1)}
    assert apply(seg_scene, session).status_code == 200
    saved = seg_scene.labels()[seg_scene.ids[0]]
    assert [lb.label for lb in saved] == ["cat", "dog"]
    assert saved[0].polygons[0] == [[0.6, 0.7], [0.9, 0.7], [0.75, 0.95]]
    assert_same([saved[1]], [seg_truth()[0][1]], "the untouched dog")
    session2, _ = flow(seg_scene)
    assert_counts(pull(seg_scene, session2), 0, 0, 0, 0)


def move_cat_and_draw_one_where_it_was(sample: Any) -> None:
    """Move the first detection of img0 far and draw a new box in the place it left.

    Args:
        sample: the sample to change in place.
    """
    move_cat_far(sample)
    sample.ground_truth.detections.append(fo.Detection(label="cat", bounding_box=[0.1, 0.125, 0.3, 0.375]))


def test_a_box_drawn_in_the_app_next_to_a_moved_one_is_still_an_addition(det_scene):
    session, _ = flow(det_scene)
    edit(det_scene, 0, move_cat_and_draw_one_where_it_was)
    assert_counts(pull(det_scene, session), added=1, removed=0, edited=1, images=1)


def listed(scene: Scene) -> dict[str, Any]:
    """The answer of ``GET /annotate``: the sessions and the count of images edited in the App.

    Args:
        scene: the project.

    Returns:
        The JSON body.
    """
    return scene.client.get(f"/api/projects/{scene.pid}/annotate").json()


def test_edited_count_follows_the_edit_the_pull_and_the_apply(det_scene):
    """#700: 0 after the send, 1 once an image is edited (also once pulled), 0 after the apply."""
    session = send(det_scene)["session"]["id"]
    assert listed(det_scene)["edited_count"] == 0
    edit(det_scene, 1, lambda s: s.ground_truth.detections.pop(0))
    after_edit = listed(det_scene)
    assert (after_edit["edited_count"], after_edit["edited"]) == (1, {session: 1})
    assert pull(det_scene, session)["images_changed"] == 1
    assert listed(det_scene)["edited_count"] == 1  # reviewed, not in the project yet
    assert apply(det_scene, session).status_code == 200
    assert listed(det_scene)["edited_count"] == 0
    edit(det_scene, 0, lambda s: s.ground_truth.detections.pop(0))  # edited again after the apply
    assert listed(det_scene)["edited_count"] == 1


def test_edited_count_is_zero_after_a_discard(det_scene):
    """A discard puts the images back in FiftyOne, so nothing is left to bring."""
    session = send(det_scene)["session"]["id"]
    edit(det_scene, 0, lambda s: s.ground_truth.detections.pop(0))
    assert listed(det_scene)["edited_count"] == 1
    assert pull(det_scene, session)
    assert det_scene.client.post(f"{base_url(det_scene, session)}/discard").status_code == 200
    assert listed(det_scene)["edited_count"] == 0


def test_edited_count_reads_the_samples_only_when_one_was_saved(det_scene, monkeypatch):
    """The cheap path: the same stamp answers from memory, a saved sample makes the samples be read again."""
    send(det_scene)
    reads: list[int] = []
    real = edits.edited_images
    monkeypatch.setattr(edits, "edited_images", lambda *a, **k: reads.append(1) or real(*a, **k))
    listed(det_scene)
    listed(det_scene)
    assert len(reads) == 1
    edit(det_scene, 3, lambda s: s.ground_truth.detections.pop(0))
    assert listed(det_scene)["edited_count"] == 1
    assert len(reads) == 2


# =====================================================================================
# 3. Pre-annotations: seen, edited and accepted in the App (#701)
# =====================================================================================
def pre_truth() -> dict[int, list[Label]]:
    """Image 0 reviewed; images 1 and 3 pre-annotated by model m1; image 2 without labels.

    Returns:
        Labels by image index.
    """
    return {
        0: [Label("cat", bbox=[0.1, 0.125, 0.3, 0.375])],
        1: [
            Label("cat", bbox=[0.2, 0.1, 0.4, 0.5], score=0.9, model="m1"),
            Label("dog", bbox=[0.6, 0.6, 0.2, 0.2], score=0.4, model="m1"),
        ],
        2: [],
        3: [Label("dog", bbox=[0.1, 0.1, 0.2, 0.2], score=0.7, model="m1")],
    }


@pytest.fixture
def pre_scene(tmp_path):
    """A detection project with pre-annotations."""
    return make_scene(tmp_path, Task.DETECTION, ["cat", "dog"], pre_truth())


def scored(labels: list[Label]) -> list[tuple[str, float | None, str | None]]:
    """Class, score and model of each label.

    Args:
        labels: the labels.

    Returns:
        The tuples, in order.
    """
    return [(x.label, x.score, x.model) for x in labels]


def test_pre_annotations_are_sent_to_their_own_field(pre_scene):
    send(pre_scene)
    sample = sample_of(pre_scene, 1)
    assert sample[fields.GROUND_TRUTH] is None
    assert [
        (d.label, d.confidence, d["activelabel_model"]) for d in sample[fields.PREDICTIONS].detections
    ] == [
        ("cat", 0.9, "m1"),
        ("dog", 0.4, "m1"),
    ]
    assert fo_dump(sample_of(pre_scene, 0)[fields.GROUND_TRUTH]) == [("cat", None, [0.1, 0.125, 0.3, 0.375])]
    assert sample_of(pre_scene, 0)[fields.PREDICTIONS] is None


def test_untouched_pre_annotations_come_back_as_pre_annotations(pre_scene):
    session = send(pre_scene)["session"]["id"]
    diff = pull(pre_scene, session)
    assert_counts(diff, 0, 0, 0, 0)
    assert diff["accepted"] == 0


def test_accept_edit_and_delete_in_the_app_then_apply_and_undo(pre_scene):
    """The whole flow: send, fix a box, accept from 0.5, delete one, bring back, review, apply, undo."""
    session = send(pre_scene)["session"]["id"]
    before = pre_scene.labels()
    dataset = dataset_of(pre_scene)
    # image 1: the dog (0.4) is moved but left a pre-annotation; the cat (0.9) is accepted from 0.5
    edit(
        pre_scene,
        1,
        lambda s: setattr(s[fields.PREDICTIONS].detections[1], "bounding_box", [0.5, 0.6, 0.2, 0.2]),
    )
    one = sample_of(pre_scene, 1)
    changes = app_plugin.accept_predictions(dataset, [one.id], min_score=0.5)
    assert [len(c["moved"]) for c in changes] == [1]
    # image 3: its only pre-annotation is deleted (a wrong box)
    edit(pre_scene, 3, lambda s: setattr(s[fields.PREDICTIONS], "detections", []))

    diff = pull(pre_scene, session)
    assert (diff["images_changed"], diff["accepted"], diff["edited"], diff["removed"], diff["added"]) == (
        2,
        1,
        1,
        1,
        0,
    )
    assert diff["per_class"]["cat"]["accepted"] == 1
    reply = apply(pre_scene, session)
    assert reply.status_code == 200, reply.text
    assert reply.json()["applied"]["accepted"] == 1
    after = pre_scene.labels()
    assert scored(after[pre_scene.ids[1]]) == [("cat", None, None), ("dog", 0.4, "m1")]
    assert after[pre_scene.ids[1]][1].bbox == pytest.approx([0.5, 0.6, 0.2, 0.2])
    assert after[pre_scene.ids[3]] == []  # reviewed: nothing to label
    assert scored(after[pre_scene.ids[0]]) == scored(before[pre_scene.ids[0]])
    for k in (1, 3):
        assert not edits.is_edited(sample_of(pre_scene, k), Task.DETECTION)

    undo = pre_scene.client.post(f"{base_url(pre_scene, session)}/undo")
    assert undo.status_code == 200, undo.text
    restored = pre_scene.labels()
    for k in (1, 3):
        assert scored(restored[pre_scene.ids[k]]) == scored(before[pre_scene.ids[k]])
    assert_project(pre_scene, pre_truth())


def test_the_next_session_after_accepting_shows_the_accepted_label_as_ground_truth(pre_scene):
    session = send(pre_scene)["session"]["id"]
    dataset = dataset_of(pre_scene)
    app_plugin.accept_predictions(dataset, [sample_of(pre_scene, 3).id])
    pull(pre_scene, session)
    assert apply(pre_scene, session).status_code == 200
    again = send(pre_scene)
    assert "kept_fiftyone_edits" not in again
    sample = sample_of(pre_scene, 3)
    assert fo_dump(sample[fields.GROUND_TRUTH]) == [("dog", None, [0.1, 0.1, 0.2, 0.2])]
    assert sample[fields.PREDICTIONS] is None
    assert_counts(pull(pre_scene, again["session"]["id"]), 0, 0, 0, 0)


def test_a_classification_pre_annotation_accepted_in_the_app(tmp_path):
    scene = make_scene(
        tmp_path, Task.CLASSIFICATION, ["cat", "dog"], {0: [Label("cat", score=0.8, model="m1")]}
    )
    session = send(scene)["session"]["id"]
    sample = sample_of(scene, 0)
    assert sample[fields.GROUND_TRUTH] is None and sample[fields.PREDICTIONS].label == "cat"
    app_plugin.accept_predictions(dataset_of(scene), [sample.id])
    diff = pull(scene, session)
    assert (diff["images_changed"], diff["accepted"]) == (1, 1)
    assert apply(scene, session).status_code == 200
    assert scored(scene.labels()[scene.ids[0]]) == [("cat", None, None)]


def test_a_polygon_pre_annotation_accepted_keeps_its_shape(tmp_path):
    ring = square(0.2, 0.2, 0.3, 0.4)
    pre = Label("cat", bbox=[0.2, 0.2, 0.3, 0.4], polygons=[ring], score=0.6, model="m2")
    scene = make_scene(tmp_path, Task.SEGMENTATION, ["cat"], {0: [pre]})
    session = send(scene)["session"]["id"]
    app_plugin.accept_predictions(dataset_of(scene), [sample_of(scene, 0).id])
    pull(scene, session)
    assert apply(scene, session).status_code == 200
    (got,) = scene.labels()[scene.ids[0]]
    assert got.score is None and got.polygons == [ring]


# =====================================================================================
# Label attributes (#702)
# =====================================================================================
ATTRIBUTES = [
    {"name": "color", "type": "choice", "options": ["red", "blue"], "default": "red", "classes": ["cat"]},
    {"name": "parked", "type": "bool"},
    {"name": "note", "type": "text"},
    {"name": "weight", "type": "number", "default": 1},
]


@pytest.fixture
def attr_scene(tmp_path):
    """A detection project with attributes: a choice for cats, a bool, a text and a number for every class."""
    truth = {
        0: [
            Label("cat", bbox=[0.1, 0.125, 0.3, 0.375], attributes={"color": "blue", "weight": 2.5}),
            Label("dog", bbox=[0.5, 0.25, 0.25, 0.5]),
        ],
        1: [Label("cat", bbox=[0.2, 0.1, 0.4, 0.5])],
    }
    scene = make_scene(tmp_path, Task.DETECTION, ["cat", "dog"], {})
    reply = scene.client.patch(f"/api/projects/{scene.pid}", json={"attributes": ATTRIBUTES})
    assert reply.status_code == 200, reply.text
    put_truth(scene, truth)
    return scene


def test_attributes_are_sent_declared_and_offered_in_the_app(attr_scene):
    flow(attr_scene)
    dets = sample_of(attr_scene, 0).ground_truth.detections
    assert (dets[0].color, dets[0].weight) == ("blue", 2.5)
    assert getattr(dets[1], "color", None) is None  # a dog has no color
    dataset = dataset_of(attr_scene)
    assert dataset.has_field("ground_truth.detections.parked")
    assert dataset.has_field("predictions.detections.color")
    offered = {a["name"]: a for a in dataset.label_schemas["ground_truth"]["attributes"]}
    assert offered["color"] == {
        "name": "color",
        "type": "str",
        "component": "dropdown",
        "values": ["red", "blue"],
        "default": "red",
    }
    assert offered["parked"]["component"] == "checkbox"
    assert offered["weight"]["type"] == "float"
    assert "activelabel_model" not in offered and "confidence" not in offered


def _change_attributes(sample: Any) -> None:
    """Change the attributes of the two detections of an image the way the App does."""
    cat, dog = sample.ground_truth.detections
    cat.color = "red"  # back to the default: no value is kept
    dog.parked = True
    dog.color = "blue"  # cats only: dropped


def test_an_attribute_edited_in_the_app_comes_back_and_is_applied(attr_scene):
    session, _ = flow(attr_scene)

    edit(attr_scene, 0, _change_attributes)
    edit(attr_scene, 1, lambda s: setattr(s.ground_truth.detections[0], "note", "dented"))
    diff = pull(attr_scene, session)
    assert diff["attributes"] == 3
    assert (diff["added"], diff["removed"], diff["edited"]) == (0, 0, 0)
    assert diff["images_changed"] == 2
    assert {x["name"]: x["attributes"] for x in diff["examples"]} == {"img0.png": 2, "img1.png": 1}
    reply = apply(attr_scene, session)
    assert reply.status_code == 200, reply.text
    labels = attr_scene.labels()
    cat, dog = labels[attr_scene.ids[0]]
    assert cat.attributes == {"weight": 2.5}
    assert dog.attributes == {"parked": True}
    assert labels[attr_scene.ids[1]][0].attributes == {"note": "dented"}


def test_a_new_attribute_type_replaces_the_declared_field(attr_scene):
    flow(attr_scene)
    changed = [*ATTRIBUTES[:3], {"name": "weight", "type": "text"}]
    reply = attr_scene.client.patch(f"/api/projects/{attr_scene.pid}", json={"attributes": changed})
    assert reply.status_code == 200, reply.text
    project = attr_scene.state.project(attr_scene.pid)
    manifest = attr_scene.state.manifest(attr_scene.pid)
    dataset = push.sync_dataset(project, manifest, load_annotations(attr_scene.folder))
    field = dataset.get_field("ground_truth.detections.weight")
    assert type(field).__name__ == "StringField"
    assert (
        getattr(sample_of(attr_scene, 0).ground_truth.detections[0], "weight", None) is None
    )  # 2.5 is no text


def nudge_dog_img0(sample: Any) -> None:
    """Move the dog of img0 a little (it stays the same object).

    Args:
        sample: the sample to change in place.
    """
    sample.ground_truth.detections[1].bounding_box = [0.52, 0.25, 0.25, 0.5]


def test_4174_a_label_accepted_in_a_batch_comes_back_as_it_was_or_corrected_when_edited(tmp_path):
    truth = {k: [replace(lb, source="accepted_batch") for lb in labels] for k, labels in det_truth().items()}
    scene = make_scene(tmp_path, Task.DETECTION, ["cat", "dog"], {})
    put_truth(scene, truth)
    session, _ = flow(scene)
    edit(scene, 0, nudge_dog_img0)
    pull(scene, session)
    assert apply(scene, session).status_code == 200
    back = scene.labels()
    assert [(lb.label, lb.source) for lb in back[scene.ids[0]]] == [
        ("cat", "accepted_batch"),
        ("dog", "corrected"),
    ]
    assert {lb.source for lb in back[scene.ids[3]]} == {"accepted_batch"}  # not edited in FiftyOne
