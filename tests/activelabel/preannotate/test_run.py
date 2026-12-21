import numpy as np
import pytest
from sample_images import make_image

from activelabel.core.errors import CodedError
from activelabel.images.manifest import EXCLUDED, ImageRecord, Manifest
from activelabel.labels.model import AnnotationSet, Label, load_annotations, save_annotations
from activelabel.labels.tasks import Task
from activelabel.preannotate import run as preannotate
from activelabel.workspace.projects import Project
from activelabel.workspace.tasks_store import TaskStore


def encode(mask):
    """Run-length encoding the way the predict worker writes it (alternating runs, zeros first)."""
    flat = np.asarray(mask, dtype=bool).reshape(-1)
    counts, current, run = [], False, 0
    for value in flat:
        if bool(value) == current:
            run += 1
        else:
            counts.append(run)
            current, run = bool(value), 1
    counts.append(run)
    return {"size": list(mask.shape), "counts": counts}


@pytest.fixture
def project_dir(tmp_path):
    """A project of 4 images in one task: p1 pre-annotated, p2 reviewed, p3 and p4 unlabeled."""
    manifest = Manifest(tmp_path)
    ids = ["p1", "p2", "p3", "p4"]
    for image_id in ids:
        make_image(tmp_path / "images" / f"{image_id}.png", seed=1)
    manifest.add([ImageRecord(i, f"{i}.png", f"images/{i}.png", 64, 48, 1, "2026-01-01") for i in ids])
    TaskStore(tmp_path).create("T", images=ids)
    images = {
        "p1": [Label("a", score=0.9, model="m1")],
        "p2": [Label("b")],
    }
    save_annotations(tmp_path, AnnotationSet(Task.CLASSIFICATION, ["a", "b"], images, {}))
    return tmp_path


def project(task=Task.CLASSIFICATION):
    return Project(1, "P", "", task, ["a", "b"])


def test_image_state():
    images = {"pre": [Label("a", score=0.5)], "mixed": [Label("a", score=0.5), Label("b")], "empty": []}
    assert preannotate.image_state(images, "absent") == "none"
    assert preannotate.image_state(images, "pre") == "pre"
    assert preannotate.image_state(images, "mixed") == "pre"  # partly reviewed: still to review (#1806)
    assert preannotate.image_state(images, "empty") == "human"  # reviewed as empty: never redone
    assert preannotate.is_preannotation(Label("a", score=0.1)) and not preannotate.is_preannotation(
        Label("a")
    )


def test_decode_mask_round_trip_and_size_check():
    mask = np.zeros((4, 5), dtype=bool)
    mask[1:3, 1:4] = True
    assert (preannotate.decode_mask(encode(mask)) == mask).all()
    with pytest.raises(ValueError, match="does not fit"):
        preannotate.decode_mask({"size": [2, 2], "counts": [3, 3]})


def test_mask_polygons_drop_specks():
    mask = np.zeros((40, 80), dtype=bool)
    mask[10:30, 10:30] = True
    mask[0, 79] = True
    rings = preannotate.mask_polygons(mask)
    assert len(rings) == 1 and len(rings[0]) >= 4
    assert all(0 <= x <= 1 and 0 <= y <= 1 for x, y in rings[0])


@pytest.mark.parametrize("side", [5, 10, 32])
def test_mask_polygons_follow_the_pixel_edges(side):
    """#879: the ring of a square of pixels runs on its edges (CVAT/COCO), not through the border centres."""
    mask = np.zeros((50, 60), dtype=bool)
    mask[7 : 7 + side, 9 : 9 + side] = True
    (ring,) = preannotate.mask_polygons(mask, min_region=0)
    xs, ys = sorted({x * 60 for x, _ in ring}), sorted({y * 50 for _, y in ring})
    assert xs == pytest.approx([9, 9 + side], abs=1e-4) and ys == pytest.approx([7, 7 + side], abs=1e-4)


def test_mask_polygons_keep_the_inner_corner_of_an_l():
    mask = np.zeros((40, 40), dtype=bool)
    mask[8:24, 8:16] = True  # a 16 x 8 column
    mask[16:24, 16:24] = True  # and an 8 x 8 foot on its right
    (ring,) = preannotate.mask_polygons(mask, min_region=0)
    corners = {(round(x * 40), round(y * 40)) for x, y in ring}
    assert corners == {(8, 8), (16, 8), (16, 16), (24, 16), (24, 24), (8, 24)}  # (16, 16): the inner corner


def test_mask_labels_instance_and_semantic():
    mask = np.zeros((40, 80), dtype=bool)
    mask[10:30, 10:30] = True
    mask[5:35, 50:75] = True
    encoded = encode(mask)
    instance = {"label": "a", "score": 0.8, "model": "m1", "bbox": [0, 0, 1, 1], "mask": encoded}
    semantic = {"label": "b", "score": 0.7, "model": "m1", "mask": encoded}
    plain = {"label": "a", "score": 0.6, "model": "m1"}
    blank = {"label": "a", "score": 0.6, "model": "m1", "mask": encode(np.zeros((40, 80), dtype=bool))}
    out = preannotate.mask_labels([instance, semantic, plain, blank])
    assert [(lb.label, len(lb.polygons or [])) for lb in out] == [("a", 2), ("b", 1), ("b", 1), ("a", 0)]
    assert out[3].bbox is None  # the item without a mask is kept as it is
    assert out[0].bbox[0] < 0.2 and out[0].bbox[2] > 0.6  # the box covers both regions


def test_fits():
    assert preannotate.fits("classification", Task.CLASSIFICATION)
    assert preannotate.fits("semantic", Task.SEGMENTATION) and preannotate.fits("instance", Task.SEGMENTATION)
    assert not preannotate.fits("detection", Task.SEGMENTATION)
    assert preannotate.fits("obb", Task.SEGMENTATION) and not preannotate.fits("obb", Task.DETECTION)
    assert not preannotate.fits("unknown", Task.DETECTION)


def test_targets_by_scope(project_dir):
    assert preannotate.targets(project_dir, 1, "unlabeled") == ["p3", "p4"]
    assert preannotate.targets(project_dir, 1, "unreviewed") == ["p1"]
    Manifest(project_dir).set_status(["p3"], EXCLUDED, "x")
    assert preannotate.targets(project_dir, 1, "unlabeled") == ["p4"]


def test_targets_errors(project_dir):
    with pytest.raises(CodedError) as bad_scope:
        preannotate.targets(project_dir, 1, "everything")
    assert bad_scope.value.code == "scope_invalid"
    with pytest.raises(CodedError) as no_task:
        preannotate.targets(project_dir, 99, "unlabeled")
    assert no_task.value.code == "task_not_found"


def test_task_counts_and_unreviewed(project_dir):
    counts = next(c for c in preannotate.task_counts(project_dir) if c["id"] == 1)
    assert counts["images"] == 4 and counts["unlabeled"] == 2 and counts["unreviewed"] == 1
    assert counts["models"] == ["m1"]
    assert preannotate.unreviewed_images(project_dir) == ["p1"]
    assert preannotate.unreviewed_images(project_dir, 1) == ["p1"]


def test_project_keypoints_counts_the_people_labels(tmp_path):
    assert preannotate.project_keypoints(tmp_path) is None
    points = [[0.1, 0.1, 2], [0.2, 0.2, 2], [0.3, 0.3, 2]]
    images = {
        "a": [Label("x", bbox=[0, 0, 1, 1], keypoints=points)],
        "b": [Label("x", bbox=[0, 0, 1, 1], keypoints=points[:2], score=0.9)],  # a model's: ignored
    }
    save_annotations(tmp_path, AnnotationSet(Task.KEYPOINTS, ["x"], images, {}))
    assert preannotate.project_keypoints(tmp_path) == 3


def test_apply_predictions_unlabeled_never_touches_people_work(project_dir):
    predictions = {
        "p2": [Label("a", score=0.9, model="m2")],  # a person's label: skipped
        "p3": [Label("a", score=0.9, model="m2"), Label("zzz", score=0.9, model="m2")],
        "p4": [],
        "gone": [Label("a", score=0.9, model="m2")],
    }
    counts = preannotate.apply_predictions(project_dir, project(), predictions, "unlabeled")
    assert counts == {
        "images": 1,
        "objects": 1,
        "skipped": 2,
        "empty": 1,
        "dropped_class": 1,
        "dropped_unchosen": 0,
        "dropped_geometry": 0,
        "kept_reviewed": 0,
        "replaced": 0,
    }
    images = load_annotations(project_dir).images
    assert [lb.label for lb in images["p3"]] == ["a"] and "p4" not in images
    assert [lb.label for lb in images["p2"]] == ["b"]


def test_apply_predictions_drops_labels_without_the_shape_of_the_task(project_dir):
    boxless = Label("a", score=0.9, model="m2")
    counts = preannotate.apply_predictions(
        project_dir, project(Task.DETECTION), {"p3": [boxless]}, "unlabeled"
    )
    assert counts["dropped_geometry"] == 1 and counts["images"] == 0 and counts["empty"] == 1


def test_apply_predictions_unreviewed_replaces_old_pre_annotations(project_dir):
    counts = preannotate.apply_predictions(
        project_dir, project(), {"p1": [Label("b", score=0.6, model="m2")]}, "unreviewed"
    )
    assert counts["images"] == 1
    (label,) = load_annotations(project_dir).images["p1"]
    assert label.label == "b" and label.model == "m2"


def test_apply_predictions_counts_the_suggestions_it_replaces(project_dir):
    """#1808: the run says how many earlier suggestions it took away."""
    counts = preannotate.apply_predictions(
        project_dir, project(), {"p1": [Label("b", score=0.6, model="m2")]}, "unreviewed"
    )
    assert counts["replaced"] == 1


def test_pending_by_model_counts_the_images_waiting_for_review():
    images = {
        "a": [Label("x", score=0.9, model="m1"), Label("y", score=0.8, model="m1")],
        "b": [Label("x", score=0.9, model="m2"), Label("x")],
        "c": [Label("x")],
    }
    assert preannotate.pending_by_model(images, ["a", "b", "c"]) == {"m1": 1, "m2": 1}
    assert preannotate.pending_by_model(images, ["a"]) == {"m1": 1}


def test_accept_marks_reviewed(project_dir):
    assert preannotate.accept(project_dir, ["p1", "p2", "p3"]) == 1  # p2 is a person's, p3 has nothing
    (label,) = load_annotations(project_dir).images["p1"]
    assert label.score is None and label.model is None
    assert preannotate.accept(project_dir, ["p1"]) == 0


def test_accept_without_annotations(tmp_path):
    assert preannotate.accept(tmp_path, ["x"]) == 0


def test_store_numbers_lists_and_updates(tmp_path):
    store = preannotate.PreannotationStore(tmp_path)
    assert store.list() == []
    first = store.create(task=1, scope="unlabeled")
    second = store.create(task=2, scope="unreviewed")
    assert (first["number"], second["number"]) == (1, 2) and first["status"] == "queued"
    assert [r["number"] for r in store.list()] == [2, 1]  # newest first
    updated = store.update(1, status="running", created="x")
    assert updated["status"] == "running" and updated["number"] == 1 and updated["created"] != "x"
    assert store.get(1)["status"] == "running"
    with pytest.raises(preannotate.RunNotFound):
        store.get(7)
    with pytest.raises(preannotate.RunNotFound):
        store.update(7, status="done")


IMAGES = {
    "a": [Label("cat", bbox=[0, 0, 1, 1])],
    "b": [Label("cat", bbox=[0, 0, 1, 1], score=0.8)],  # only a pre-annotation
    "c": [],
    "d": [Label("cat", bbox=[0, 0, 1, 1], score=0.8), Label("dog", bbox=[0, 0, 1, 1])],  # partly reviewed
}


def test_annotated_ids_needs_a_reviewed_label():
    assert preannotate.annotated_ids(IMAGES, ["a", "b", "c", "d", "e"]) == {"a"}  # "d" waits (#1806)


def test_annotated_ids_only_looks_at_the_given_ids():
    assert preannotate.annotated_ids(IMAGES, ["a"]) == {"a"}
    assert preannotate.annotated_ids({}, ["a"]) == set()


def test_empty_ids_are_images_listed_without_objects():
    assert preannotate.empty_ids(IMAGES, ["a", "b", "c", "d", "e"]) == {"c"}


def test_apply_predictions_writes_only_the_chosen_classes(project_dir):
    predictions = {
        "p3": [Label("a", score=0.9, model="m2"), Label("b", score=0.8, model="m2")],
        "p4": [Label("a", score=0.9, model="m2")],
    }
    counts = preannotate.apply_predictions(project_dir, project(), predictions, "unlabeled", keep=["b"])
    assert (counts["images"], counts["objects"], counts["dropped_unchosen"], counts["empty"]) == (1, 1, 2, 1)
    images = load_annotations(project_dir).images
    assert [lb.label for lb in images["p3"]] == ["b"] and "p4" not in images
    assert [lb.label for lb in images["p2"]] == ["b"] and images["p1"][0].model == "m1"  # untouched


def test_mask_polygons_follow_the_region_and_simplify_settings():
    mask = np.zeros((100, 100), dtype=bool)
    mask[10:50, 10:50] = True  # 16% of the image
    mask[70:73, 70:73] = True  # 0.09%
    assert len(preannotate.mask_polygons(mask)) == 2
    assert len(preannotate.mask_polygons(mask, min_region=0.01)) == 1
    yy, xx = np.mgrid[:100, :100]
    disc = (xx - 50) ** 2 + (yy - 50) ** 2 < 30**2
    fine = preannotate.mask_polygons(disc, simplify=0.0)[0]
    coarse = preannotate.mask_polygons(disc, simplify=0.02)[0]
    assert len(fine) > len(coarse) >= 3
    labels = preannotate.mask_labels([{"label": "a", "score": 0.9, "mask": encode(mask)}], min_region=0.01)
    assert len(labels) == 1


# --- regression: predicted values (#712) ---


@pytest.fixture
def values_dir(tmp_path):
    """A regression project (targets age, h) of 4 images in one task.

    v1 has a person's age and a predicted h, v2 only predicted values, v3 only a person's values, v4 nothing.
    """
    manifest = Manifest(tmp_path)
    ids = ["v1", "v2", "v3", "v4"]
    for image_id in ids:
        make_image(tmp_path / "images" / f"{image_id}.png", seed=1)
    manifest.add([ImageRecord(i, f"{i}.png", f"images/{i}.png", 64, 48, 1, "2026-01-01") for i in ids])
    TaskStore(tmp_path).create("T", images=ids)
    images = {
        "v1": [Label("age", value=30.0), Label("h", value=1.7, model="m1")],
        "v2": [Label("age", value=41.0, model="m1"), Label("h", value=1.8, model="m1")],
        "v3": [Label("age", value=25.0), Label("h", value=1.6)],
    }
    save_annotations(tmp_path, AnnotationSet(Task.REGRESSION, ["age", "h"], images, {}))
    return tmp_path


def values_project():
    return Project(1, "R", "", Task.REGRESSION, ["age", "h"])


def predicted(age, h, model="m2"):
    return [Label("age", value=age, model=model), Label("h", value=h, model=model)]


def test_a_predicted_value_is_a_pre_annotation_without_a_score():
    assert preannotate.fits("regression", Task.REGRESSION) and not preannotate.fits(
        "regression", Task.DETECTION
    )
    assert preannotate.is_preannotation(Label("age", value=3.0, model="m1"))
    assert not preannotate.is_preannotation(Label("age", value=3.0))


def test_a_regression_image_waits_for_review_while_any_value_is_predicted(values_dir):
    images = load_annotations(values_dir).images
    states = {i: preannotate.image_state(images, i) for i in ("v1", "v2", "v3", "v4")}
    assert states == {"v1": "pre", "v2": "pre", "v3": "human", "v4": "none"}
    assert preannotate.targets(values_dir, 1, "unlabeled") == ["v4"]
    assert preannotate.targets(values_dir, 1, "unreviewed") == ["v1", "v2"]
    counts = next(c for c in preannotate.task_counts(values_dir) if c["id"] == 1)
    assert (counts["unlabeled"], counts["unreviewed"], counts["models"]) == (1, 2, ["m1"])
    assert preannotate.annotated_ids(images, images) == {"v3"}


def test_values_fill_images_without_values(values_dir):
    counts = preannotate.apply_predictions(
        values_dir, values_project(), {"v4": predicted(50.0, 1.9), "v3": predicted(1.0, 1.0)}, "unlabeled"
    )
    assert (counts["images"], counts["objects"], counts["skipped"]) == (1, 2, 1)
    images = load_annotations(values_dir).images
    assert [lb.as_dict() for lb in images["v4"]] == [
        {"label": "age", "model": "m2", "value": 50.0},
        {"label": "h", "model": "m2", "value": 1.9},
    ]
    assert [lb.as_dict() for lb in images["v3"]] == [
        {"label": "age", "value": 25.0},
        {"label": "h", "value": 1.6},
    ]


def test_redoing_values_never_replaces_a_persons_value(values_dir):
    counts = preannotate.apply_predictions(
        values_dir, values_project(), {"v1": predicted(99.0, 2.0), "v2": predicted(42.0, 1.75)}, "unreviewed"
    )
    assert (counts["images"], counts["objects"], counts["kept_reviewed"]) == (2, 3, 1)
    images = load_annotations(values_dir).images
    assert [lb.as_dict() for lb in images["v1"]] == [
        {"label": "age", "value": 30.0},  # the person's value stays
        {"label": "h", "model": "m2", "value": 2.0},  # the old prediction is replaced
    ]
    assert [lb.value for lb in images["v2"]] == [42.0, 1.75]


def test_a_redo_that_predicts_nothing_keeps_the_persons_values(values_dir):
    counts = preannotate.apply_predictions(values_dir, values_project(), {"v1": [], "v2": []}, "unreviewed")
    assert counts["empty"] == 2
    images = load_annotations(values_dir).images
    assert [lb.as_dict() for lb in images["v1"]] == [{"label": "age", "value": 30.0}] and "v2" not in images


def test_values_of_targets_not_chosen_or_not_finite_are_not_written(values_dir):
    infinite = [Label("age", value=float("inf"), model="m2"), Label("h", value=1.5, model="m2")]
    counts = preannotate.apply_predictions(
        values_dir, values_project(), {"v4": infinite}, "unlabeled", keep=["age"]
    )
    assert (counts["dropped_geometry"], counts["dropped_unchosen"], counts["images"]) == (1, 1, 0)
    assert "v4" not in load_annotations(values_dir).images


def test_accept_one_target_of_one_image(values_dir):
    assert preannotate.accept(values_dir, ["v2"], ["h"]) == 1
    images = load_annotations(values_dir).images
    assert [lb.as_dict() for lb in images["v2"]] == [
        {"label": "age", "model": "m1", "value": 41.0},
        {"label": "h", "value": 1.8},
    ]
    assert preannotate.accept(values_dir, ["v3"], ["h"]) == 0  # nothing predicted there
    assert preannotate.unreviewed_images(values_dir, 1) == ["v1", "v2"]  # v2's age still waits


def test_accept_every_value_of_a_task(values_dir):
    assert preannotate.accept(values_dir, preannotate.unreviewed_images(values_dir, 1)) == 2
    assert preannotate.unreviewed_images(values_dir) == []
    images = load_annotations(values_dir).images
    assert preannotate.annotated_ids(images, images) == {"v1", "v2", "v3"}


def test_reject_removes_only_predictions(values_dir):
    assert preannotate.reject(values_dir, ["v1"], ["h"]) == 1
    assert preannotate.reject(values_dir, ["v2", "v3"]) == 1  # v3 has no prediction
    images = load_annotations(values_dir).images
    assert [lb.as_dict() for lb in images["v1"]] == [{"label": "age", "value": 30.0}]
    assert "v2" not in images  # nothing left: it can be pre-annotated again
    assert preannotate.targets(values_dir, 1, "unlabeled") == ["v2", "v4"]
    assert preannotate.reject(tmp_dir := values_dir / "none", ["x"]) == 0 and not tmp_dir.exists()


def test_reject_keeps_the_labels_people_made(project_dir):
    assert preannotate.reject(project_dir, ["p1", "p2"]) == 1
    images = load_annotations(project_dir).images
    assert "p1" not in images and [lb.label for lb in images["p2"]] == ["b"]


def test_a_partly_reviewed_image_stays_to_review_and_keeps_its_accepted_boxes(project_dir):
    """#1806: once one box was accepted the image left "not reviewed", its other suggestions forgotten."""
    accepted = Label("a", bbox=[0.1, 0.1, 0.4, 0.4])
    images = {"p1": [accepted, Label("b", bbox=[0.6, 0.6, 0.3, 0.3], score=0.4, model="m1")]}
    save_annotations(project_dir, AnnotationSet(Task.DETECTION, ["a", "b"], images, {}))
    task = preannotate.task_counts(project_dir)[0]
    assert (task["unreviewed"], task["models"]) == (1, ["m1"])
    again = {
        "p1": [
            Label("a", bbox=[0.12, 0.1, 0.4, 0.4], score=0.9, model="m2"),
            Label("b", bbox=[0.6, 0.6, 0.3, 0.3], score=0.8, model="m2"),
        ]
    }
    counts = preannotate.apply_predictions(project_dir, project(Task.DETECTION), again, "unreviewed")
    assert (counts["images"], counts["objects"], counts["kept_reviewed"]) == (1, 1, 1)
    labels = load_annotations(project_dir).images["p1"]
    assert labels[0] == accepted and [(lb.label, lb.model) for lb in labels[1:]] == [("b", "m2")]
