"""Round trips from ActiveLabel to FiftyOne and back: sending and editing each type of label."""

import json
from typing import Any

import fiftyone as fo
import pytest
from fiftyone_roundtrip_rig import (
    COUNT,
    EPS,
    NAN,
    apply,
    assert_counts,
    assert_project,
    assert_same,
    cls_truth,
    dataset_of,
    det_truth,
    edit,
    flow,
    fo_dump,
    is_nan,
    kp_truth,
    make_scene,
    per_class,
    problem_codes,
    pull,
    sample_of,
    seg_truth,
    send,
    square,
)
from mongoengine.errors import ValidationError

from activelabel.core.constants import EXCLUDED
from activelabel.fiftyone_bridge import edits, push
from activelabel.images.tags import load_tags
from activelabel.labels.model import Label, load_annotations
from activelabel.labels.tasks import Task

pytestmark = pytest.mark.integration


# =====================================================================================
# 1. ActiveLabel -> FiftyOne
# =====================================================================================
def test_send_detection_matches_project(det_scene):
    flow(det_scene)
    truth = det_truth()
    for k in range(COUNT):
        dumped = fo_dump(sample_of(det_scene, k).ground_truth)
        expected = [(lb.label, lb.track, lb.bbox) for lb in truth[k]]
        assert [d[:2] for d in dumped] == [e[:2] for e in expected], k
        for d, e in zip(dumped, expected, strict=True):
            assert d[2] == pytest.approx(e[2], abs=EPS)
    sample = sample_of(det_scene, 2)
    assert sample.ground_truth is None  # an image without labels has no label at all


def test_send_segmentation_matches_project(seg_scene):
    flow(seg_scene)
    truth = seg_truth()
    for k in range(COUNT):
        dumped = fo_dump(sample_of(seg_scene, k).ground_truth)
        assert len(dumped) == len(truth[k]), k
        for (label, track, rings, _closed, filled), lb in zip(dumped, truth[k], strict=True):
            assert (label, track) == (lb.label, lb.track)
            flat = [v for ring in rings for pt in ring for v in pt]
            assert flat == pytest.approx([v for ring in lb.polygons for p in ring for v in p], abs=EPS)
            assert [len(r) for r in rings] == [len(r) for r in lb.polygons]
            assert filled, "a polygon of a segmentation project must be a filled polyline"


def test_send_keypoints_matches_project(kp_scene):
    flow(kp_scene)
    truth = kp_truth()
    for k in range(COUNT):
        dumped = fo_dump(sample_of(kp_scene, k).ground_truth)
        assert len(dumped) == len(truth[k]), k
        for (label, track, points, visibility, box), lb in zip(dumped, truth[k], strict=True):
            assert (label, track) == (lb.label, lb.track)
            assert visibility == [int(p[2]) for p in lb.keypoints]
            assert box == pytest.approx(lb.bbox, abs=EPS)
            for got, want in zip(points, lb.keypoints, strict=True):
                if want[2] == 0:
                    assert is_nan(got[0]) and is_nan(got[1]), "a point that was not labelled must be NaN"
                else:
                    assert list(got) == pytest.approx(want[:2], abs=EPS)


def test_send_segmentation_polylines_are_closed_and_filled(seg_scene):
    """#457: a polygon is sent as a closed and filled polyline (the App draws it as a polygon)."""
    flow(seg_scene)
    for k in (0, 1, 3):
        for *_, closed, filled in fo_dump(sample_of(seg_scene, k).ground_truth):
            assert closed and filled, f"image {k}: closed={closed} filled={filled}"


def test_send_classification_matches_project(cls_scene):
    flow(cls_scene)
    truth = cls_truth()
    for k in range(COUNT):
        got = fo_dump(sample_of(cls_scene, k).ground_truth)
        assert got == (truth[k][0].label if truth[k] else []), k


def test_send_sets_dataset_classes_and_view(det_scene):
    result = send(det_scene)
    dataset = dataset_of(det_scene)
    assert dataset.classes == {"ground_truth": ["cat", "dog"], "predictions": ["cat", "dog"]}
    assert len(dataset) == COUNT
    assert dataset.has_saved_view(f"annotate - session {result['session']['id']}")


# =====================================================================================
# 2. FiftyOne -> ActiveLabel
# =====================================================================================
@pytest.mark.parametrize("name", ["det", "seg", "kp", "cls"])
def test_untouched_round_trip_is_a_no_op(name, request):
    """Send then pull with no edit: the diff is empty and applying changes no label at all."""
    scene = request.getfixturevalue(f"{name}_scene")
    before = {k: [lb.as_dict() for lb in v] for k, v in scene.labels().items()}
    session, _ = flow(scene)
    diff = pull(scene, session)
    assert_counts(diff, 0, 0, 0, 0)
    assert diff["problems"] == [] and diff["unknown_classes"] == []
    assert apply(scene, session).status_code == 200
    after = {k: [lb.as_dict() for lb in v] for k, v in scene.labels().items()}
    assert after == before


def edit_detection_img0(sample: Any) -> None:
    """Edit one sample for ``test_edit_detection`` (img0).

    Args:
        sample: the sample to change in place.
    """
    cat, dog = sample.ground_truth.detections
    cat.bounding_box = [0.15, 0.125, 0.3, 0.375]  # moved right by 0.05 (the track index stays)
    dog.label = "cat"  # class changed


def edit_detection_img1(sample: Any) -> None:
    """Edit one sample for ``test_edit_detection`` (img1).

    Args:
        sample: the sample to change in place.
    """
    sample.ground_truth.detections[0].bounding_box = [0.2, 0.1, 0.3, 0.4]  # resized


def edit_detection_img2(sample: Any) -> None:
    """Edit one sample for ``test_edit_detection`` (img2).

    Args:
        sample: the sample to change in place.
    """
    sample.ground_truth = fo.Detections(
        detections=[fo.Detection(label="dog", bounding_box=[0.3, 0.3, 0.4, 0.4])]
    )


def edit_detection_img3(sample: Any) -> None:
    """Edit one sample for ``test_edit_detection`` (img3).

    Args:
        sample: the sample to change in place.
    """
    sample.ground_truth.detections.pop(0)  # the dog is deleted, the cat is not touched


def test_edit_detection(det_scene):
    session, _ = flow(det_scene)
    truth = det_truth()

    for k, change in enumerate(
        (edit_detection_img0, edit_detection_img1, edit_detection_img2, edit_detection_img3)
    ):
        edit(det_scene, k, change)
    diff = pull(det_scene, session)
    assert_counts(diff, added=1, removed=1, edited=3, images=4)
    assert per_class(diff) == {"cat": (0, 0, 3), "dog": (1, 1, 0)}
    assert diff["unknown_classes"] == [] and diff["problems"] == []
    assert load_annotations(det_scene.folder).images.get(det_scene.ids[2]) is None  # not applied yet
    reply = apply(det_scene, session)
    assert reply.status_code == 200, reply.text
    applied = reply.json()["applied"]
    assert (applied["added"], applied["removed"], applied["edited"]) == (1, 1, 3)
    expected = {
        0: [
            Label("cat", bbox=[0.15, 0.125, 0.3, 0.375], track=3),
            Label("cat", bbox=[0.5, 0.25, 0.25, 0.5]),
        ],
        1: [Label("cat", bbox=[0.2, 0.1, 0.3, 0.4])],
        2: [Label("dog", bbox=[0.3, 0.3, 0.4, 0.4])],
        3: [truth[3][1]],
    }
    assert_project(det_scene, expected)


def edit_detection_new_class_img1(sample: Any) -> None:
    """Edit one sample for ``test_edit_detection_new_class_and_case`` (img1).

    Args:
        sample: the sample to change in place.
    """
    sample.ground_truth.detections.append(fo.Detection(label="bird", bounding_box=[0.6, 0.6, 0.2, 0.2]))
    sample.ground_truth.detections[0].label = "Cat"  # same class, another case


def test_edit_detection_new_class_and_case(det_scene):
    session, _ = flow(det_scene)

    edit(det_scene, 1, edit_detection_new_class_img1)
    diff = pull(det_scene, session)
    assert diff["unknown_classes"] == ["bird"]
    assert_counts(diff, added=1, removed=0, edited=0, images=1)
    assert "unknown_class" in problem_codes(diff)
    assert apply(det_scene, session).status_code == 200
    assert det_scene.state.store.get(det_scene.pid).classes == ["cat", "dog", "bird"]
    saved = load_annotations(det_scene.folder)
    assert saved.classes == ["cat", "dog", "bird"]
    assert [lb.label for lb in saved.images[det_scene.ids[1]]] == ["cat", "bird"]  # "Cat" -> "cat"


def edit_segmentation_img0(sample: Any) -> None:
    """Edit one sample for ``test_edit_segmentation`` (img0).

    Args:
        sample: the sample to change in place.
    """
    sample.ground_truth.polylines[0].points = [[(0.1, 0.1), (0.4, 0.1), (0.25, 0.6)]]  # one vertex moved


def edit_segmentation_img2(sample: Any) -> None:
    """Edit one sample for ``test_edit_segmentation`` (img2).

    Args:
        sample: the sample to change in place.
    """
    sample.ground_truth = fo.Polylines(
        polylines=[fo.Polyline(label="dog", points=[square(0.2, 0.2, 0.3, 0.3)], closed=True, filled=True)]
    )


def edit_segmentation_img3(sample: Any) -> None:
    """Edit one sample for ``test_edit_segmentation`` (img3).

    Args:
        sample: the sample to change in place.
    """
    sample.ground_truth.polylines[0].label = "cat"
    sample.ground_truth.polylines.pop(1)


def test_edit_segmentation(seg_scene):
    session, _ = flow(seg_scene)
    truth = seg_truth()

    for k, change in ((0, edit_segmentation_img0), (2, edit_segmentation_img2), (3, edit_segmentation_img3)):
        edit(seg_scene, k, change)
    diff = pull(seg_scene, session)
    assert_counts(diff, added=1, removed=1, edited=2, images=3)
    assert per_class(diff) == {"cat": (0, 0, 2), "dog": (1, 1, 0)}
    assert apply(seg_scene, session).status_code == 200
    expected = {
        0: [
            Label("cat", bbox=[0.1, 0.1, 0.3, 0.5], polygons=[[[0.1, 0.1], [0.4, 0.1], [0.25, 0.6]]]),
            truth[0][1],  # the dog with two rings: untouched, the box and every ring as they were
        ],
        1: truth[1],
        2: [Label("dog", bbox=[0.2, 0.2, 0.3, 0.3], polygons=[square(0.2, 0.2, 0.3, 0.3)])],
        3: [Label("cat", bbox=truth[3][0].bbox, polygons=truth[3][0].polygons, track=4)],
    }
    assert_project(seg_scene, expected)


def test_segmentation_untouched_label_is_not_rewritten(tmp_path):
    original = Label("cat", bbox=[0.15, 0.15, 0.4, 0.5], polygons=[square(0.2, 0.2, 0.3, 0.4)])
    other = Label("dog", bbox=[0.2, 0.2, 0.3, 0.3], polygons=[square(0.2, 0.2, 0.3, 0.3)])
    scene = make_scene(tmp_path, Task.SEGMENTATION, ["cat", "dog"], {0: [original], 1: [other]})
    session, _ = flow(scene)
    edit(scene, 1, lambda s: setattr(s.ground_truth.polylines[0], "label", "cat"))
    diff = pull(scene, session)
    assert_counts(diff, 0, 0, 1, 1)
    assert apply(scene, session).status_code == 200
    assert_same(scene.labels()[scene.ids[0]], [original], "the untouched image 0")


def edit_keypoints_img0(sample: Any) -> None:
    """Edit one sample for ``test_edit_keypoints`` (img0).

    Args:
        sample: the sample to change in place.
    """
    first = sample.ground_truth.keypoints[0]
    points = list(first.points)
    points[0] = (0.25, 0.3)  # a point moved
    points[1] = (NAN, NAN)  # a point (occluded before) hidden
    first.points = points


def edit_keypoints_img1(sample: Any) -> None:
    """Edit one sample for ``test_edit_keypoints`` (img1).

    Args:
        sample: the sample to change in place.
    """
    sample.ground_truth.keypoints.pop(0)  # deleted


def edit_keypoints_img2(sample: Any) -> None:
    """Edit one sample for ``test_edit_keypoints`` (img2).

    Args:
        sample: the sample to change in place.
    """
    sample.ground_truth = fo.Keypoints(
        keypoints=[fo.Keypoint(label="person", points=[(0.2, 0.2), (0.4, 0.4), (0.3, 0.6)])]
    )


def edit_keypoints_img3(sample: Any) -> None:
    """Edit one sample for ``test_edit_keypoints`` (img3).

    Args:
        sample: the sample to change in place.
    """
    sample.ground_truth.keypoints[0].label = "dog"  # class changed, points not moved


def test_edit_keypoints(kp_scene):
    session, _ = flow(kp_scene)
    truth = kp_truth()

    # the second person is not touched: visibility 1, a larger box and a track id must survive

    for k, change in enumerate(
        (edit_keypoints_img0, edit_keypoints_img1, edit_keypoints_img2, edit_keypoints_img3)
    ):
        edit(kp_scene, k, change)
    diff = pull(kp_scene, session)
    assert_counts(diff, added=1, removed=1, edited=2, images=4)
    assert per_class(diff) == {"person": (1, 1, 1), "dog": (0, 0, 1)}
    assert apply(kp_scene, session).status_code == 200
    expected = {
        0: [
            Label(
                "person",
                bbox=[0.1, 0.2, 0.6, 0.7],  # the box it had: no point left it
                keypoints=[[0.25, 0.3, 2.0], [0.0, 0.0, 0.0], [0.0, 0.0, 0.0]],
            ),
            truth[0][1],
        ],
        2: [
            Label(
                "person",
                bbox=[0.18, 0.16, 0.24, 0.48],  # a new pose: its points' box with 10% on each side (#3444)
                keypoints=[[0.2, 0.2, 2.0], [0.4, 0.4, 2.0], [0.3, 0.6, 2.0]],
            )
        ],
        3: [Label("dog", bbox=truth[3][0].bbox, keypoints=truth[3][0].keypoints)],
    }
    assert_project(kp_scene, expected)


def test_keypoints_untouched_round_trip_keeps_visibility_box_and_track(kp_scene):
    """Edit only one image: the other labels keep visibility 1, the larger box and the track id."""
    session, _ = flow(kp_scene)
    edit(kp_scene, 1, lambda s: s.ground_truth.keypoints.pop(0))
    diff = pull(kp_scene, session)
    assert_counts(diff, 0, 1, 0, 1)
    assert apply(kp_scene, session).status_code == 200
    truth = kp_truth()
    assert_project(kp_scene, {0: truth[0], 3: truth[3]})


def edit_classification_img0(sample: Any) -> None:
    """Edit one sample for ``test_edit_classification`` (img0).

    Args:
        sample: the sample to change in place.
    """
    sample.ground_truth.label = "dog"


def edit_classification_img1(sample: Any) -> None:
    """Edit one sample for ``test_edit_classification`` (img1).

    Args:
        sample: the sample to change in place.
    """
    sample.ground_truth = None  # the class removed


def edit_classification_img2(sample: Any) -> None:
    """Edit one sample for ``test_edit_classification`` (img2).

    Args:
        sample: the sample to change in place.
    """
    sample.ground_truth = fo.Classification(label="bird")


def test_edit_classification(cls_scene):
    session, _ = flow(cls_scene)

    edit(cls_scene, 0, edit_classification_img0)
    edit(cls_scene, 1, edit_classification_img1)
    edit(cls_scene, 2, edit_classification_img2)
    diff = pull(cls_scene, session)
    assert_counts(diff, added=1, removed=1, edited=1, images=3)
    assert per_class(diff) == {"dog": (0, 1, 1), "bird": (1, 0, 0)}  # removed: old class, edited: new
    assert apply(cls_scene, session).status_code == 200
    assert_project(cls_scene, {0: [Label("dog")], 2: [Label("bird")], 3: [Label("bird")]})


def test_classification_field_cannot_hold_several_classes(cls_scene):
    """The field is a ``Classification``: the App cannot give an image two classes."""
    flow(cls_scene)
    sample = sample_of(cls_scene, 0)
    with pytest.raises(ValidationError):
        sample.ground_truth = fo.Classifications(classifications=[fo.Classification(label="dog")])


def test_exclude_tag_is_pulled_and_kept(det_scene):
    flow(det_scene)
    dataset = dataset_of(det_scene)
    dataset.select([sample_of(det_scene, 1).id]).tag_samples("exclude")
    reply = det_scene.client.post(f"/api/projects/{det_scene.pid}/fiftyone/pull-exclusions")
    assert reply.status_code == 200 and reply.json() == {"excluded": 1}
    record = next(r for r in det_scene.state.manifest(det_scene.pid).all() if r.id == det_scene.ids[1])
    assert record.status == EXCLUDED
    tags = sample_of(det_scene, 1).tags
    assert "exclude" not in tags and edits.EXCLUDED_TAG in tags
    again = det_scene.client.post(f"/api/projects/{det_scene.pid}/fiftyone/pull-exclusions")
    assert again.json() == {"excluded": 0}
    # a later send keeps the tag, and the excluded image is not part of the new session
    result = send(det_scene)
    assert result["session"]["images"] == COUNT - 1
    assert edits.EXCLUDED_TAG in sample_of(det_scene, 1).tags


def tag_img0(sample: Any) -> None:
    """Tag the sample and its first detection, as the App does, for ``test_tags_made_in_fiftyone_come_back``.

    Args:
        sample: the sample to change in place.
    """
    sample.tags.append("check")
    sample.ground_truth.detections[0].tags = ["hard"]


def test_tags_made_in_fiftyone_come_back(det_scene):
    session, _ = flow(det_scene)
    edit(det_scene, 0, tag_img0)
    diff = pull(det_scene, session)
    assert diff["tags"] == {"added": 2, "removed": 0}
    assert (diff["added"], diff["removed"], diff["edited"], diff["images_changed"]) == (0, 0, 0, 1)
    (example,) = diff["examples"]
    assert example["image_id"] == det_scene.ids[0] and example["tags_added"] == 2
    assert load_tags(det_scene.folder) == {}  # nothing is stored before the apply
    reply = apply(det_scene, session)
    assert reply.status_code == 200, reply.text
    assert reply.json()["applied"]["tags"] == {"added": 2, "removed": 0}
    assert load_tags(det_scene.folder) == {det_scene.ids[0]: ["check"]}
    assert [lb.tags for lb in det_scene.labels()[det_scene.ids[0]]] == [["hard"], None]
    saved = json.loads((det_scene.folder / "annotations.json").read_text(encoding="utf-8"))
    assert saved["images"][det_scene.ids[0]][0]["tags"] == ["hard"]
    project = det_scene.state.project(det_scene.pid)
    push.sync_dataset(project, det_scene.state.manifest(det_scene.pid), load_annotations(det_scene.folder))
    kept = sample_of(det_scene, 0)
    assert kept.ground_truth.detections[0].tags == ["hard"] and "check" in kept.tags


def test_two_sessions_back_to_back_after_apply(det_scene):
    """Apply, send again: FiftyOne shows what was applied and a no-op pull is empty."""
    first, _ = flow(det_scene)
    edit(det_scene, 0, lambda s: s.ground_truth.detections.pop(1))
    pull(det_scene, first)
    assert apply(det_scene, first).status_code == 200
    second, _ = flow(det_scene)
    assert [d[0] for d in fo_dump(sample_of(det_scene, 0).ground_truth)] == ["cat"]
    assert_counts(pull(det_scene, second), 0, 0, 0, 0)
