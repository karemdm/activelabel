import json

import numpy as np
import pytest
from dataset_cases import build, plan
from sample_images import make_image

from activelabel.core.constants import EXCLUDED
from activelabel.core.errors import CodedError
from activelabel.images.manifest import ImageRecord, Manifest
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
    """#879: the ring of a square of pixels runs on its edges (CVAT/COCO), not through the border centers."""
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


def test_4162_an_image_of_a_test_part_is_never_pre_annotated(tmp_path):
    """CL #5164: an image kept to measure gets no guess of a model. Only images a person labelled are split
    (#1806), and a pre-annotation fills only images without such labels, whatever its scope or selection."""
    pdir, project = build(tmp_path, {f"i{k:02d}": ["a" if k % 2 else "b"] for k in range(20)})
    test = plan(pdir, project, split={"train": 60, "val": 20, "test": 20}).parts["test"]
    every = [f"i{k:02d}" for k in range(20)]
    assert test
    for scope in preannotate.SCOPES:
        assert not set(test) & set(preannotate.targets(pdir, None, scope))
        assert not set(test) & set(preannotate.targets(pdir, None, scope, images=every))


def test_targets_errors(project_dir):
    with pytest.raises(CodedError) as bad_scope:
        preannotate.targets(project_dir, 1, "everything")
    assert bad_scope.value.code == "scope_invalid"
    with pytest.raises(CodedError) as no_task:
        preannotate.targets(project_dir, 99, "unlabeled")
    assert no_task.value.code == "task_not_found"


def _in_jobs_of_two(project_dir):
    """Task 1 of the fixture split in jobs of two images."""
    file = project_dir / "tasks.json"
    data = json.loads(file.read_text(encoding="utf-8"))
    data["tasks"][0]["job_size"] = 2
    file.write_text(json.dumps(data), encoding="utf-8")


def test_targets_of_one_job_or_of_every_task(project_dir):
    """#1809: a run can take one job of a task, or the images of every task, each once."""
    _in_jobs_of_two(project_dir)
    assert preannotate.targets(project_dir, 1, "unlabeled", 1) == []
    assert preannotate.targets(project_dir, 1, "unlabeled", 2) == ["p3", "p4"]
    assert preannotate.targets(project_dir, 1, "unreviewed", 1) == ["p1"]
    assert preannotate.targets(project_dir, None, "unlabeled") == ["p3", "p4"]
    for task, job, code in ((1, 9, "job_not_found"), (None, 1, "task_required")):
        with pytest.raises(CodedError) as error:
            preannotate.targets(project_dir, task, "unlabeled", job)
        assert error.value.code == code


def test_targets_of_a_selection_are_its_active_images_in_its_order(project_dir):
    """#1809: the images selected in the gallery, each once, only the ones the scope may fill."""
    picked = ["p4", "p1", "p3", "p4", "gone"]
    assert preannotate.targets(project_dir, None, "unlabeled", None, picked) == ["p4", "p3"]
    assert preannotate.targets(project_dir, None, "unreviewed", None, picked) == ["p1"]
    assert preannotate.targets(project_dir, None, "unlabeled", None, []) == []
    Manifest(project_dir).set_status(["p3"], EXCLUDED, "x")
    assert preannotate.targets(project_dir, None, "unlabeled", None, picked) == ["p4"]


def test_a_selection_takes_no_task_or_job_and_has_a_limit(project_dir, monkeypatch):
    for task, job in ((1, None), (None, 1)):
        with pytest.raises(CodedError) as error:
            preannotate.targets(project_dir, task, "unlabeled", job, ["p3"])
        assert error.value.code == "selection_alone"
    monkeypatch.setattr(preannotate, "MAX_SELECTION", 2)
    with pytest.raises(CodedError) as many:
        preannotate.targets(project_dir, None, "unlabeled", None, ["p1", "p2", "p3"])
    assert many.value.code == "selection_too_large" and many.value.params == {"limit": 2}


def test_selection_counts_say_what_each_scope_would_fill(project_dir):
    Manifest(project_dir).set_status(["p4"], EXCLUDED, "x")
    assert preannotate.selection_counts(project_dir, ["p1", "p2", "p3", "p4", "gone"]) == {
        "images": 3,
        "unlabeled": 1,
        "unreviewed": 1,
    }
    assert preannotate.selection_counts(project_dir, []) == {"images": 0, "unlabeled": 0, "unreviewed": 0}


def test_task_counts_say_what_each_job_holds(project_dir):
    _in_jobs_of_two(project_dir)
    counts = next(c for c in preannotate.task_counts(project_dir) if c["id"] == 1)
    assert counts["jobs"] == [
        {"n": 1, "first": 1, "last": 2, "images": 2, "unlabeled": 0, "unreviewed": 1},
        {"n": 2, "first": 3, "last": 4, "images": 2, "unlabeled": 2, "unreviewed": 0},
    ]


def test_task_counts_and_unreviewed(project_dir):
    counts = next(c for c in preannotate.task_counts(project_dir) if c["id"] == 1)
    assert counts["images"] == 4 and counts["unlabeled"] == 2 and counts["unreviewed"] == 1
    assert counts["models"] == ["m1"]
    assert preannotate.unreviewed_images(project_dir) == ["p1"]
    assert preannotate.unreviewed_images(project_dir, 1) == ["p1"]


def test_task_counts_are_kept_until_a_file_changes(project_dir, monkeypatch):
    monkeypatch.setattr(preannotate, "RACY_NANOSECONDS", 0)  # trust files written a moment ago
    monkeypatch.setattr(preannotate, "_count_tasks", counting := _Counting(preannotate._count_tasks))
    first = preannotate.task_counts(project_dir)
    first[0]["models"].append("changed by the caller")
    again = preannotate.task_counts(project_dir)
    assert counting.calls == 1 and again[0]["models"] == ["m1"]  # kept, and the caller got a copy
    save_annotations(project_dir, AnnotationSet(Task.CLASSIFICATION, ["a", "b"], {"p3": [Label("a")]}, {}))
    assert preannotate.task_counts(project_dir)[0]["unreviewed"] == 0
    Manifest(project_dir).set_status(["p4"], EXCLUDED)
    assert preannotate.task_counts(project_dir)[0]["images"] == 3
    TaskStore(project_dir).rename(1, "Renamed")
    assert preannotate.task_counts(project_dir)[0]["name"] == "Renamed"
    assert counting.calls == 4  # every write to the annotations, images or tasks counts again


def test_task_counts_of_files_just_written_are_not_kept(project_dir, monkeypatch):
    monkeypatch.setattr(preannotate, "_count_tasks", counting := _Counting(preannotate._count_tasks))
    preannotate.task_counts(project_dir)
    preannotate.task_counts(project_dir)
    assert counting.calls == 2  # the fixture wrote the files a moment ago: their stamps are not trusted


class _Counting:
    """Wraps a function and counts its calls."""

    def __init__(self, func):
        self.func, self.calls = func, 0

    def __call__(self, *args):
        self.calls += 1
        return self.func(*args)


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


def test_annotated_ids_are_the_reviewed_images_with_or_without_objects():
    """One rule for every screen (#2720): a human label or reviewed with none; "d" waits (#1806)."""
    assert preannotate.annotated_ids(IMAGES, ["a", "b", "c", "d", "e"]) == {"a", "c"}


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


def test_at_limit_counts_the_images_the_limit_may_have_cut():
    """#1809: an image with as many labels as the run could keep may have lost some."""
    predictions = {"a": [Label("x")] * 3, "b": [Label("x")] * 2, "c": []}
    assert preannotate.at_limit(predictions, 3) == 1
    assert preannotate.at_limit(predictions, 2) == 2
    assert preannotate.at_limit(predictions, None) == 0


def test_4467_the_suggested_boxes_of_a_video_are_linked_into_tracks_in_the_same_write(tmp_path):
    ids = ["f2", "f1", "f3"]
    for image_id in ids:
        make_image(tmp_path / "images" / f"{image_id}.png", seed=1)
    records = [
        ImageRecord(i, f"{i}.png", f"images/{i}.png", 64, 48, 1, "2026-01-01", video="v", frame=int(i[1]))
        for i in ids
    ]
    Manifest(tmp_path).add(records)
    save_annotations(tmp_path, AnnotationSet(Task.DETECTION, ["a", "b"], {}, {}))
    box = [0.1, 0.1, 0.2, 0.2]
    predictions = {
        "f1": [Label("a", bbox=box, score=0.9, model="m1")],
        "f2": [Label("a", bbox=[0.12, 0.1, 0.2, 0.2], score=0.8, model="m1")],
        "f3": [Label("b", bbox=box, score=0.7, model="m1")],  # another class: a track of its own
    }
    preannotate.apply_predictions(tmp_path, project(Task.DETECTION), predictions, "unlabeled")
    images = load_annotations(tmp_path).images
    first = 2**31
    assert [images[i][0].track for i in ("f1", "f2", "f3")] == [first, first, first + 1]


def test_4479_a_chunk_links_only_the_videos_of_the_frames_it_wrote(tmp_path):
    ids = ["f1", "g1"]
    for image_id in ids:
        make_image(tmp_path / "images" / f"{image_id}.png", seed=1)
    records = [
        ImageRecord(i, f"{i}.png", f"images/{i}.png", 64, 48, 1, "2026-01-01", video=i[0], frame=1)
        for i in ids
    ]
    Manifest(tmp_path).add(records)
    untouched = Label("a", bbox=[0.1, 0.1, 0.2, 0.2], score=0.9, model="m0")  # of video g, with no track
    save_annotations(tmp_path, AnnotationSet(Task.DETECTION, ["a", "b"], {"g1": [untouched]}, {}))
    predictions = {"f1": [Label("a", bbox=[0.1, 0.1, 0.2, 0.2], score=0.9, model="m1")]}
    preannotate.apply_predictions(tmp_path, project(Task.DETECTION), predictions, "unlabeled")
    images = load_annotations(tmp_path).images
    assert images["f1"][0].track == 2**31 and images["g1"] == [untouched]


def test_4523_settled_says_what_the_write_left_after_the_filters(project_dir):
    predictions = {
        "p2": [Label("a", score=0.9, model="m2")],  # reviewed: skipped
        "p3": [Label("zebra", score=0.9, model="m2")],  # a class the project does not have: dropped
        "p4": [Label("a", score=0.9, model="m2")],
    }
    settled: dict[str, bool] = {}
    preannotate.apply_predictions(project_dir, project(), predictions, "unlabeled", settled=settled)
    assert settled == {"p2": False, "p3": False, "p4": True}
