import io
import json
import zipfile

import pytest
import yaml
from ann_helpers import make_project

from activelabel.annotations import (
    addition_preview,
    apply,
    completion_preview,
    load_staged,
    mapped_previews,
    parse,
    replacement_preview,
    stage,
    validate,
)
from activelabel.annotations.importer import _attribute_changes, _completed
from activelabel.annotations.models import ParseResult
from activelabel.core.errors import CodedError
from activelabel.exporting.selection import export_selection
from activelabel.exporting.yolo import data_yaml, label_lines
from activelabel.labels.history import load_history, record_changes
from activelabel.labels.model import (
    AnnotationSet,
    Label,
    invalidate_annotations,
    load_annotations,
    load_annotations_readonly,
    save_annotations,
)
from activelabel.labels.tasks import Task


def coco_file(task="seg"):
    ann = {"image_id": 1, "category_id": 1, "bbox": [0, 0, 50, 25]}
    if task == "seg":
        ann["segmentation"] = [[0, 0, 50, 0, 50, 25, 0, 25]]
    if task == "pose":
        ann["keypoints"] = [10, 10, 2, 20, 20, 2]
    data = {
        "images": [
            {"id": 1, "file_name": "a.png", "width": 100, "height": 50},
            {"id": 2, "file_name": "b.png", "width": 100, "height": 50},
        ],
        "categories": [{"id": 1, "name": "Cat"}],
        "annotations": [ann, {**ann, "image_id": 2}],
    }
    return ("labels.json", io.BytesIO(json.dumps(data).encode()))


@pytest.fixture
def proj(tmp_path):
    return make_project(tmp_path, ["a.png", "b.png", "c.png"], task="detection", classes=["cat"])


def zip_bytes(entries):
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        for name, content in entries.items():
            archive.writestr(name, content)
    buffer.seek(0)
    return buffer


def test_apply_import_replace_and_cleanup(proj):
    store, project, manifest = proj
    token = stage(store.dir(project.id), [coco_file("det")])
    summary = apply(store, project.id, manifest, token, "import")
    assert summary["images_imported"] == 2 and summary["labels_imported"] == 2
    annotations = load_annotations(store.dir(project.id))
    assert annotations is not None and annotations.task is Task.DETECTION
    assert annotations.classes == ["cat"]  # existing casing kept
    assert store.get(project.id).classes == ["cat"]
    assert not (store.dir(project.id) / "staging" / token).exists()
    with pytest.raises(FileNotFoundError):
        load_staged(store.dir(project.id), token)


def test_apply_refuses_import_on_mismatch(proj):
    store, project, manifest = proj
    token = stage(store.dir(project.id), [coco_file("seg")])
    with pytest.raises(CodedError, match="not possible") as raised:
        apply(store, project.id, manifest, token, "import")
    assert raised.value.code == "annotation_action_not_possible"


def test_apply_change_task_and_new_classes(proj):
    store, project, manifest = proj
    token = stage(store.dir(project.id), [coco_file("pose")])
    store.update(project.id, classes=["dog"])
    summary = apply(store, project.id, manifest, token, "change_task_and_import")
    assert summary["task"] == "keypoints" and summary["classes_added"] == ["Cat"]
    assert store.get(project.id).task is Task.KEYPOINTS and store.get(project.id).classes == ["dog", "Cat"]


def test_apply_convert(proj):
    store, project, manifest = proj
    token = stage(store.dir(project.id), [coco_file("seg")])
    summary = apply(store, project.id, manifest, token, "convert_and_import")
    assert summary["converted"] == 2 and store.get(project.id).task is Task.DETECTION
    labels = load_annotations(store.dir(project.id)).images  # type: ignore[union-attr]
    assert all(lb.polygons is None and lb.bbox for items in labels.values() for lb in items)


def test_apply_merge_keeps_existing(proj):
    store, project, manifest = proj
    ids = {r.name: r.id for r in manifest.all()}
    save_annotations(
        store.dir(project.id),
        AnnotationSet(Task.DETECTION, ["cat"], {ids["a.png"]: [Label("cat", bbox=[0, 0, 1, 1])]}, {}),
    )
    token = stage(store.dir(project.id), [coco_file("det")])
    summary = apply(store, project.id, manifest, token, "import", mode="merge")
    assert summary["images_kept"] == 1 and summary["images_added"] == 1
    images = load_annotations(store.dir(project.id)).images  # type: ignore[union-attr]
    assert images[ids["a.png"]][0].bbox == [0, 0, 1, 1]
    assert images[ids["b.png"]][0].bbox == pytest.approx([0, 0, 0.5, 0.5])


def test_a_file_import_stamps_its_labels_as_imported_and_leaves_the_others_alone(proj):
    store, project, manifest = proj
    ids = {r.name: r.id for r in manifest.all()}
    folder = store.dir(project.id)
    mine = [Label("cat", bbox=[0, 0, 1, 1])]
    save_annotations(folder, AnnotationSet(Task.DETECTION, ["cat"], {ids["a.png"]: mine}, {}))
    record_changes(folder, {ids["a.png"]: ([], mine)})
    kept = load_history(folder)[ids["a.png"]]
    apply(store, project.id, manifest, stage(folder, [coco_file("det")]), "import", mode="merge")
    stored = load_history(folder)
    assert stored[ids["a.png"]] == kept
    assert [s["via"] for s in stored[ids["b.png"]]["stamps"].values()] == ["import"]


def test_a_merge_leaves_the_shared_labels_alone_and_rewrites_only_the_images_it_fills(proj, monkeypatch):
    """#1950: the import read a copy of every label and serialized them all again at each batch."""
    store, project, manifest = proj
    ids = {r.name: r.id for r in manifest.all()}
    project_dir = store.dir(project.id)
    kept = [Label("cat", bbox=[0, 0, 1, 1])]
    first = AnnotationSet(Task.DETECTION, ["cat"], {ids["a.png"]: kept}, {})
    save_annotations(project_dir, first, handed_over=True)  # as the annotator saves: its text is kept
    shared = load_annotations_readonly(project_dir)
    before = {k: list(v) for k, v in shared.images.items()}
    token = stage(project_dir, [coco_file("det")])
    made = []
    original = Label.as_dict
    monkeypatch.setattr(Label, "as_dict", lambda self: made.append(self.label) or original(self))
    apply(store, project.id, manifest, token, "import", mode="merge")
    assert shared.images == before  # the set other readers hold did not change
    assert made == ["cat"]  # b.png only: a.png kept its text, c.png has no label
    monkeypatch.undo()
    invalidate_annotations(project_dir)
    again = load_annotations(project_dir).images  # type: ignore[union-attr]
    assert again[ids["a.png"]] == kept and again[ids["b.png"]][0].bbox == pytest.approx([0, 0, 0.5, 0.5])


def test_apply_discard(proj):
    store, project, manifest = proj
    token = stage(store.dir(project.id), [coco_file("det")])
    assert apply(store, project.id, manifest, token, "discard")["action"] == "discard"
    assert load_annotations(store.dir(project.id)) is None
    assert not (store.dir(project.id) / "staging" / token).exists()
    with pytest.raises(CodedError, match="Unknown action") as raised:
        apply(store, project.id, manifest, token, "explode")
    assert raised.value.code == "annotation_action_unknown"
    with pytest.raises(CodedError, match="Unknown mode") as raised:
        apply(store, project.id, manifest, token, "import", "overwrite_all")
    assert raised.value.code == "annotation_mode_unknown"


def _yolo_files(names, lines):
    return [
        ("data.yaml", io.BytesIO(f"names: [{names}]\n".encode())),
        ("labels/a.txt", io.BytesIO(lines.encode())),
    ]


def _regression_with_heights(tmp_path):
    store, project, manifest = make_project(
        tmp_path, ["a.png", "b.png", "c.png"], task="regression", classes=["height", "width"]
    )
    ids = {r.name: r.id for r in manifest.all()}
    current = {
        ids["a.png"]: [Label("height", value=12.5), Label("width", value=3.0)],
        ids["b.png"]: [Label("height", value=7.0)],
    }
    save_annotations(store.dir(project.id), AnnotationSet(Task.REGRESSION, ["height", "width"], current, {}))
    return store, project, manifest, ids


def test_update_mode_replaces_the_values_of_the_file_and_keeps_the_rest(tmp_path):
    """#2356: an image that already had a height was left out; "update" gives it the value of the file."""
    store, project, manifest, ids = _regression_with_heights(tmp_path)
    rows = "image,height\na.png,13\nb.png,7\nc.png,9\n"
    token = stage(store.dir(project.id), [regression_file(rows)])
    previews = mapped_previews(store, project.id, manifest, token, {})
    assert previews["update"] == {"values_updated": 1, "values_added": 1, "values_unchanged": 1}
    summary = apply(store, project.id, manifest, token, "import", mode="update")
    assert summary["labels_imported"] == 2 and summary["images_kept"] == 1 and summary["labels_skipped"] == 1
    images = load_annotations(store.dir(project.id)).images  # type: ignore[union-attr]
    values = {name: {lb.label: lb.value for lb in images[i]} for name, i in ids.items()}
    assert values == {
        "a.png": {"width": 3.0, "height": 13.0},
        "b.png": {"height": 7.0},
        "c.png": {"height": 9.0},
    }


def test_update_mode_is_only_for_regression(proj):
    store, project, manifest = proj
    token = stage(store.dir(project.id), [coco_file("det")])
    with pytest.raises(CodedError) as err:
        apply(store, project.id, manifest, token, "import", mode="update")
    assert err.value.code == "annotation_mode_unknown"


def test_classes_without_names_take_the_names_typed_and_only_those_used_are_created(tmp_path):
    store, project, manifest = make_project(tmp_path, ["a.png", "b.png"], task="detection")
    lines = "7 0.5 0.5 0.2 0.4\n3 0.2 0.2 0.1 0.1\n"
    token = stage(store.dir(project.id), [("labels/a.txt", io.BytesIO(lines.encode()))])
    summary = apply(
        store, project.id, manifest, token, "import", new_names={"class_7": " Cat ", "class_3": ""}
    )
    assert store.get(project.id).classes == ["Cat", "class_3"]
    assert summary["classes_added"] == ["Cat", "class_3"]
    labels = load_annotations(store.dir(project.id)).images  # type: ignore[union-attr]
    assert sorted(lb.label for items in labels.values() for lb in items) == ["Cat", "class_3"]


def test_a_class_mapped_to_the_project_wins_over_a_typed_name(tmp_path):
    store, project, manifest = make_project(tmp_path, ["a.png"], task="detection", classes=["dog"])
    token = stage(store.dir(project.id), [("labels/a.txt", io.BytesIO(b"0 0.5 0.5 0.2 0.4\n"))])
    apply(
        store, project.id, manifest, token, "import", classes={"class_0": "dog"}, new_names={"class_0": "cat"}
    )
    assert store.get(project.id).classes == ["dog"]


def test_a_typed_name_takes_the_spelling_of_the_project(tmp_path):
    store, project, manifest = make_project(tmp_path, ["a.png"], task="detection", classes=["Dog"])
    token = stage(store.dir(project.id), [("labels/a.txt", io.BytesIO(b"0 0.5 0.5 0.2 0.4\n"))])
    apply(store, project.id, manifest, token, "import", new_names={"class_0": "dog"})
    assert store.get(project.id).classes == ["Dog"]


def test_merge_adds_only_classes_that_received_labels(tmp_path):
    store, project, manifest = make_project(tmp_path, ["a.png", "b.png"], task="detection", classes=["cão"])
    ids = {r.name: r.id for r in manifest.all()}
    save_annotations(
        store.dir(project.id),
        AnnotationSet(Task.DETECTION, ["cão"], {ids["a.png"]: [Label("cão", bbox=[0, 0, 1, 1])]}, {}),
    )
    # a.png already has labels, so the "cao" label of the file is skipped: no new class either
    token = stage(store.dir(project.id), _yolo_files("cao", "0 0.5 0.5 0.2 0.4\n"))
    summary = apply(store, project.id, manifest, token, "import", mode="merge")
    assert summary["labels_imported"] == 0 and summary["classes_added"] == []
    assert store.get(project.id).classes == ["cão"]
    assert load_annotations(store.dir(project.id)).classes == ["cão"]  # type: ignore[union-attr]


def test_merge_adds_the_class_of_a_label_that_was_imported(tmp_path):
    store, project, manifest = make_project(tmp_path, ["a.png", "b.png"], task="detection", classes=["cão"])
    token = stage(store.dir(project.id), _yolo_files("cao", "0 0.5 0.5 0.2 0.4\n"))
    save_annotations(store.dir(project.id), AnnotationSet(Task.DETECTION, ["cão"], {}, {}))
    summary = apply(store, project.id, manifest, token, "import", mode="merge")
    assert summary["labels_imported"] == 1 and summary["classes_added"] == ["cao"]


def test_class_folders_zip_labels_a_classification_project(tmp_path):
    names = ["Ação/1.png", "Ação/2.png", "Não é gato/3.png", "Ônibus/4.png"]
    store, project, manifest = make_project(tmp_path, names, task="classification")
    folder = store.dir(project.id)
    archive = zip_bytes({f"fotos/{n}": "x" for n in names})
    token = stage(folder, [("fotos.zip", archive)])
    assert {p.parent.name for p in load_staged(folder, token)} == {"Ação", "Não é gato", "Ônibus"}
    report = validate(parse(load_staged(folder, token), "folders", manifest.all()), project)
    assert report.format == "folders" and report.can_import and report.task_matches
    summary = apply(store, project.id, manifest, token, "import", "replace")
    assert summary["format"] == "folders" and summary["images_imported"] == 4
    assert sorted(store.get(project.id).classes) == ["Ação", "Não é gato", "Ônibus"]
    labels = load_annotations(folder).images
    by_name = {r.name: labels[r.id][0].label for r in manifest.all()}
    assert by_name == {
        "Ação/1.png": "Ação",
        "Ação/2.png": "Ação",
        "Não é gato/3.png": "Não é gato",
        "Ônibus/4.png": "Ônibus",
    }


def test_replace_leaves_excluded_images_alone_and_copies_the_old_file(proj):
    store, project, manifest = proj
    apply(store, project.id, manifest, stage(store.dir(project.id), [coco_file("det")]), "import")
    first = load_annotations(store.dir(project.id))
    assert first is not None
    by_name = {r.name: r.id for r in manifest.all()}
    manifest.set_status([by_name["a.png"]], "excluded", "bad")
    token = stage(store.dir(project.id), [coco_file("det")])
    summary = apply(store, project.id, manifest, token, "import")
    assert summary["images_imported"] == 1  # only b.png: a.png is excluded
    assert "excluded_image_entries" in {p["code"] for p in summary["problems"]}
    saved = load_annotations(store.dir(project.id))
    assert saved is not None and saved.images[by_name["a.png"]] == first.images[by_name["a.png"]]
    assert summary["backup"].endswith("Z.replace.bak.json")
    assert (store.dir(project.id) / summary["backup"]).exists()


def test_replace_with_another_task_does_not_keep_labels_of_the_old_task(proj):
    store, project, manifest = proj
    apply(store, project.id, manifest, stage(store.dir(project.id), [coco_file("det")]), "import")
    manifest.set_status([manifest.all()[0].id], "excluded", "bad")
    polygon = [[0, 0, 50, 0, 50, 25, 0, 25]]
    data = {
        "images": [{"id": 1, "file_name": "b.png", "width": 100, "height": 50}],
        "categories": [{"id": 1, "name": "Cat"}],
        "annotations": [{"image_id": 1, "category_id": 1, "bbox": [0, 0, 50, 25], "segmentation": polygon}],
    }
    token = stage(store.dir(project.id), [("labels.json", io.BytesIO(json.dumps(data).encode()))])
    summary = apply(store, project.id, manifest, token, "change_task_and_import")
    saved = load_annotations(store.dir(project.id))
    assert saved is not None and saved.task is Task.SEGMENTATION
    assert all(lb.polygons for items in saved.images.values() for lb in items)  # no old boxes mixed in
    assert summary["backup"]  # they are in the copy


def regression_file(rows):
    return ("values.csv", io.BytesIO(rows.encode()))


def test_regression_import_keeps_the_first_value_of_a_target(tmp_path):
    store, project, manifest = make_project(tmp_path, ["a.png", "b.png"], task="regression", classes=["age"])
    name = "values.json"
    data = [{"image": "a.png", "age": 3}, {"image": "b.png", "age": 4, "height": 1.5}]
    token = stage(store.dir(project.id), [(name, io.BytesIO(json.dumps(data).encode()))])
    summary = apply(store, project.id, manifest, token, "import")
    assert summary["task"] == "regression" and summary["labels_imported"] == 3
    assert summary["classes_added"] == ["height"] and summary["classes_reduced"] == 0
    annotations = load_annotations(store.dir(project.id))
    assert annotations is not None and annotations.task is Task.REGRESSION
    values = {lb.label: lb.value for lb in annotations.images[manifest.all()[1].id]}
    assert values == {"age": 4.0, "height": 1.5}


def test_an_unknown_regression_column_is_imported_as_a_target_of_the_project(tmp_path):
    """#1771: a ``value`` column could only become a new target; it can now fill ``brilho``."""
    store, project, manifest = make_project(
        tmp_path, ["a.png", "b.png"], task="regression", classes=["brilho", "verde"]
    )
    rows = "image,value,extra\na.png,0.25,1\nb.png,0.75,2\n"
    token = stage(store.dir(project.id), [regression_file(rows)])
    summary = apply(store, project.id, manifest, token, "import", targets={"VALUE": "Brilho", "extra": ""})
    assert summary["labels_imported"] == 4 and summary["classes_added"] == ["extra"]
    assert store.get(project.id).classes == ["brilho", "verde", "extra"]
    annotations = load_annotations(store.dir(project.id))
    values = {lb.label: lb.value for lb in annotations.images[manifest.all()[1].id]}
    assert values == {"brilho": 0.75, "extra": 2.0}


def test_previews_count_a_mapped_column_under_the_target_of_the_project(tmp_path):
    """The previews of the modes were made before the mapping: a ``value`` column that fills ``brilho`` was
    counted as a new target, and the image that already has ``brilho`` as free for the file."""
    store, project, manifest = make_project(
        tmp_path, ["a.png", "b.png"], task="regression", classes=["brilho", "verde"]
    )
    first = manifest.all()[0].id
    save_annotations(
        store.dir(project.id),
        AnnotationSet(Task.REGRESSION, ["brilho", "verde"], {first: [Label("brilho", value=0.5)]}, {}),
    )
    token = stage(store.dir(project.id), [regression_file("image,value\na.png,0.25\nb.png,0.75\n")])
    unmapped = mapped_previews(store, project.id, manifest, token, {})
    assert unmapped["addition"] == {
        "objects_added": 2,
        "objects_skipped": 0,
        "objects_repeated": 0,
    }  # "value" is a new target
    mapped = mapped_previews(store, project.id, manifest, token, {"VALUE": "Brilho"})
    assert mapped["addition"] == {
        "objects_added": 1,
        "objects_skipped": 1,
        "objects_repeated": 0,
    }  # a.png has brilho already
    assert mapped["completion"] == {"images_skipped": 1, "labels_skipped": 1, "labels_repeated": 0}
    assert mapped["replacement"] == {"labels_removed": 1, "images_removed": 1, "labels_entering": 2}
    again = apply(store, project.id, manifest, token, "import", mode="add", targets={"VALUE": "Brilho"})
    assert again["labels_imported"] == mapped["addition"]["objects_added"]


def test_previews_refuse_a_column_mapped_to_a_missing_target(tmp_path):
    store, project, manifest = make_project(tmp_path, ["a.png"], task="regression", classes=["brilho"])
    token = stage(store.dir(project.id), [regression_file("image,value\na.png,1\n")])
    with pytest.raises(CodedError) as err:
        mapped_previews(store, project.id, manifest, token, {"value": "verde"})
    assert err.value.code == "target_map_unknown"


def test_a_regression_column_mapped_to_a_missing_target_is_refused(tmp_path):
    store, project, manifest = make_project(tmp_path, ["a.png"], task="regression", classes=["brilho"])
    token = stage(store.dir(project.id), [regression_file("image,value\na.png,1\n")])
    with pytest.raises(CodedError) as err:
        apply(store, project.id, manifest, token, "import", targets={"value": "verde"})
    assert err.value.code == "target_map_unknown" and load_annotations(store.dir(project.id)) is None


def test_regression_csv_in_a_regression_project(tmp_path):
    store, project, manifest = make_project(tmp_path, ["a.png", "b.png"], task="regression")
    token = stage(store.dir(project.id), [regression_file("image;age\na.png;3,5\nb.png;x\n")])
    summary = apply(store, project.id, manifest, token, "import")
    assert summary["labels_imported"] == 1 and summary["classes_added"] == ["age"]
    assert [p["code"] for p in summary["problems"]] == ["value_invalid"]


def test_regression_import_keeps_the_first_value_of_a_repeated_column(tmp_path):
    store, project, manifest = make_project(tmp_path, ["a.png", "b.png"], task="regression")
    token = stage(store.dir(project.id), [regression_file("image,age,age\na.png,1,2\nb.png,3,\n")])
    summary = apply(store, project.id, manifest, token, "import")
    assert summary["classes_reduced"] == 1 and summary["labels_imported"] == 2
    annotations = load_annotations(store.dir(project.id))
    first = annotations.images[manifest.all()[0].id]
    assert [(lb.label, lb.value) for lb in first] == [("age", 1.0)]
    assert [p["code"] for p in summary["problems"]] == ["repeated_target"]


def _coco_pose(names=None, skeleton=None, points=3):
    category = {"id": 1, "name": "person"}
    if names:
        category.update(keypoints=names, skeleton=skeleton or [])
    flat = [v for k in range(points) for v in (10 + k, 10 + k, 2)]
    data = {
        "images": [{"id": 1, "file_name": "a.png", "width": 100, "height": 50}],
        "categories": [category],
        "annotations": [{"image_id": 1, "category_id": 1, "keypoints": flat}],
    }
    return ("pose.json", io.BytesIO(json.dumps(data).encode()))


def _import_pose(proj, entry, project_names=()):
    store, project, manifest = proj
    store.update(project.id, task="keypoints", keypoint_names=list(project_names))
    token = stage(store.dir(project.id), [entry])
    apply(store, project.id, manifest, token, "import")
    return store.get(project.id)


def test_a_pose_import_sets_names_skeleton_and_pairs_from_the_names(proj):
    names = ["nose", "left_eye", "right_eye"]
    done = _import_pose(proj, _coco_pose(names, [[1, 2], [1, 3]]))
    assert done.keypoint_names == names and done.keypoint_skeleton == [[0, 1], [0, 2]]
    assert done.keypoint_flip_pairs == [[1, 2]]


def test_names_without_sides_leave_the_pairs_undefined(proj):
    done = _import_pose(proj, _coco_pose(["a", "b", "c"]))
    assert done.keypoint_names == ["a", "b", "c"] and done.keypoint_flip_pairs is None


def test_a_project_that_has_names_keeps_them(proj):
    done = _import_pose(proj, _coco_pose(["nose", "left_eye", "right_eye"]), project_names=["x", "y", "z"])
    assert done.keypoint_names == ["x", "y", "z"] and done.keypoint_flip_pairs is None


def test_names_for_another_number_of_points_are_not_used(proj):
    done = _import_pose(proj, _coco_pose(["nose", "left_eye", "right_eye"], points=2))
    assert done.keypoint_names == []


def test_repeated_names_of_a_file_do_not_stop_the_import(proj):
    done = _import_pose(proj, _coco_pose(["a", "a", "b"]))
    assert done.keypoint_names == [] and load_annotations(proj[0].dir(proj[1].id)) is not None


def test_a_yolo_pose_import_takes_the_flip_idx_as_pairs(proj):
    entries = {
        "data.yaml": "names: [person]\nkpt_shape: [4, 3]\nflip_idx: [1, 0, 3, 2]\n",
        "labels/a.txt": "0 0.5 0.5 0.4 0.4 0.1 0.1 2 0.2 0.2 2 0.3 0.3 2 0.4 0.4 2\n",
    }
    done = _import_pose(proj, ("pose.zip", zip_bytes(entries)))
    assert done.keypoint_flip_pairs == [[0, 1], [2, 3]] and done.keypoint_names == [
        "kp1",
        "kp2",
        "kp3",
        "kp4",
    ]


def _coco_attributes(first, second=None):
    data = {
        "images": [
            {"id": 1, "file_name": "a.png", "width": 100, "height": 50},
            {"id": 2, "file_name": "b.png", "width": 100, "height": 50},
        ],
        "categories": [{"id": 1, "name": "cat"}],
        "annotations": [
            {"image_id": 1, "category_id": 1, "bbox": [0, 0, 50, 25], "attributes": first},
            {"image_id": 2, "category_id": 1, "bbox": [0, 0, 10, 10], "attributes": second or {}},
        ],
    }
    return ("labels.json", io.BytesIO(json.dumps(data).encode()))


CVAT_COLOR = """<annotations><meta><job><labels><label><name>cat</name><attributes>
<attribute><name>color</name><mutable>True</mutable><input_type>select</input_type>
<default_value>red</default_value><values>red
blue</values></attribute></attributes></label></labels></job></meta>
<image id="0" name="a.png" width="100" height="50"><box label="cat" xtl="1" ytl="1" xbr="9" ybr="9">
<attribute name="color">blue</attribute></box></image>
<image id="1" name="b.png" width="100" height="50"><box label="cat" xtl="1" ytl="1" xbr="9" ybr="9">
<attribute name="color">red</attribute></box></image></annotations>"""


def _stored(store, project, manifest):
    labels = load_annotations(store.dir(project.id)).images
    return {r.name: [lb.attributes for lb in labels[r.id]] for r in manifest.all() if r.id in labels}


def test_a_coco_import_adds_the_attributes_and_keeps_only_values_off_the_default(proj):
    store, project, manifest = proj
    entry = _coco_attributes({"parked": True, "weight": 2, "occluded": False}, {"parked": False})
    token = stage(store.dir(project.id), [entry])
    summary = apply(store, project.id, manifest, token, "import")
    assert summary["attributes_added"] == ["parked", "weight"]
    added = {a["name"]: a for a in store.get(project.id).attributes}
    assert (added["parked"]["type"], added["parked"]["default"], added["parked"]["classes"]) == (
        "bool",
        False,
        ["cat"],
    )
    assert added["weight"]["type"] == "number"
    assert _stored(store, project, manifest) == {"a.png": [{"parked": True, "weight": 2.0}], "b.png": [None]}


def test_a_cvat_import_adds_the_declared_attribute_and_drops_the_default_value(proj):
    store, project, manifest = proj
    token = stage(store.dir(project.id), [("annotations.xml", io.BytesIO(CVAT_COLOR.encode()))])
    summary = apply(store, project.id, manifest, token, "import")
    assert summary["attributes_added"] == ["color"]
    (color,) = store.get(project.id).attributes
    assert (color["type"], color["options"], color["default"]) == ("choice", ["red", "blue"], "red")
    assert _stored(store, project, manifest) == {"a.png": [{"color": "blue"}], "b.png": [None]}


def test_a_project_keeps_its_own_definition_of_an_attribute(proj):
    store, project, manifest = proj
    mine = {"name": "color", "type": "choice", "options": ["red", "green"], "default": "green", "classes": []}
    store.update(project.id, attributes=[mine])
    token = stage(store.dir(project.id), [("annotations.xml", io.BytesIO(CVAT_COLOR.encode()))])
    summary = apply(store, project.id, manifest, token, "import")
    assert summary["attributes_added"] == []
    (color,) = store.get(project.id).attributes
    assert color["options"] == ["red", "green"] and color["default"] == "green"
    # "blue" is not one of the project's options: dropped; "red" is not its default: kept
    assert _stored(store, project, manifest) == {"a.png": [None], "b.png": [{"color": "red"}]}


def test_an_import_without_attributes_leaves_the_project_as_it_was(proj):
    store, project, manifest = proj
    token = stage(store.dir(project.id), [coco_file("det")])
    assert apply(store, project.id, manifest, token, "import")["attributes_added"] == []
    assert store.get(project.id).attributes == []


def test_a_regression_import_ignores_attributes(tmp_path):
    store, project, manifest = make_project(tmp_path, ["a.png"], task="regression", classes=["age"])
    token = stage(store.dir(project.id), [regression_file("image;age\na.png;3\n")])
    summary = apply(store, project.id, manifest, token, "import")
    assert summary["attributes_added"] == [] and store.get(project.id).attributes == []
    found = [{"name": "color", "type": "text", "options": [], "default": "", "classes": [], "mutable": True}]
    result = ParseResult("cvat", {}, ["age"], [], 1, attributes=found)
    assert _attribute_changes(project, Task.REGRESSION, result) == []
    assert [a["name"] for a in _attribute_changes(project, Task.DETECTION, result)] == ["color"]


# -- class order follows the files (#876) -------------------------------------------------------------
ORDERED = ["zebra", "apple", "mango"]  # not alphabetical, and the labels use them as mango, zebra, apple


def _ordered_yolo():
    lines = "2 0.5 0.5 0.2 0.4\n0 0.5 0.5 0.2 0.4\n1 0.3 0.3 0.2 0.2\n"
    return _yolo_files(", ".join(ORDERED), lines)


def test_a_yolo_import_adopts_the_declared_class_order(tmp_path):
    store, project, manifest = make_project(tmp_path, ["a.png", "b.png"], task="detection")
    token = stage(store.dir(project.id), _ordered_yolo())
    summary = apply(store, project.id, manifest, token, "import")
    assert store.get(project.id).classes == ORDERED
    assert load_annotations(store.dir(project.id)).classes == ORDERED  # type: ignore[union-attr]
    assert summary["class_map"] == []  # the ids already are the positions


def test_a_project_with_classes_keeps_them_and_gets_the_new_ones_in_file_order(tmp_path):
    store, project, manifest = make_project(tmp_path, ["a.png", "b.png"], task="detection", classes=["mango"])
    token = stage(store.dir(project.id), _ordered_yolo())
    summary = apply(store, project.id, manifest, token, "import")
    assert store.get(project.id).classes == ["mango", "zebra", "apple"]
    assert summary["class_map"] == [
        {"id": 0, "class": "zebra"},
        {"id": 1, "class": "apple"},
        {"id": 2, "class": "mango"},
    ]


def test_4284_a_yolo_export_keeps_the_class_numbers_of_the_yolo_source(tmp_path):
    store, project, manifest = make_project(tmp_path, ["a.png", "b.png"], task="detection", classes=["mango"])
    files = [
        ("data.yaml", io.BytesIO(b"names: {0: zebra, 1: apple, 2: mango, 3: kiwi, 5: fig}\n")),
        ("labels/a.txt", io.BytesIO(b"2 0.5 0.5 0.2 0.4\n0 0.5 0.5 0.2 0.4\n")),
        ("labels/b.txt", io.BytesIO(b"5 0.3 0.3 0.2 0.2\n")),
    ]
    apply(store, project.id, manifest, stage(store.dir(project.id), files), "import")
    project = store.get(project.id)
    assert project.classes == ["mango", "zebra", "fig"]  # apple and kiwi are not used
    assert project.yolo_names == ["zebra", "apple", "mango", "kiwi", "class_4", "fig"]
    archive = tmp_path / "out.zip"
    ids = [r.id for r in manifest.all()]
    export_selection(store.dir(project.id), project, ids, "yolo", archive, with_images=False)
    with zipfile.ZipFile(archive) as zf:
        data = yaml.safe_load(zf.read("data.yaml"))
        lines = {name: zf.read(name).decode() for name in zf.namelist() if name.startswith("labels/")}
    assert data["names"] == {0: "zebra", 1: "apple", 2: "mango", 3: "kiwi", 4: "class_4", 5: "fig"}
    assert sorted(line.split()[0] for text in lines.values() for line in text.splitlines()) == ["0", "2", "5"]
    pear = [
        ("data.yaml", io.BytesIO(b"names: [pear, zebra]\n")),
        ("labels/a.txt", io.BytesIO(b"0 0.1 0.1 0.2 0.1\n")),
    ]
    again = stage(store.dir(project.id), pear)
    apply(store, project.id, manifest, again, "import", mode="merge")
    assert store.get(project.id).yolo_names == project.yolo_names  # the first names file keeps its numbers


def test_a_merge_import_orders_the_new_classes_as_the_file_does(tmp_path):
    store, project, manifest = make_project(tmp_path, ["a.png", "b.png"], task="detection")
    save_annotations(store.dir(project.id), AnnotationSet(Task.DETECTION, [], {}, {}))
    token = stage(store.dir(project.id), _ordered_yolo())
    apply(store, project.id, manifest, token, "import", mode="merge")
    assert store.get(project.id).classes == ORDERED


def test_a_coco_import_orders_the_classes_by_category_id(tmp_path):
    store, project, manifest = make_project(tmp_path, ["a.png", "b.png"], task="detection")
    data = {
        "images": [{"id": 1, "file_name": "a.png", "width": 100, "height": 50}],
        "categories": [{"id": 3, "name": "mango"}, {"id": 1, "name": "zebra"}, {"id": 2, "name": "apple"}],
        "annotations": [{"image_id": 1, "category_id": c, "bbox": [0, 0, 50, 25]} for c in (3, 1, 2)],
    }
    token = stage(store.dir(project.id), [("labels.json", io.BytesIO(json.dumps(data).encode()))])
    summary = apply(store, project.id, manifest, token, "import")
    assert store.get(project.id).classes == ["zebra", "apple", "mango"]
    assert summary["class_map"] == [  # category ids start at 1: every class sits one place before its id
        {"id": 1, "class": "zebra"},
        {"id": 2, "class": "apple"},
        {"id": 3, "class": "mango"},
    ]


def test_a_yolo_export_imported_into_an_empty_project_exports_the_same_data_yaml(tmp_path):
    store, project, manifest = make_project(tmp_path, ["a.png", "b.png"], task="detection")
    labels = [Label(name, bbox=[0.1, 0.1, 0.3, 0.3]) for name in ("mango", "zebra", "apple")]
    original = data_yaml({"train": "images"}, ORDERED)
    exported = [
        ("data.yaml", io.BytesIO(original.encode())),
        ("labels/a.txt", io.BytesIO("\n".join(label_lines(Task.DETECTION, labels, ORDERED)).encode())),
    ]
    apply(store, project.id, manifest, stage(store.dir(project.id), exported), "import")
    classes = store.get(project.id).classes
    assert data_yaml({"train": "images"}, classes) == original
    assert [line.split()[0] for line in label_lines(Task.DETECTION, labels, classes)] == ["2", "0", "1"]


def test_completion_preview_counts_the_annotated_images_and_their_new_labels():
    existing = AnnotationSet(Task.DETECTION, ["cat"], {"a": [Label("cat", bbox=[0, 0, 1, 1])], "b": []}, {})
    new = {
        "a": [Label("dog", bbox=[0, 0, 1, 1]), Label("dog", bbox=[0, 0, 2, 2])],
        "b": [Label("dog")],
        "c": [],
    }
    assert completion_preview(existing, new) == {
        "images_skipped": 1,
        "labels_skipped": 2,
        "labels_repeated": 0,
    }
    assert completion_preview(None, new) == {"images_skipped": 0, "labels_skipped": 0, "labels_repeated": 0}


def test_apply_merge_with_other_classes_for_annotated_images_adds_nothing(proj):
    store, project, manifest = proj
    ids = {r.name: r.id for r in manifest.all()}
    old = {i: [Label("dog", bbox=[0, 0, 1, 1])] for i in ids.values()}
    save_annotations(store.dir(project.id), AnnotationSet(Task.DETECTION, ["dog"], old, {}))
    token = stage(store.dir(project.id), [coco_file("det")])
    summary = apply(store, project.id, manifest, token, "import", mode="merge")
    assert summary["images_kept"] == 2 and summary["labels_imported"] == 0 and summary["classes_added"] == []


def _annotated_a_and_b(proj):
    store, project, manifest = proj
    ids = {r.name: r.id for r in manifest.all()}
    old = {
        ids["a.png"]: [Label("cat", bbox=[0, 0, 0.5, 0.5])],
        ids["b.png"]: [Label("dog", bbox=[0.5, 0.5, 0.2, 0.2])],
    }
    save_annotations(store.dir(project.id), AnnotationSet(Task.DETECTION, ["cat", "dog"], old, {}))
    return ids


def test_addition_preview_counts_the_objects_that_enter_and_those_already_there(proj):
    ids = _annotated_a_and_b(proj)
    store, project, _ = proj
    existing = load_annotations(store.dir(project.id))
    new = {
        ids["a.png"]: [Label("cat", bbox=[0, 0, 0.5, 0.5]), Label("cat", bbox=[0.6, 0, 0.1, 0.1])],
        ids["c.png"]: [Label("cat", bbox=[0, 0, 0.2, 0.2]), Label("cat")],  # the second has no box: unusable
    }
    assert addition_preview(existing, new) == {
        "objects_added": 2,
        "objects_skipped": 1,
        "objects_repeated": 0,
    }
    assert addition_preview(None, new)["objects_skipped"] == 0


def test_addition_counts_the_repeats_of_the_file_apart_and_writes_them_once(proj):
    """#2517: two identical boxes of one file are not "already there": they are counted apart."""
    ids = _annotated_a_and_b(proj)
    store, project, _ = proj
    existing = load_annotations(store.dir(project.id))
    box = [0.6, 0, 0.1, 0.1]
    new = {
        ids["a.png"]: [Label("cat", bbox=[0, 0, 0.5, 0.5]), Label("cat", bbox=box), Label("cat", bbox=box)],
        ids["c.png"]: [Label("cat", bbox=box), Label("cat", bbox=box)],  # no labels yet: written once as well
    }
    assert addition_preview(existing, new) == {
        "objects_added": 2,
        "objects_skipped": 1,
        "objects_repeated": 2,
    }


def test_completion_counts_and_writes_the_repeats_of_the_file_once_like_addition(proj):
    """#2579: Complete and Add objects treat an object the file repeats for one image the same way."""
    ids = _annotated_a_and_b(proj)
    store, project, manifest = proj
    existing = load_annotations(store.dir(project.id))
    box = [0.6, 0, 0.1, 0.1]
    new = {
        ids["c.png"]: [Label("cat", bbox=box), Label("cat", bbox=box), Label("cat", bbox=[0, 0, 0.2, 0.2])]
    }
    assert completion_preview(existing, new) == {
        "images_skipped": 0,
        "labels_skipped": 0,
        "labels_repeated": 1,
    }
    merged = _completed("merge", Task.DETECTION, new, existing)
    assert (merged.n_labels, merged.repeated) == (2, 1)


def test_replacement_preview_counts_what_goes_and_what_enters(proj):
    """#1684: Replace says how many current labels in how many images are removed, and how many enter."""
    ids = _annotated_a_and_b(proj)
    store, project, _ = proj
    existing = load_annotations(store.dir(project.id))
    new = {
        ids["a.png"]: [Label("cat", bbox=[0, 0, 0.5, 0.5])],
        ids["c.png"]: [Label("cat", bbox=[0, 0, 0.2, 0.2]), Label("cat")],  # the second has no box: unusable
    }
    current = sum(len(v) for v in existing.images.values())
    got = replacement_preview(existing, new)
    assert got == {
        "labels_removed": current,
        "images_removed": len([v for v in existing.images.values() if v]),
        "labels_entering": 2,
    }
    assert replacement_preview(None, new) == {"labels_removed": 0, "images_removed": 0, "labels_entering": 3}


def test_apply_add_appends_the_objects_the_images_do_not_have_and_makes_a_backup(proj):
    ids = _annotated_a_and_b(proj)
    store, project, manifest = proj
    token = stage(store.dir(project.id), [coco_file("det")])
    summary = apply(store, project.id, manifest, token, "import", mode="add")
    assert summary["mode"] == "add" and summary["backup"].endswith(".add.bak.json")
    assert summary["labels_imported"] == 1 and summary["labels_skipped"] == 1
    assert summary["images_added"] == 1 and summary["images_kept"] == 1
    final = load_annotations(store.dir(project.id)).images
    assert len(final[ids["a.png"]]) == 1  # the same box: not repeated
    assert [lb.label for lb in final[ids["b.png"]]] == ["dog", "cat"]


def test_apply_add_fills_images_without_annotations_and_appends_to_the_others(proj):
    store, project, manifest = proj
    ids = {r.name: r.id for r in manifest.all()}
    save_annotations(
        store.dir(project.id),
        AnnotationSet(Task.DETECTION, ["dog"], {ids["a.png"]: [Label("dog", bbox=[0.9, 0.9, 0.1, 0.1])]}, {}),
    )
    token = stage(store.dir(project.id), [coco_file("det")])
    summary = apply(store, project.id, manifest, token, "import", mode="add")
    assert summary["labels_imported"] == 2 and summary["labels_skipped"] == 0
    final = load_annotations(store.dir(project.id)).images
    assert len(final[ids["a.png"]]) == 2 and len(final[ids["b.png"]]) == 1
    assert summary["classes_added"] == [] and summary["images_added"] == 2


def test_poses_with_another_number_of_points_than_the_project_are_left_out(proj):
    """#992: 4 points per pose were imported into a project whose poses have 3 named points."""
    store, project, _ = proj
    _import_pose(proj, _coco_pose(["a", "b", "c", "d"], points=4), project_names=["a", "b", "c"])
    annotations = load_annotations(store.dir(project.id))
    assert not any(annotations.images.values()) if annotations else True
    assert store.get(project.id).keypoint_names == ["a", "b", "c"]


def test_mixed_shapes_import_only_the_ones_of_the_project_task(proj):
    """#1032: the shapes that do not fit are left out, as the check said."""
    store, project, manifest = proj
    xml = (
        '<annotations><image id="0" name="a.png" width="100" height="50">'
        '<box label="cat" xtl="10" ytl="5" xbr="30" ybr="15"/>'
        '<polygon label="cat" points="0,0;50,0;50,25"/>'
        '<points label="cat" points="10,10;20,20" occluded="0"/></image></annotations>'
    )
    token = stage(store.dir(project.id), [("a.xml", io.BytesIO(xml.encode()))])
    summary = apply(store, project.id, manifest, token, "import")
    saved = load_annotations(store.dir(project.id))
    assert summary["task"] == "detection" and summary["labels_dropped"] == {}
    labels = saved.images[manifest.all()[0].id]
    assert len(labels) == 1 and not labels[0].polygons and not labels[0].keypoints


def test_a_yolo_import_creates_only_the_classes_that_have_annotations(tmp_path):
    store, project, manifest = make_project(tmp_path, ["a.png", "b.png"], task="detection")
    names = "\n".join(f"  {i}: c{i}" for i in range(80))
    files = [
        ("data.yaml", io.BytesIO(f"names:\n{names}\n".encode())),
        ("labels/a.txt", io.BytesIO(b"3 0.5 0.5 0.2 0.2\n7 0.4 0.4 0.2 0.2\n")),
    ]
    summary = apply(store, project.id, manifest, stage(store.dir(project.id), files), "import")
    assert store.get(project.id).classes == ["c3", "c7"]  # not all 80 (#1679)
    assert summary["classes_added"] == ["c3", "c7"]
    assert summary["class_map"] == [{"id": 3, "class": "c3"}, {"id": 7, "class": "c7"}]


def _suggested_a_and_b(proj):
    store, project, manifest = proj
    ids = {r.name: r.id for r in manifest.all()}
    old = {
        ids["a.png"]: [Label("cat", bbox=[0, 0, 0.5, 0.5], score=0.9, model="m1")],  # what the file says
        ids["b.png"]: [Label("dog", bbox=[0.5, 0.5, 0.2, 0.2], score=0.8, model="m1")],
    }
    save_annotations(store.dir(project.id), AnnotationSet(Task.DETECTION, ["cat", "dog"], old, {}))
    return ids


@pytest.mark.parametrize("mode", ["merge", "add"])
def test_a_suggestion_does_not_take_the_place_of_a_label_of_the_file(proj, mode):
    """#1806: "Complete" kept the images with only suggestions and "Add" compared the file with them."""
    ids = _suggested_a_and_b(proj)
    store, project, manifest = proj
    token = stage(store.dir(project.id), [coco_file("det")])
    summary = apply(store, project.id, manifest, token, "import", mode=mode)
    assert summary["images_added"] == 2 and summary["labels_imported"] == 2
    final = load_annotations(store.dir(project.id)).images
    assert final[ids["a.png"]] == [Label("cat", bbox=[0, 0, 0.5, 0.5])]  # the repeated suggestion goes
    assert [(lb.label, lb.model) for lb in final[ids["b.png"]]] == [("cat", None), ("dog", "m1")]


def _nameless_yolo():
    """YOLO labels without data.yaml: the classes come as ``class_0``, ``class_1`` (#2155)."""
    return [
        ("labels/a.txt", io.BytesIO(b"0 0.5 0.5 0.2 0.2\n1 0.3 0.3 0.2 0.2\n")),
        ("labels/b.txt", io.BytesIO(b"0 0.4 0.4 0.2 0.2\n")),
    ]


def _person_project(tmp_path):
    return make_project(tmp_path, ["a.png", "b.png"], task="detection", classes=["person"])


def test_a_class_of_the_file_mapped_to_one_of_the_project_takes_its_labels(tmp_path):
    """#2155: ``class_0`` of a YOLO without names was always created as a new class."""
    store, project, manifest = _person_project(tmp_path)
    token = stage(store.dir(project.id), _nameless_yolo())
    chosen = {"CLASS_0": "Person", "class_1": ""}  # case does not matter; empty: a new class
    summary = apply(store, project.id, manifest, token, "import", classes=chosen)
    assert store.get(project.id).classes == ["person", "class_1"]  # class_0 is not created, class_1 is
    assert summary["classes_added"] == ["class_1"]
    saved = load_annotations(store.dir(project.id))
    names = sorted(lb.label for items in saved.images.values() for lb in items)  # type: ignore[union-attr]
    assert names == ["class_1", "person", "person"]


def test_without_a_mapping_the_classes_of_the_file_stay_new(tmp_path):
    store, project, manifest = _person_project(tmp_path)
    apply(store, project.id, manifest, stage(store.dir(project.id), _nameless_yolo()), "import")
    assert store.get(project.id).classes == ["person", "class_0", "class_1"]


def test_the_previews_and_the_add_mode_count_the_labels_under_the_mapped_class(tmp_path):
    """A box of ``class_0`` the image already has as ``person`` is the same box once mapped."""
    store, project, manifest = _person_project(tmp_path)
    first = next(r.id for r in manifest.all() if r.name == "a.png")
    box = Label("person", bbox=[0.4, 0.4, 0.2, 0.2])
    save_annotations(store.dir(project.id), AnnotationSet(Task.DETECTION, ["person"], {first: [box]}, {}))
    token = stage(store.dir(project.id), _nameless_yolo())
    chosen = {"class_0": "person", "class_1": "person"}
    assert mapped_previews(store, project.id, manifest, token, {})["addition"]["objects_added"] == 3
    mapped = mapped_previews(store, project.id, manifest, token, {}, chosen)
    assert mapped["addition"] == {"objects_added": 2, "objects_skipped": 1, "objects_repeated": 0}
    summary = apply(store, project.id, manifest, token, "import", mode="add", classes=chosen)
    assert summary["labels_imported"] == 2 and summary["classes_added"] == []
    assert store.get(project.id).classes == ["person"]


def test_the_class_map_of_the_summary_names_the_mapped_class(tmp_path):
    store, project, manifest = make_project(tmp_path, ["a.png", "b.png"], task="detection", classes=["fruit"])
    token = stage(store.dir(project.id), _ordered_yolo())
    chosen = {"apple": "fruit", "mango": "fruit"}
    summary = apply(store, project.id, manifest, token, "import", classes=chosen)
    assert store.get(project.id).classes == ["fruit", "zebra"]
    assert summary["class_map"] == [
        {"id": 0, "class": "zebra"},
        {"id": 1, "class": "fruit"},
        {"id": 2, "class": "fruit"},
    ]


@pytest.mark.parametrize("call", ["apply", "previews"])
def test_a_class_mapped_to_one_the_project_does_not_have_is_refused(tmp_path, call):
    store, project, manifest = _person_project(tmp_path)
    token = stage(store.dir(project.id), _nameless_yolo())
    with pytest.raises(CodedError) as err:
        if call == "apply":
            apply(store, project.id, manifest, token, "import", classes={"class_0": "car"})
        else:
            mapped_previews(store, project.id, manifest, token, {}, {"class_0": "car"})
    assert err.value.code == "class_map_unknown"
    assert load_annotations_readonly(store.dir(project.id)) is None  # nothing written
    assert store.get(project.id).classes == ["person"]
