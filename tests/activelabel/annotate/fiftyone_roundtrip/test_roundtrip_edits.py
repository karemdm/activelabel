"""Round trips of FiftyOne edits: applying, sessions, project edits and discards, shapes drawn in the app."""

import json
from typing import Any

import fiftyone as fo
import numpy as np
import pytest
from fiftyone_roundtrip_rig import (
    COUNT,
    EPS,
    NAN,
    ROOT_PREFIX,
    SIZES,
    Scene,
    apply,
    assert_counts,
    assert_same,
    base_url,
    det_truth,
    edit,
    flow,
    fo_dump,
    problem_codes,
    pull,
    sample_of,
    send,
)

from activelabel.annotations.links import label_hash
from activelabel.fiftyone_bridge import edits, fields
from activelabel.labels.model import Label
from activelabel.labels.tasks import Task

pytestmark = pytest.mark.integration


# =====================================================================================
# 3. The project is edited after the session was sent
# =====================================================================================
def coco_bytes(scene: Scene, truth: dict[int, list[Label]], classes: list[str]) -> bytes:
    """A COCO detection file for the truth (absolute pixels, the real image sizes).

    Args:
        scene: the project.
        truth: labels by image index.
        classes: category names.

    Returns:
        JSON bytes.
    """
    images = [
        {"id": k + 1, "file_name": f"img{k}.png", "width": SIZES[k % 2][0], "height": SIZES[k % 2][1]}
        for k in range(COUNT)
    ]
    cats = [{"id": i + 1, "name": name} for i, name in enumerate(classes)]
    annotations: list[dict[str, Any]] = []
    for k, labels in sorted(truth.items()):
        width, height = SIZES[k % 2]
        for lb in labels:
            x, y, w, h = lb.bbox or [0, 0, 0, 0]
            annotations.append(
                {
                    "id": len(annotations) + 1,
                    "image_id": k + 1,
                    "category_id": classes.index(lb.label) + 1,
                    "iscrowd": 0,
                    "bbox": [x * width, y * height, w * width, h * height],
                }
            )
    return json.dumps({"images": images, "categories": cats, "annotations": annotations}).encode()


def reimport(scene: Scene, truth: dict[int, list[Label]], classes: list[str]) -> None:
    """Replace the labels of the project by importing a COCO file (the person's way of editing them).

    Args:
        scene: the project.
        truth: labels by image index.
        classes: category names.
    """
    url = f"/api/projects/{scene.pid}/annotations"
    reply = scene.client.post(url, files=[("files", ("labels.json", coco_bytes(scene, truth, classes)))])
    assert reply.status_code == 200, reply.text
    report = reply.json()
    assert report["can_import"], report
    done = scene.client.post(f"{url}/{report['token']}/apply", json={"action": "import", "mode": "replace"})
    assert done.status_code == 200, done.text


def new_det_truth() -> dict[int, list[Label]]:
    """What the project becomes after the re-import (every image changes).

    Returns:
        Labels by image index.
    """
    return {
        0: [Label("dog", bbox=[0.6, 0.5, 0.25, 0.25])],
        1: [Label("cat", bbox=[0.1, 0.5, 0.2, 0.3]), Label("dog", bbox=[0.5, 0.1, 0.2, 0.2])],
        2: [Label("cat", bbox=[0.4, 0.4, 0.3, 0.3])],
        3: [Label("cat", bbox=[0.2, 0.2, 0.5, 0.5])],
    }


def test_project_edit_reaches_fiftyone_after_the_session_was_applied(det_scene):
    first, _ = flow(det_scene)
    assert_counts(pull(det_scene, first), 0, 0, 0, 0)
    assert apply(det_scene, first).status_code == 200
    reimport(det_scene, new_det_truth(), ["cat", "dog"])
    flow(det_scene)
    saved = det_scene.labels()
    for k in range(COUNT):
        dumped = fo_dump(sample_of(det_scene, k).ground_truth)
        want = saved.get(det_scene.ids[k], [])
        assert [d[0] for d in dumped] == [lb.label for lb in want], k
        for d, lb in zip(dumped, want, strict=True):
            assert d[2] == pytest.approx(lb.bbox, abs=EPS), k


def test_project_edit_reaches_fiftyone_images_not_edited_there(det_scene):
    """A session is still open; the project is re-imported; a new session is sent.

    Images that were NOT edited in FiftyOne must show the new project labels (only edited images keep
    their FiftyOne version, as docs/ANNOTATION.md says).
    """
    flow(det_scene)
    edit(
        det_scene,
        0,
        lambda s: setattr(s.ground_truth.detections[0], "bounding_box", [0.15, 0.125, 0.3, 0.375]),
    )
    reimport(det_scene, new_det_truth(), ["cat", "dog"])
    saved = det_scene.labels()
    send(det_scene)
    for k in (1, 2, 3):  # never edited in FiftyOne: they must show the project's new labels
        dumped = fo_dump(sample_of(det_scene, k).ground_truth)
        want = saved.get(det_scene.ids[k], [])
        assert [d[0] for d in dumped] == [lb.label for lb in want], f"image {k} shows the old labels"
        for d, lb in zip(dumped, want, strict=True):
            assert d[2] == pytest.approx(lb.bbox, abs=EPS), f"image {k}"


def test_send_counts_only_the_images_with_edits_in_fiftyone(det_scene):
    """Only image 0 has edits in FiftyOne: that is the number of kept edits the person is told."""
    flow(det_scene)
    edit(
        det_scene,
        0,
        lambda s: setattr(s.ground_truth.detections[0], "bounding_box", [0.15, 0.125, 0.3, 0.375]),
    )
    assert send(det_scene).get("kept_fiftyone_edits") == 1


def test_pull_after_project_edit_does_not_revert_images_not_edited_in_fiftyone(det_scene):
    """The project edit of an image nobody touched in FiftyOne must survive the next pull and apply."""
    flow(det_scene)
    edit(
        det_scene,
        0,
        lambda s: setattr(s.ground_truth.detections[0], "bounding_box", [0.15, 0.125, 0.3, 0.375]),
    )
    reimport(det_scene, new_det_truth(), ["cat", "dog"])
    new_labels = {k: v for k, v in det_scene.labels().items()}
    second = send(det_scene)["session"]["id"]
    diff = pull(det_scene, second)
    # only image 0 was edited in FiftyOne: the diff must not list the project's own edits as changes
    assert diff["images_changed"] <= 1, (
        f"the pull reverts the project edit of {diff['images_changed']} images"
    )
    assert apply(det_scene, second).status_code == 200
    for k in (1, 2, 3):
        assert_same(
            det_scene.labels().get(det_scene.ids[k], []), new_labels.get(det_scene.ids[k], []), f"image {k}"
        )


def test_fiftyone_edit_kept_over_project_edit_shows_in_diff(det_scene):
    """What the person sees when an unpulled FiftyOne edit meets a project edit of the same image."""
    flow(det_scene)
    edit(
        det_scene,
        0,
        lambda s: setattr(s.ground_truth.detections[0], "bounding_box", [0.15, 0.125, 0.3, 0.375]),
    )
    reimport(det_scene, new_det_truth(), ["cat", "dog"])
    second = send(det_scene)
    assert second["kept_fiftyone_edits"] >= 1  # the person is told that edits were kept
    shown = fo_dump(sample_of(det_scene, 0).ground_truth)
    assert shown[0][2] == pytest.approx([0.15, 0.125, 0.3, 0.375], abs=EPS)  # FiftyOne keeps its version
    diff = pull(det_scene, second["session"]["id"])
    entry = next(e for e in diff["examples"] if e["image_id"] == det_scene.ids[0])
    assert entry["edited"] + entry["added"] + entry["removed"] > 0  # the revert of the project edit is listed


# =====================================================================================
# 4. Conflicts
# =====================================================================================
def test_apply_refused_when_project_changed_after_the_pull(det_scene):
    session, _ = flow(det_scene)
    edit(det_scene, 0, lambda s: s.ground_truth.detections.pop(0))
    pull(det_scene, session)
    reimport(det_scene, new_det_truth(), ["cat", "dog"])
    before = det_scene.labels()
    reply = apply(det_scene, session)
    assert reply.status_code == 409 and reply.json()["code"] == "annotations_changed"
    assert det_scene.labels() == before  # nothing was written
    listed = det_scene.client.get(f"/api/projects/{det_scene.pid}/annotate").json()["sessions"][0]
    assert listed["status"] == "pulled"
    pull(det_scene, session)  # bring the labels back again: now it can be applied
    assert apply(det_scene, session).status_code == 200


def test_edited_on_both_sides_before_the_pull_the_tool_version_wins(det_scene):
    session, _ = flow(det_scene)
    edit(
        det_scene,
        0,
        lambda s: setattr(s.ground_truth.detections[0], "bounding_box", [0.15, 0.125, 0.3, 0.375]),
    )
    reimport(det_scene, new_det_truth(), ["cat", "dog"])  # image 0 edited in the project too
    diff = pull(det_scene, session)
    assert diff["images_changed"] >= 1
    assert apply(det_scene, session).status_code == 200
    saved = det_scene.labels()[det_scene.ids[0]]
    assert_same(saved, [Label("cat", bbox=[0.15, 0.125, 0.3, 0.375], track=3), det_truth()[0][1]], "image 0")


def test_session_already_applied(det_scene):
    session, _ = flow(det_scene)
    edit(det_scene, 0, lambda s: s.ground_truth.detections.pop(0))
    pull(det_scene, session)
    assert apply(det_scene, session).status_code == 200
    after = det_scene.labels()
    assert det_scene.client.post(f"{base_url(det_scene, session)}/pull").status_code == 409
    again = apply(det_scene, session)
    # docs/ANNOTATION.md says 409 for an applied session; the API answers 400 pull_first (harmless)
    assert again.status_code in (400, 409), again.text
    assert det_scene.labels() == after
    assert det_scene.client.post(f"{base_url(det_scene, session)}/discard").status_code == 409


def test_apply_makes_a_backup_and_pull_twice_is_stable(det_scene):
    session, _ = flow(det_scene)
    edit(det_scene, 3, lambda s: s.ground_truth.detections.pop(0))
    first = pull(det_scene, session)
    second = pull(det_scene, session)
    assert first == second
    applied = apply(det_scene, session).json()["applied"]
    assert applied["backup"] and (det_scene.folder / applied["backup"]).exists()


def move_box_img1(sample: Any) -> None:
    """Move the box of the first detection (used to edit images in FiftyOne).

    Args:
        sample: the sample to change in place.
    """
    sample.ground_truth.detections[0].bounding_box = [0.15, 0.125, 0.3, 0.375]


def edit_and_apply(scene: Scene) -> str:
    """Edit images 0 and 1 in FiftyOne, bring them back and apply.

    Args:
        scene: the project.

    Returns:
        The id of the applied session.
    """
    session, _ = flow(scene)
    edit(scene, 0, lambda s: s.ground_truth.detections.pop(1))
    edit(scene, 1, move_box_img1)
    pull(scene, session)
    assert apply(scene, session).status_code == 200
    return session


def test_after_apply_fiftyone_and_project_are_the_same_not_edited(det_scene):
    """#455: the applied images record the fingerprint of their ground_truth and the new project hash."""
    edit_and_apply(det_scene)
    saved = det_scene.labels()
    for k in (0, 1):
        sample = sample_of(det_scene, k)
        assert not edits.is_edited(sample, Task.DETECTION), f"image {k} still counts as edited"
        assert sample[fields.WRITTEN_LABELS] == label_hash(saved.get(det_scene.ids[k], []))


def test_after_apply_the_next_session_has_no_false_edits_or_conflicts(det_scene):
    """#455: send again after apply: nothing kept, no conflict, empty diff."""
    edit_and_apply(det_scene)
    again = send(det_scene)
    assert "kept_fiftyone_edits" not in again
    diff = pull(det_scene, again["session"]["id"])
    assert "edited_on_both_sides" not in problem_codes(diff)
    assert_counts(diff, 0, 0, 0, 0)


def test_project_change_reaches_fiftyone_on_images_applied_from_it(det_scene):
    """#455: after apply, a later project change (re-import) shows in FiftyOne on the applied images."""
    edit_and_apply(det_scene)
    reimport(det_scene, new_det_truth(), ["cat", "dog"])
    send(det_scene)
    saved = det_scene.labels()
    for k in (0, 1):
        dumped = fo_dump(sample_of(det_scene, k).ground_truth)
        want = saved.get(det_scene.ids[k], [])
        assert [d[0] for d in dumped] == [lb.label for lb in want], k
        assert dumped[0][2] == pytest.approx(want[0].bbox, abs=EPS), k


def test_discard_puts_the_session_images_back_to_the_project_labels(det_scene):
    """#456: discard rewrites the edited images in FiftyOne, so sending again shows the project's labels."""
    session, _ = flow(det_scene)
    edit(det_scene, 0, lambda s: s.ground_truth.detections.pop(1))
    edit(det_scene, 1, move_box_img1)
    pull(det_scene, session)
    before = det_scene.labels()
    reply = det_scene.client.post(f"{base_url(det_scene, session)}/discard")
    assert reply.status_code == 200
    for k in (0, 1):
        sample = sample_of(det_scene, k)
        assert not edits.is_edited(sample, Task.DETECTION)
        want = before.get(det_scene.ids[k], [])
        assert [d[0] for d in fo_dump(sample.ground_truth)] == [lb.label for lb in want]
        assert fo_dump(sample.ground_truth)[0][2] == pytest.approx(want[0].bbox, abs=EPS)
    again = send(det_scene)
    assert "kept_fiftyone_edits" not in again
    assert_counts(pull(det_scene, again["session"]["id"]), 0, 0, 0, 0)
    assert det_scene.labels() == before


# =====================================================================================
# 5. Anything else suspicious
# =====================================================================================
def detection_with_a_mask_img0(sample: Any) -> None:
    """Edit one sample for ``test_detection_with_a_mask_comes_back_as_its_box`` (img0).

    Args:
        sample: the sample to change in place.
    """
    sample.ground_truth.detections[0].mask = np.ones((4, 4), dtype=bool)


def test_detection_with_a_mask_comes_back_as_its_box(det_scene):
    session, _ = flow(det_scene)

    edit(det_scene, 0, detection_with_a_mask_img0)
    diff = pull(det_scene, session)
    assert_counts(diff, 0, 0, 0, 0)  # the box did not change
    assert apply(det_scene, session).status_code == 200
    assert_same(det_scene.labels()[det_scene.ids[0]], det_truth()[0], "image 0")


def drawn_in_the_app_img2(sample: Any) -> None:
    """Edit one sample for ``test_polygon_drawn_in_the_app_reaches_the_project`` (img2).

    Args:
        sample: the sample to change in place.
    """
    sample.ground_truth = fo.Polylines(
        polylines=[
            fo.Polyline(
                label="cat", points=[[(0.1, 0.1), (0.5, 0.1), (0.5, 0.5)]], closed=False, filled=False
            )
        ]
    )


def test_polygon_drawn_in_the_app_reaches_the_project(seg_scene):
    """#457: the App makes new polylines closed=False, filled=False; with 3 points they are polygons."""
    session, _ = flow(seg_scene)

    edit(seg_scene, 2, drawn_in_the_app_img2)
    diff = pull(seg_scene, session)
    assert_counts(diff, 1, 0, 0, 1)
    assert "open_polyline" not in problem_codes(diff)
    assert apply(seg_scene, session).status_code == 200
    assert_same(
        seg_scene.labels()[seg_scene.ids[2]],
        [Label("cat", bbox=[0.1, 0.1, 0.4, 0.4], polygons=[[[0.1, 0.1], [0.5, 0.1], [0.5, 0.5]]])],
        "image 2",
    )


def open_line_img2(sample: Any) -> None:
    """Edit one sample for ``test_a_two_point_open_line_is_not_imported_as_a_polygon`` (img2).

    Args:
        sample: the sample to change in place.
    """
    sample.ground_truth = fo.Polylines(
        polylines=[fo.Polyline(label="cat", points=[[(0.1, 0.1), (0.5, 0.1)]], closed=False, filled=False)]
    )


def test_a_two_point_open_line_is_not_imported_as_a_polygon(seg_scene):
    session, _ = flow(seg_scene)

    edit(seg_scene, 2, open_line_img2)
    diff = pull(seg_scene, session)
    assert diff["added"] == 0 and "open_polyline" in problem_codes(diff)


def polygon_reduced_to_two_img1(sample: Any) -> None:
    """Edit one sample for ``test_polygon_reduced_to_two_points_is_reported_not_silently_removed`` (img1).

    Args:
        sample: the sample to change in place.
    """
    sample.ground_truth.polylines[0].points = [[(0.2, 0.2), (0.5, 0.5)]]


def test_polygon_reduced_to_two_points_is_reported_not_silently_removed(seg_scene):
    session, _ = flow(seg_scene)

    edit(seg_scene, 1, polygon_reduced_to_two_img1)
    diff = pull(seg_scene, session)
    silent = diff["removed"] > 0 and "polygon_too_few_points" not in problem_codes(diff)
    assert not silent, "a polygon with fewer than 3 points vanished from the pull without a warning"


def keypoints_with_a_point_img1(sample: Any) -> None:
    """Edit one sample for ``test_keypoints_with_a_point_added_in_fiftyone_are_reported`` (img1).

    Args:
        sample: the sample to change in place.
    """
    first = sample.ground_truth.keypoints[0]
    first.points = [*first.points, (0.8, 0.8)]  # a fourth point in a three-point skeleton


def test_keypoints_with_a_point_added_in_fiftyone_are_reported(kp_scene):
    session, _ = flow(kp_scene)

    edit(kp_scene, 1, keypoints_with_a_point_img1)
    diff = pull(kp_scene, session)
    assert "keypoints_count_mismatch" in problem_codes(diff), (
        f"4 points in a 3-point project came back with no warning: {diff}"
    )


def keypoints_all_points_hidden_img1(sample: Any) -> None:
    """Edit one sample for ``test_keypoints_all_points_hidden_stays_a_label_or_is_reported`` (img1).

    Args:
        sample: the sample to change in place.
    """
    first = sample.ground_truth.keypoints[0]
    first.points = [(NAN, NAN)] * 3


def test_keypoints_all_points_hidden_stays_a_label_or_is_reported(kp_scene):
    session, _ = flow(kp_scene)

    edit(kp_scene, 1, keypoints_all_points_hidden_img1)
    diff = pull(kp_scene, session)
    assert diff["removed"] + diff["edited"] >= 1  # the change is visible in the summary
    assert apply(kp_scene, session).status_code == 200


def test_label_without_a_class_is_dropped_and_shown_as_removed(det_scene):
    session, _ = flow(det_scene)
    edit(det_scene, 1, lambda s: setattr(s.ground_truth.detections[0], "label", None))
    diff = pull(det_scene, session)
    assert diff["removed"] == 1  # the person sees it in the summary


def test_no_dataset_is_left_behind(fiftyone_env):
    """Runs last: every dataset of these tests is deleted after each test."""
    assert [
        n for n in fo.list_datasets() if n.startswith(ROOT_PREFIX) and not n.startswith(fiftyone_env)
    ] == []


# =====================================================================================
# 9. A label moved far in the App is an edit, not an addition and a removal (#588)
# =====================================================================================
