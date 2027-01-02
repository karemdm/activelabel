"""Exporting a dataset version: the zip layout, the refusals and the round trip (export, then import)."""

import json
import os
import zipfile
from dataclasses import replace
from functools import partialmethod
from pathlib import Path
from typing import Any
from xml.etree import ElementTree as ET

import pytest
import yaml
from ann_helpers import make_manifest
from dataset_cases import build, plan
from raisers import Raises
from sample_images import make_image

from activelabel.annotations import VideoTarget, detect_format
from activelabel.annotations.parsing import parse
from activelabel.annotations.tracks import CVAT_ID_MAX
from activelabel.core.errors import CodedError
from activelabel.core.storage import write_json
from activelabel.datasets.plan import DRIFT
from activelabel.datasets.store import DatasetNotFound, DatasetStore
from activelabel.exporting import version
from activelabel.exporting.masks import label_mask
from activelabel.exporting.version import (
    check_export,
    clear_exports,
    drop_old_exports,
    export_version,
    exports_dir,
    groups_of,
)
from activelabel.images.manifest import ImageRecord
from activelabel.labels.model import AnnotationSet, Label, save_annotations
from activelabel.labels.tasks import Task

CLASSES = ["gato preto", "cão"]  # an accent and a space: names must survive the trip


def _version(
    project_dir: Path, task: str, parts: dict[str, list[str]], labels: dict[str, list[Label]], **extra: Any
):
    data = {
        "version": 1,
        "type": task,
        "classes": CLASSES,
        "parts": {"train": [], "val": [], "test": [], **parts},
        "folds": None,
        "labels": {i: [lb.as_dict() for lb in items] for i, items in labels.items() if items},
        **extra,
    }
    write_json(project_dir / "datasets" / "v1.json", data)


def _setup(tmp_path: Path, names: list[str]):
    project_dir = tmp_path / "p"
    manifest = make_manifest(project_dir, names, size=(64, 48))
    return project_dir, manifest, [r.id for r in manifest.all()]


def _extract(archive: Path, where: Path) -> list[Path]:
    with zipfile.ZipFile(archive) as zf:
        zf.extractall(where)
    return sorted(p for p in where.rglob("*") if p.is_file())


def _names(archive: Path) -> list[str]:
    with zipfile.ZipFile(archive) as zf:
        return zf.namelist()


def _flat(value: Any) -> list[float] | None:
    if value is None:
        return None
    return [n for item in value for n in (_flat(item) if isinstance(item, list) else [item])]


def _same(got: list[Label], want: list[Label]) -> None:
    assert [lb.label for lb in got] == [lb.label for lb in want]
    for a, b in zip(got, want, strict=True):
        for field in ("bbox", "polygons", "keypoints"):
            assert _flat(getattr(a, field)) == pytest.approx(_flat(getattr(b, field)), abs=2e-6), field


def _reimport(archive: Path, fmt: str, where: Path, manifest) -> dict[str, list[Label]]:
    files = [p for p in _extract(archive, where) if p.suffix in {".txt", ".yaml", ".json"}]
    result = parse(files, fmt, manifest.active())
    assert not [p for p in result.problems if p.level == "error"], result.problems
    return result.labels


DETECTION = [Label("cão", bbox=[0.1, 0.2, 0.3, 0.4]), Label("gato preto", bbox=[0.5, 0.5, 0.25, 0.4])]
SEGMENTATION = [
    Label("cão", bbox=[0.1, 0.1, 0.5, 0.6], polygons=[[[0.1, 0.1], [0.6, 0.1], [0.6, 0.7], [0.1, 0.5]]])
]
KEYPOINTS = [
    Label("gato preto", bbox=[0.1, 0.1, 0.6, 0.7], keypoints=[[0.2, 0.2, 2], [0.5, 0.6, 1], [0.3, 0.3, 2]])
]
SHAPES = {"detection": DETECTION, "segmentation": SEGMENTATION, "keypoints": KEYPOINTS}


@pytest.mark.parametrize("fmt", ["yolo", "coco"])
@pytest.mark.parametrize("task", ["detection", "segmentation", "keypoints"])
def test_round_trip_gives_the_same_annotations(tmp_path, fmt, task):
    names = ["a b.png", "sub dir/cão.png", "c.png", "d.png", "e.png"]
    project_dir, manifest, ids = _setup(tmp_path, names)
    labels = {ids[0]: SHAPES[task], ids[1]: SHAPES[task][:1], ids[2]: SHAPES[task], ids[3]: SHAPES[task]}
    _version(
        project_dir, task, {"train": ids[:2], "val": [ids[2]], "test": [ids[3], ids[4]]}, labels
    )  # e: background
    archive = tmp_path / "out.zip"

    summary = export_version(project_dir, 1, fmt, archive)

    assert summary["images"] == 5 and summary["groups"] == {"train": 2, "val": 1, "test": 2}
    got = _reimport(archive, fmt, tmp_path / "x", manifest)
    for image_id in ids[:4]:
        _same(got[image_id], labels[image_id])
    assert got.get(ids[4], []) == []  # the background image has no objects
    assert "images/train/sub dir/cão.png" in _names(archive)


def test_segmentation_with_two_rings_stays_one_yolo_object(tmp_path):
    """#880: the rings of an object in two parts are joined into one YOLO line."""
    project_dir, manifest, ids = _setup(tmp_path, ["a.png"])
    left, right = [[0.1, 0.1], [0.4, 0.1], [0.4, 0.4]], [[0.6, 0.6], [0.9, 0.6], [0.9, 0.9]]
    _version(project_dir, "segmentation", {"train": ids}, {ids[0]: [Label("cão", polygons=[left, right])]})
    archive = tmp_path / "out.zip"
    export_version(project_dir, 1, "yolo", archive)
    (back,) = _reimport(archive, "yolo", tmp_path / "x", manifest)[ids[0]]
    assert back.label == "cão" and back.bbox == pytest.approx([0.1, 0.1, 0.8, 0.8])


def test_yolo_layout_and_data_yaml(tmp_path):
    project_dir, _, ids = _setup(tmp_path, ["a.png", "b.png", "c.png"])
    _version(
        project_dir, "detection", {"train": ids[:1], "val": ids[1:2], "test": ids[2:]}, {ids[0]: DETECTION}
    )
    archive = tmp_path / "out.zip"
    export_version(project_dir, 1, "yolo", archive)
    assert sorted(_names(archive)) == sorted(
        ["data.yaml"]
        + [f"images/{g}/{n}.png" for g, n in (("train", "a"), ("val", "b"), ("test", "c"))]
        + [f"labels/{g}/{n}.txt" for g, n in (("train", "a"), ("val", "b"), ("test", "c"))]
    )
    with zipfile.ZipFile(archive) as zf:
        data = yaml.safe_load(zf.read("data.yaml"))
        assert zf.read("labels/val/b.txt") == b""
    assert data["train"] == "images/train" and data["val"] == "images/val" and data["test"] == "images/test"
    assert data["names"] == {0: "gato preto", 1: "cão"}


def test_empty_parts_are_not_exported(tmp_path):
    project_dir, _, ids = _setup(tmp_path, ["a.png", "b.png"])
    _version(project_dir, "detection", {"train": ids}, {ids[0]: DETECTION})
    archive = tmp_path / "out.zip"
    export_version(project_dir, 1, "yolo", archive)
    with zipfile.ZipFile(archive) as zf:
        assert set(yaml.safe_load(zf.read("data.yaml"))) == {"path", "train", "names"}


def test_kfold_has_a_group_per_fold_and_a_data_yaml_per_fold(tmp_path):
    project_dir, manifest, ids = _setup(tmp_path, ["a.png", "b.png", "c.png", "d.png"])
    labels = {i: DETECTION for i in ids}
    _version(project_dir, "detection", {"test": ids[3:]}, labels, folds=[ids[:1], ids[1:2], ids[2:3]])
    assert list(groups_of(json.loads((project_dir / "datasets" / "v1.json").read_text()))) == [
        "fold_1",
        "fold_2",
        "fold_3",
        "test",
    ]
    archive = tmp_path / "out.zip"
    export_version(project_dir, 1, "yolo", archive)
    with zipfile.ZipFile(archive) as zf:
        second = yaml.safe_load(zf.read("data_fold_2.yaml"))
    assert second["train"] == ["images/fold_1", "images/fold_3"]
    assert second["val"] == "images/fold_2" and second["test"] == "images/test"
    got = _reimport(archive, "yolo", tmp_path / "x", manifest)
    assert set(got) == set(ids)
    coco = tmp_path / "coco.zip"
    export_version(project_dir, 1, "coco", coco)
    assert {n for n in _names(coco) if n.endswith(".json")} == {
        f"annotations/instances_{g}.json" for g in ("fold_1", "fold_2", "fold_3", "test")
    }


def test_classification_is_a_folder_per_class_and_round_trips(tmp_path):
    names = [
        "x/a.png",
        "y/a.png",
        "c.png",
        "d.png",
    ]  # two images called a.png: they sit in different class folders
    project_dir, manifest, ids = _setup(tmp_path, names)
    labels = {
        ids[0]: [Label("cão")],
        ids[1]: [Label("gato preto")],
        ids[2]: [Label("cão")],
        ids[3]: [Label("cão")],
    }
    _version(project_dir, "classification", {"train": ids[:3], "val": ids[3:]}, labels)
    archive = tmp_path / "out.zip"
    export_version(project_dir, 1, "yolo", archive)
    entries = sorted(_names(archive))
    assert entries == ["train/cão/a.png", "train/cão/c.png", "train/gato preto/a.png", "val/cão/d.png"]
    records = [ImageRecord(n, n, "x", 64, 48, 1, "t") for n in entries]
    result = parse([], "folders", records)
    assert {r: [lb.label for lb in v] for r, v in result.labels.items()} == {
        "train/cão/a.png": ["cão"],
        "train/cão/c.png": ["cão"],
        "train/gato preto/a.png": ["gato preto"],
        "val/cão/d.png": ["cão"],
    }


def test_names_that_collide_or_are_unsafe_are_kept_apart(tmp_path):
    names = ["a.png", "A.PNG", "bad:name?.png", "../up.png"]
    project_dir, _, ids = _setup(tmp_path, names)
    _version(project_dir, "detection", {"train": ids}, {i: DETECTION for i in ids})
    archive = tmp_path / "out.zip"
    export_version(project_dir, 1, "coco", archive)
    entries = [n for n in _names(archive) if n.startswith("images/")]
    assert len({n.lower() for n in entries}) == 4
    assert "images/train/bad_name_.png" in entries and "images/train/up.png" in entries


def test_labels_only_has_no_images_and_does_not_need_them(tmp_path):
    project_dir, manifest, ids = _setup(tmp_path, ["a.png"])
    _version(project_dir, "detection", {"train": ids}, {ids[0]: DETECTION})
    (project_dir / manifest.get(ids[0]).file).unlink()
    archive = tmp_path / "out.zip"
    summary = export_version(project_dir, 1, "yolo", archive, with_images=False)
    assert summary["size_bytes"] == 0 and sorted(_names(archive)) == ["data.yaml", "labels/train/a.txt"]


def test_check_reports_groups_and_size(tmp_path):
    project_dir, _, ids = _setup(tmp_path, ["a.png", "b.png"])
    _version(project_dir, "detection", {"train": ids[:1], "test": ids[1:]}, {ids[0]: DETECTION})
    got = check_export(project_dir, 1, "coco")
    assert got == {
        "format": "coco",
        "type": "detection",
        "images": 2,
        "groups": {"train": 1, "test": 1},
        "size_bytes": 2,
    }


def test_the_check_counts_without_converting_the_labels_of_the_version(tmp_path, monkeypatch):
    """#3244: the check read the whole version and converted its 100,000 boxes only to count the images."""
    project_dir, manifest, ids = _setup(tmp_path, ["a.png", "b.png"])
    _version(project_dir, "detection", {"train": ids[:1], "test": ids[1:]}, {ids[0]: DETECTION})
    check_export(project_dir, 1, "yolo")  # the digest of the version is made once
    monkeypatch.setattr(Label, "from_dict", Raises(AssertionError("a label converted")))
    assert check_export(project_dir, 1, "yolo")["groups"] == {"train": 1, "test": 1}
    (project_dir / manifest.get(ids[1]).file).unlink()  # still refused once an image file is gone
    with pytest.raises(CodedError) as caught:
        check_export(project_dir, 1, "yolo")
    assert caught.value.code == "export_images_missing"
    with pytest.raises(DatasetNotFound):
        check_export(project_dir, 2, "yolo")


@pytest.mark.parametrize("fmt", ["yolo", "coco"])
def test_a_polygon_with_holes_round_trips_with_the_same_pixels(tmp_path, fmt):
    """#2385: export then import keeps the hole (COCO as a run-length, YOLO as one bridged ring)."""
    project_dir, manifest, ids = _setup(tmp_path, ["a.png"])
    square = [[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]]
    holed = Label("cão", polygons=[square], holes=[[[0.4, 0.4], [0.6, 0.4], [0.6, 0.6], [0.4, 0.6]]])
    _version(project_dir, "segmentation", {"train": ids}, {ids[0]: [holed]})
    archive = tmp_path / "out.zip"
    assert "holes_lost" not in export_version(project_dir, 1, fmt, archive)
    (back,) = _reimport(archive, fmt, tmp_path / "x", manifest)[ids[0]]
    want = label_mask(holed, 64, 48)
    assert back.label == "cão" and not want[24, 32] and want.sum() > 0
    assert (label_mask(back, 64, 48) == want).all()


REGRESSION = {"idade": 34.5, "altura m": 1e-05}


def test_regression_as_csv_round_trips_with_the_split_and_the_images(tmp_path):
    """#962: the manifest names each image, its part and its values; importing it gives the same values."""
    names = ["a b.png", "sub dir/cão.png", "x/c.png", "y/c.png"]  # two c.png in one part: kept apart
    project_dir, manifest, ids = _setup(tmp_path, names)
    labels = {
        ids[0]: [Label(t, value=v) for t, v in REGRESSION.items()],
        ids[1]: [Label("idade", value=3.0)],  # no value of the other target: an empty cell
        ids[2]: [Label("altura m", value=-2.25)],
    }
    _version(
        project_dir,
        "regression",
        {"train": ids[:1], "val": ids[1:2], "test": ids[2:]},
        labels,
        classes=list(REGRESSION),
    )
    archive = tmp_path / "out.zip"

    summary = export_version(project_dir, 1, "csv", archive)

    assert summary["format"] == "csv" and summary["groups"] == {"train": 1, "val": 1, "test": 2}
    text = zipfile.ZipFile(archive).read("manifest.csv").decode()
    assert text.splitlines() == [
        "image,split,idade,altura m",
        "a b.png,train,34.5,1e-05",
        "sub dir/cão.png,val,3.0,",
        "x/c.png,test,,-2.25",
        "y/c.png,test,,",
    ]
    assert {"images/train/a b.png", "images/val/sub dir/cão.png", "images/test/y/c.png"} <= set(
        _names(archive)
    )
    files = [p for p in _extract(archive, tmp_path / "x") if p.suffix == ".csv"]
    result = parse(files, "regression", manifest.active())
    assert result.classes == list(REGRESSION) and not result.problems
    got = {i: {lb.label: lb.value for lb in result.labels.get(i, [])} for i in ids}
    assert got == {i: {lb.label: lb.value for lb in labels.get(i, [])} for i in ids}


def test_a_kfold_regression_manifest_names_the_folds(tmp_path):
    project_dir, _, ids = _setup(tmp_path, ["a.png", "b.png", "c.png"])
    labels = {i: [Label("idade", value=float(n))] for n, i in enumerate(ids)}
    _version(
        project_dir, "regression", {"test": ids[2:]}, labels, classes=["idade"], folds=[ids[:1], ids[1:2]]
    )
    archive = tmp_path / "out.zip"
    export_version(project_dir, 1, "csv", archive, with_images=False)
    assert _names(archive) == ["manifest.csv"]
    rows = zipfile.ZipFile(archive).read("manifest.csv").decode().splitlines()[1:]
    assert rows == ["a.png,fold_1,0.0", "b.png,fold_2,1.0", "c.png,test,2.0"]


@pytest.mark.parametrize(
    ("task", "fmt", "code"),
    [
        ("regression", "yolo", "export_regression"),
        ("regression", "coco", "export_regression"),
        ("detection", "csv", "export_csv_regression"),
        ("classification", "csv", "export_csv_regression"),
        ("classification", "coco", "export_coco_classification"),
        ("detection", "voc", "export_format_invalid"),
    ],
)
def test_a_format_that_cannot_hold_the_task_is_refused(tmp_path, task, fmt, code):
    project_dir, _, ids = _setup(tmp_path, ["a.png"])
    _version(project_dir, task, {"train": ids}, {ids[0]: [Label("cão")]})
    for call in (
        lambda: check_export(project_dir, 1, fmt),
        lambda: export_version(project_dir, 1, fmt, tmp_path / "o.zip"),
    ):
        with pytest.raises(CodedError) as caught:
            call()
        assert caught.value.code == code
    assert not (tmp_path / "o.zip").exists()


@pytest.mark.parametrize("task", list(Task))
def test_the_server_exports_exactly_the_formats_the_task_offers(tmp_path, task):
    project_dir, _, ids = _setup(tmp_path, ["a.png"])
    _version(project_dir, task.value, {"train": ids}, {ids[0]: [Label("cão")]})
    for fmt in version.FORMATS:
        try:
            check_export(project_dir, 1, fmt)
        except CodedError:
            accepted = False
        else:
            accepted = True
        assert accepted == (fmt in task.capabilities.export_formats), fmt


def test_an_empty_version_is_refused(tmp_path):
    project_dir, _, _ = _setup(tmp_path, ["a.png"])
    _version(project_dir, "detection", {}, {})
    with pytest.raises(CodedError) as caught:
        check_export(project_dir, 1, "yolo")
    assert caught.value.code == "export_empty"


def test_images_gone_from_the_project_are_refused_and_counted(tmp_path):
    project_dir, manifest, ids = _setup(tmp_path, ["a.png", "b.png"])
    _version(project_dir, "detection", {"train": ids}, {i: DETECTION for i in ids})
    (project_dir / manifest.get(ids[1]).file).unlink()
    with pytest.raises(CodedError) as caught:
        check_export(project_dir, 1, "yolo")
    assert caught.value.code == "export_images_missing" and caught.value.params == {"count": 1}
    manifest.delete([ids[0]])
    with pytest.raises(CodedError) as again:
        check_export(project_dir, 1, "yolo", with_images=False)
    assert again.value.params == {"count": 1}  # the deleted record is gone; the file check is for images only


def _write_failing_on_b(self, real, filename, arcname=None, *args, **kwargs):
    """``ZipFile.write`` that fails with a full disk on ``b.png``."""
    if str(arcname).endswith("b.png"):
        raise OSError("disk full")
    return real(self, filename, arcname, *args, **kwargs)


def test_an_error_while_writing_leaves_no_partial_zip(tmp_path, monkeypatch):
    project_dir, _, ids = _setup(tmp_path, ["a.png", "b.png"])
    _version(project_dir, "detection", {"train": ids}, {i: DETECTION for i in ids})
    fail_on_second = partialmethod(_write_failing_on_b, zipfile.ZipFile.write)
    monkeypatch.setattr(version.zipfile.ZipFile, "write", fail_on_second)
    with pytest.raises(OSError, match="disk full"):
        export_version(project_dir, 1, "yolo", tmp_path / "o.zip")
    assert not (tmp_path / "o.zip").exists()


def test_the_exports_folder_is_in_the_workspace_and_cleared(tmp_path):
    folder = exports_dir(tmp_path)
    assert folder == tmp_path / "tmp" / "exports" and folder.is_dir()
    (folder / "old.zip").write_bytes(b"zip")
    clear_exports(tmp_path)
    assert not folder.exists()
    clear_exports(tmp_path)  # nothing to clear is fine


def test_progress_counts_the_images_written(tmp_path):
    project_dir, _, ids = _setup(tmp_path, ["a.png", "b.png", "c.png"])
    _version(project_dir, "detection", {"train": ids}, {i: DETECTION for i in ids})
    seen: list[tuple[int, int]] = []
    export_version(project_dir, 1, "yolo", tmp_path / "o.zip", progress=lambda d, t: seen.append((d, t)))
    assert seen == [(0, 3), (1, 3), (2, 3), (3, 3)]
    seen.clear()
    export_version(project_dir, 1, "coco", tmp_path / "l.zip", False, lambda d, t: seen.append((d, t)))
    assert seen == [(0, 0)]  # labels only: nothing to count


def _stop_after_first(done, total):
    """A progress callback that interrupts the export once one image is written."""
    if done == 1:
        raise KeyboardInterrupt


def test_a_progress_that_raises_stops_the_export_and_removes_the_zip(tmp_path):
    project_dir, _, ids = _setup(tmp_path, ["a.png", "b.png"])
    _version(project_dir, "detection", {"train": ids}, {i: DETECTION for i in ids})

    with pytest.raises(KeyboardInterrupt):
        export_version(project_dir, 1, "yolo", tmp_path / "o.zip", progress=_stop_after_first)
    assert not (tmp_path / "o.zip").exists()


def test_only_old_exports_are_dropped(tmp_path):
    folder = exports_dir(tmp_path)
    old, new = folder / "old.zip", folder / "new.zip"
    old.write_bytes(b"zip")
    new.write_bytes(b"zip")
    os.utime(old, (0, 0))
    drop_old_exports(tmp_path)
    assert not old.exists() and new.exists()


EYES = {
    "names": ["nose", "left_eye", "right_eye"],
    "flip_pairs": [[1, 2]],
    "skeleton": [[0, 1], [0, 2]],
}


def _pose_export(tmp_path, fmt, schema):
    project_dir, manifest, ids = _setup(tmp_path, ["a.png"])
    extra = {} if schema is None else {"keypoints": schema}
    _version(project_dir, "keypoints", {"train": ids}, {ids[0]: KEYPOINTS}, **extra)
    archive = tmp_path / "out.zip"
    export_version(project_dir, 1, fmt, archive)
    return archive, manifest


def test_a_pose_export_writes_the_names_skeleton_and_flip_idx_and_they_read_back(tmp_path):
    archive, manifest = _pose_export(tmp_path, "coco", EYES)
    with zipfile.ZipFile(archive) as zf:
        category = json.loads(zf.read("annotations/instances_train.json"))["categories"][0]
    assert category["keypoints"] == EYES["names"] and category["skeleton"] == [[1, 2], [1, 3]]
    files = [p for p in _extract(archive, tmp_path / "x") if p.suffix == ".json"]
    result = parse(files, "coco", manifest.active())
    assert result.keypoint_names == EYES["names"] and result.keypoint_skeleton == EYES["skeleton"]

    archive, manifest = _pose_export(tmp_path / "y", "yolo", EYES)
    with zipfile.ZipFile(archive) as zf:
        data = yaml.safe_load(zf.read("data.yaml"))
    assert data["kpt_shape"] == [3, 3] and data["flip_idx"] == [0, 2, 1]
    files = [p for p in _extract(archive, tmp_path / "z") if p.suffix in {".yaml", ".txt"}]
    assert parse(files, "yolo", manifest.active()).keypoint_flip_pairs == [[1, 2]]


def test_a_version_made_before_the_schema_exports_as_it_always_did(tmp_path):
    archive, _ = _pose_export(tmp_path, "coco", None)
    with zipfile.ZipFile(archive) as zf:
        category = json.loads(zf.read("annotations/instances_train.json"))["categories"][0]
    assert category["keypoints"] == ["kp1", "kp2", "kp3"] and category["skeleton"] == []
    archive, _ = _pose_export(tmp_path / "y", "yolo", None)
    with zipfile.ZipFile(archive) as zf:
        assert "flip_idx" not in yaml.safe_load(zf.read("data.yaml"))


def test_a_version_with_attributes_writes_them_in_the_coco_file_and_they_read_back(tmp_path):
    project_dir, manifest, ids = _setup(tmp_path, ["a.png"])
    attributes = [
        {"name": "color", "type": "choice", "options": ["red", "blue"], "default": "red", "classes": []}
    ]
    labels = [
        Label("cão", bbox=[0.1, 0.2, 0.3, 0.4], attributes={"color": "blue"}),
        Label("gato preto", bbox=[0.5, 0.5, 0.2, 0.2]),
    ]
    _version(project_dir, "detection", {"train": ids}, {ids[0]: labels}, attributes=attributes)
    archive = tmp_path / "out.zip"
    export_version(project_dir, 1, "coco", archive)
    with zipfile.ZipFile(archive) as zf:
        annotations = json.loads(zf.read("annotations/instances_train.json"))["annotations"]
    assert [a["attributes"] for a in annotations] == [{"color": "blue"}, {"color": "red"}]
    files = [p for p in _extract(archive, tmp_path / "x") if p.suffix == ".json"]
    result = parse(files, "coco", manifest.active())
    assert [lb.attributes for lb in result.labels[ids[0]]] == [{"color": "blue"}, {"color": "red"}]
    assert result.attributes[0]["name"] == "color"


def test_a_version_made_before_attributes_exports_without_them(tmp_path):
    project_dir, _, ids = _setup(tmp_path, ["a.png"])
    _version(project_dir, "detection", {"train": ids}, {ids[0]: DETECTION})
    archive = tmp_path / "out.zip"
    export_version(project_dir, 1, "coco", archive)
    with zipfile.ZipFile(archive) as zf:
        annotations = json.loads(zf.read("annotations/instances_train.json"))["annotations"]
    assert all("attributes" not in a for a in annotations)


def _ultralytics_label_path(image: str) -> str:
    """The label path Ultralytics derives from an image path (``img2label_paths``: the last ``/images/``)."""
    head, _, tail = f"/{image}".rpartition("/images/")
    return f"{head}/labels/{tail}".lstrip("/").rsplit(".", 1)[0] + ".txt"


@pytest.mark.parametrize("fmt", ["yolo", "coco"])
def test_images_and_labels_folders_of_the_name_are_left_out_so_ultralytics_finds_the_labels(tmp_path, fmt):
    names = ["images/train/a.png", "Images/b.png", "labels/x/c.png", "d.png", "images/d.png"]
    project_dir, _, ids = _setup(tmp_path, names)
    _version(project_dir, "detection", {"train": ids}, {i: DETECTION for i in ids})
    archive = tmp_path / "out.zip"
    export_version(project_dir, 1, fmt, archive)
    entries = _names(archive)
    images = sorted(n for n in entries if n.startswith("images/"))
    assert images[:3] == ["images/train/b.png", "images/train/d.png", "images/train/d_" + ids[4][:8] + ".png"]
    assert images[3:] == ["images/train/train/a.png", "images/train/x/c.png"]
    if fmt == "yolo":
        assert all(_ultralytics_label_path(n) in entries for n in images)


def test_the_check_lists_each_image_folder_once_instead_of_asking_for_each_file(tmp_path, monkeypatch):
    """#3140: one stat per image took about 10 s for 20,000 images, before the export and again in its job."""
    project_dir, manifest, ids = _setup(tmp_path, ["a.png", "b.png", "c.png"])
    _version(project_dir, "detection", {"train": ids}, {})
    (project_dir / manifest.get(ids[2]).file).unlink()
    folder_now = project_dir / manifest.get(ids[1]).file
    folder_now.unlink()
    folder_now.mkdir()  # a folder with the file's name is not the file
    monkeypatch.setattr(Path, "is_file", Raises(AssertionError("a stat per image")))
    with pytest.raises(CodedError) as caught:
        check_export(project_dir, 1, "yolo")
    assert caught.value.code == "export_images_missing" and caught.value.params == {"count": 2}


@pytest.mark.parametrize("videos", ["whole", "auto"])
def test_4284_an_export_keeps_every_video_whole_and_the_real_shares_of_its_version(tmp_path, videos):
    spec = {f"v{v:02d}f{k}": [["a", "b", "c"][v % 3]] for v in range(20) for k in range(3)}
    pdir, project = build(tmp_path, spec, videos={i: i.split("f")[0] for i in spec}, fps=1)
    asked = {"train": 70, "val": 20, "test": 10}
    made = DatasetStore(pdir).create(plan(pdir, project, videos=videos, split=asked))
    archive = tmp_path / "out.zip"
    export_version(pdir, made["version"], "yolo", archive, with_images=False)
    groups: dict[str, set[str]] = {}
    sizes = dict.fromkeys(made["sizes"], 0)
    for name in _names(archive):
        if name.startswith("labels/"):
            _, group, file = name.split("/")
            groups.setdefault(file.split("f")[0], set()).add(group)
            sizes[group] += 1
    assert len(groups) == 20 and all(len(parts) == 1 for parts in groups.values())  # no video in two parts
    assert sizes == made["sizes"]  # the export is the split of the version, the shares it shows
    assert all(abs(100 * sizes[part] / 60 - asked[part]) <= DRIFT for part in asked)  # else a warning says so


# -- MOT and CVAT for video 1.1 (#4468) ---------------------------------------------------------------------
VIDEO_FRAMES = [10, 20, 30, 40]  # a task that takes one frame every 10 of the video
VIDEO_LABELS = {
    10: [Label("cão", bbox=[0.1, 0.2, 0.3, 0.4], track=7), Label("gato preto", bbox=[0.5, 0.5, 0.25, 0.4])],
    20: [
        Label("cão", bbox=[0.1, 0.2, 0.3, 0.4], track=7, interpolated=True),  # held by CVAT up to 30 (#4608)
        Label("gato preto", bbox=[0.6, 0.1, 0.2, 0.3], track=8),
    ],
    40: [Label("cão", bbox=[0.2, 0.25, 0.3, 0.4], track=7)],
}


def _video_project(tmp_path: Path, boxes: dict[int, list[Label]] = VIDEO_LABELS) -> tuple[Path, VideoTarget]:
    """A project with four frames of ``clip.mp4`` in a version (frame 30 without boxes) and a still image."""
    project_dir, manifest, ids = _setup(tmp_path, ["still.png"])
    frames = {}
    for n in VIDEO_FRAMES:
        record = ImageRecord(
            f"frame{n:04d}",
            f"clip/frame_{n:06d}.jpg",
            f"images/frame{n}.png",
            64,
            48,
            1,
            "t",
            video="vid1",
            frame=n,
        )
        make_image(project_dir / record.file, size=(64, 48), seed=n, fmt="PNG")
        frames[n] = record
    manifest.add(list(frames.values()))
    write_json(
        project_dir / "videos.json",
        [
            {
                "id": "vid1",
                "name": "clip.mp4",
                "fps": 25.0,
                "frames": 50,
                "duration": 2.0,
                "width": 64,
                "height": 48,
                "size_bytes": 1,
            }
        ],
    )
    labels = {frames[n].id: boxes.get(n, []) for n in VIDEO_FRAMES}
    _version(
        project_dir,
        "detection",
        {"train": [*ids, frames[10].id, frames[30].id], "val": [frames[20].id, frames[40].id]},
        labels,
    )
    return project_dir, VideoTarget(1, "vid1", "clip.mp4", 64, 48, 10, 40, 10, frames)


@pytest.mark.parametrize(
    ("fmt", "imported", "files"),
    [
        ("mot", "mot", ["clip/gt/gt.txt", "clip/gt/labels.txt", "clip/seqinfo.ini"]),
        ("cvat_video", "cvatvideo", ["clip/annotations.xml"]),
    ],
)
def test_the_tracks_of_a_video_come_back_when_the_export_is_imported(tmp_path, fmt, imported, files):
    project_dir, target = _video_project(tmp_path)
    archive = tmp_path / "out.zip"
    summary = export_version(project_dir, 1, fmt, archive)
    assert summary["images"] == 4 and summary["groups"] == {"clip": 4}
    images = [n for n in _names(archive) if n not in files]
    assert sorted(set(_names(archive)) - set(images)) == files
    assert [n.rsplit("/", 1)[-1] for n in images] == [
        (f"{n + 1:06d}.png" if fmt == "mot" else f"frame_{n:06d}.png") for n in VIDEO_FRAMES
    ]
    found = [p for p in _extract(archive, tmp_path / "x") if p.suffix in {".txt", ".xml"}]
    assert detect_format(found, Task.DETECTION) == imported
    result = parse(found, imported, target.images(), target)
    assert not [p for p in result.problems if p.level == "error"], result.problems
    for n in VIDEO_FRAMES:
        got, want = result.labels.get(target.frames[n].id, []), VIDEO_LABELS.get(n, [])
        _same(got, want)
        assert [lb.track for lb in got] == [lb.track for lb in want], n
        filled = [lb.interpolated for lb in want] if fmt == "cvat_video" else [None] * len(want)
        assert [lb.interpolated for lb in got] == filled, n  # MOT cannot mark them
    assert check_export(project_dir, 1, fmt) == summary


def test_4495_boxes_filled_between_keyframes_of_a_split_are_exported_as_annotations(tmp_path):
    """A version made by the split keeps the filled boxes: keyframe="0" in CVAT for video, normal in MOT."""
    frames = [f"f{k}" for k in range(5)]
    pdir, project = build(tmp_path, dict.fromkeys(frames, ["a"]), videos=dict.fromkeys(frames, "v1"), fps=1)
    clip = {"id": "v1", "name": "clip.mp4", "fps": 1.0, "frames": 5, "duration": 5.0}
    write_json(pdir / "videos.json", [clip | {"width": 8, "height": 8, "size_bytes": 1}])
    box = [0.1, 0.1, 0.4, 0.4]
    labels = {f: [Label("a", bbox=box, track=5, interpolated=True)] for f in frames[1:4]}
    labels |= {"f0": [Label("a", bbox=box, track=5)], "f4": [Label("a", bbox=box, track=5)]}
    labels["f2"] = [*labels["f2"], Label("a", bbox=[0.2, 0.1, 0.4, 0.4], track=5)]  # the person's box wins
    save_annotations(pdir, AnnotationSet(Task.DETECTION, project.classes, labels, {}))
    whole = plan(pdir, project, videos="whole", split={"train": 100, "val": 0, "test": 0})
    made = DatasetStore(pdir).create(whole)
    assert made["sizes"]["train"] == 5
    export_version(pdir, made["version"], "cvat_video", tmp_path / "v.zip", with_images=False)
    export_version(pdir, made["version"], "mot", tmp_path / "m.zip", with_images=False)
    with zipfile.ZipFile(tmp_path / "v.zip") as zf:
        track = ET.fromstring(zf.read("clip/annotations.xml")).find("track")
    assert track is not None
    keys = [(b.get("frame"), b.get("keyframe")) for b in track.iter("box") if b.get("outside") == "0"]
    assert keys == [("0", "1"), ("1", "0"), ("2", "1"), ("3", "0"), ("4", "1")]
    with zipfile.ZipFile(tmp_path / "m.zip") as zf:
        lines = zf.read("clip/gt/gt.txt").decode().split()
    assert [line.split(",")[:2] for line in lines] == [[str(k), "5"] for k in range(1, 6)]
    assert {line.split(",")[6] for line in lines} == {"1"}


@pytest.mark.parametrize(("fmt", "imported"), [("mot", "mot"), ("cvat_video", "cvatvideo")])
def test_4498_tracks_made_in_the_annotator_come_back_with_small_ids_one_per_object(tmp_path, fmt, imported):
    local = {
        n: [replace(lb, track=None if lb.track is None else lb.track + CVAT_ID_MAX) for lb in items]
        for n, items in VIDEO_LABELS.items()
    }
    project_dir, target = _video_project(tmp_path, local)
    export_version(project_dir, 1, fmt, tmp_path / "out.zip", with_images=False)
    found = [p for p in _extract(tmp_path / "out.zip", tmp_path / "x") if p.suffix in {".txt", ".xml"}]
    result = parse(found, imported, target.images(), target)
    got = {n: result.labels.get(target.frames[n].id, []) for n in VIDEO_FRAMES}
    for n in VIDEO_FRAMES:
        _same(got[n], local.get(n, []))
    tracks = {(lb.label, lb.track) for items in got.values() for lb in items if lb.track is not None}
    assert tracks == {("cão", 1), ("gato preto", 2)}  # ids from 1, in the order the tracks first appear


def test_an_export_of_tracks_without_images_holds_only_the_track_files(tmp_path):
    project_dir, _ = _video_project(tmp_path)
    archive = tmp_path / "out.zip"
    summary = export_version(project_dir, 1, "mot", archive, with_images=False)
    assert _names(archive) == ["clip/gt/gt.txt", "clip/gt/labels.txt", "clip/seqinfo.ini"]
    assert summary["size_bytes"] == 0


@pytest.mark.parametrize(
    ("task", "code"), [("segmentation", "export_tracks_detection"), ("detection", "export_no_video")]
)
def test_tracks_need_the_frames_of_a_video_in_a_detection_version(tmp_path, task, code):
    project_dir, _, ids = _setup(tmp_path, ["a.png"])
    _version(project_dir, task, {"train": ids}, {ids[0]: DETECTION})
    for fmt in ("mot", "cvat_video"):
        with pytest.raises(CodedError) as caught:
            export_version(project_dir, 1, fmt, tmp_path / "o.zip")
        assert caught.value.code == code
    assert not (tmp_path / "o.zip").exists()
