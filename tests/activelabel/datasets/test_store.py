"""The stored dataset versions."""

import json
import os
from unittest import mock

import pytest
from dataset_cases import balanced, build, build_with, plan, video_case

from activelabel.core.storage import write_json
from activelabel.datasets import store as store_module
from activelabel.datasets.plan import fingerprint
from activelabel.datasets.store import DatasetNotFound, DatasetStore
from activelabel.exporting.tracks import TRACK_FORMATS
from activelabel.images.manifest import ImageRecord, Manifest
from activelabel.labels.model import Label, load_annotations, save_annotations
from activelabel.workspace.projects import ProjectStore


def test_store_versions_immutable_numbering_and_incomplete(tmp_path):
    pdir, project = build(tmp_path, balanced(30))
    store = DatasetStore(pdir)
    assert store.versions() == []
    first = store.create(plan(pdir, project), " first ")
    second = store.create(plan(pdir, project, seed=3))
    assert (first["version"], second["version"], first["note"]) == (1, 2, "first")
    assert [v["version"] for v in store.versions()] == [2, 1]
    stored = json.loads((pdir / "datasets" / "v1.json").read_text(encoding="utf-8"))
    assert stored["fingerprint"] and stored["options"]["seed"] == 42 and stored["type"] == "detection"
    # immutability: editing the annotations later leaves the stored copy alone
    annotations = load_annotations(pdir)
    annotations.images["i000"] = [Label("rare", bbox=[0, 0, 1, 1])]
    save_annotations(pdir, annotations)
    assert store.read(1)["labels"]["i000"][0]["label"] == "a"
    assert "labels" not in store.get(1) and sum(store.get(1)["sizes"].values()) == 30
    assert store.get(1)["export_formats"] == ["yolo", "coco"]  # the formats of its task (#1915)
    assert store.get(1)["single_class"] is False  # its YOLO export is not a folder per class
    assert store.get(1)["track_formats"] == []  # no frame of a video: no MOT nor CVAT for video (#4468)
    # numbers are never reused, even after deleting the newest
    store.delete(2)
    assert store.create(plan(pdir, project))["version"] == 3
    store.delete(1)
    assert [v["version"] for v in store.versions()] == [3]
    with pytest.raises(KeyError):
        store.get(1)
    with pytest.raises(KeyError):
        store.delete(1)
    # incomplete: an image of the version leaves the project
    assert store.get(3)["incomplete"] is False
    Manifest(pdir).delete(["i000"])
    assert store.get(3)["incomplete"] is True and store.versions()[0]["incomplete"] is True


def test_stale_counts_labels_changed_after_the_version(tmp_path):
    pdir, project = build(tmp_path, {**balanced(30), "bg": []}, tasks=None)
    store = DatasetStore(pdir)
    store.create(plan(pdir, project, background=True))
    fresh = {"changed_images": 0, "added": 0, "removed": 0, "excluded": 0, "restored": 0, "outside": 0}
    assert store.get(1)["stale"] == fresh and store.versions()[0]["stale"] == fresh
    annotations = load_annotations(pdir)
    annotations.images["i000"] = [Label("rare", bbox=[0, 0, 1, 1])]  # changed
    annotations.images["i001"].append(Label("a", bbox=[0, 0, 0.5, 0.5], score=0.9))  # a prediction: ignored
    annotations.images["bg"] = [Label("b", bbox=[0, 0, 1, 1])]  # added
    del annotations.images["i002"]  # removed
    save_annotations(pdir, annotations)
    expected = {"changed_images": 1, "added": 1, "removed": 1, "excluded": 0, "restored": 0, "outside": 0}
    assert store.versions()[0]["stale"] == expected and store.get(1)["stale"] == expected
    assert store.create(plan(pdir, project, background=True))["stale"] == fresh
    assert store.get(2)["stale"] == fresh and store.get(1)["stale"] == expected


def test_excluding_or_restoring_images_makes_a_version_stale(tmp_path):
    """Images left out or put back after a version count; a deleted image only makes it incomplete (#636)."""
    pdir, project = build(tmp_path, balanced(30), tasks=None)
    manifest = Manifest(pdir)
    manifest.set_status(["i029"], "excluded")
    store = DatasetStore(pdir)
    store.create(plan(pdir, project))
    assert store.get(1)["stale"] == {
        "changed_images": 0,
        "added": 0,
        "removed": 0,
        "excluded": 0,
        "restored": 0,
        "outside": 0,
    }
    manifest.set_status(["i000", "i001"], "excluded")
    manifest.set_status(["i029"], "active")
    manifest.delete(["i002"])
    stale = store.versions()[0]["stale"]
    assert (stale["excluded"], stale["restored"], stale["removed"]) == (2, 1, 0)
    assert store.get(1)["incomplete"] is True
    manifest.set_status(["i000", "i001"], "active")
    assert store.get(1)["stale"]["excluded"] == 0


def test_images_outside_the_version_make_it_stale(tmp_path):
    """Images left out unannotated and annotated later, or imported later, count as outside (#2944)."""
    pdir, project = build(tmp_path, {**balanced(30), "late": None}, tasks=None)
    store = DatasetStore(pdir)
    store.create(plan(pdir, project))
    assert store.get(1)["stale"]["outside"] == 0
    annotations = load_annotations(pdir)
    annotations.images["late"] = [Label("b", bbox=[0, 0, 1, 1])]
    annotations.images["i000"].append(Label("a", bbox=[0, 0, 0.5, 0.5], score=0.9))  # on a member
    save_annotations(pdir, annotations)
    assert store.get(1)["stale"]["outside"] == 1 and store.versions()[0]["stale"]["outside"] == 1
    Manifest(pdir).add([ImageRecord("new", "new.png", "images/new.png", 8, 8, 1, "t")])
    annotations = load_annotations(pdir)
    annotations.images["new"] = [Label("a", bbox=[0, 0, 1, 1], score=0.9)]  # only a prediction: not counted
    save_annotations(pdir, annotations)
    assert store.get(1)["stale"]["outside"] == 1
    annotations.images["new"] = [Label("a", bbox=[0, 0, 1, 1])]
    save_annotations(pdir, annotations)
    assert store.get(1)["stale"]["outside"] == 2
    Manifest(pdir).set_status(["late"], "excluded")
    stale = store.get(1)["stale"]
    assert (stale["outside"], stale["excluded"]) == (1, 0)
    assert store.create(plan(pdir, project))["stale"]["outside"] == 0


def test_image_ids_parts_and_folds(tmp_path):
    pdir, project = build(tmp_path, balanced())
    store = DatasetStore(pdir)
    plain = store.create(plan(pdir, project))["version"]
    assert len(store.image_ids(plain, "val")) == 20 and len(store.image_ids(plain)) == 100
    with pytest.raises(ValueError):
        store.image_ids(plain, fold=0)
    with pytest.raises(ValueError):
        store.image_ids(plain, "other")
    kf = store.create(plan(pdir, project, kfold=4, split={"train": 0, "val": 0, "test": 20}))["version"]
    assert len(store.image_ids(kf, "test")) == 20
    val, train = store.image_ids(kf, "val", 1), store.image_ids(kf, "train", 1)
    assert len(val) == 20 and len(train) == 60 and not set(val) & set(train)
    assert store.image_ids(kf, fold=1) == val
    with pytest.raises(ValueError):
        store.image_ids(kf, "train")
    with pytest.raises(ValueError):
        store.image_ids(kf, "val", 4)


def test_a_deleted_version_keeps_only_its_parts_for_the_models_trained_on_it(tmp_path):
    pdir, project = build(tmp_path, balanced())
    store = DatasetStore(pdir)
    kf = store.create(plan(pdir, project, kfold=4, split={"train": 0, "val": 0, "test": 20}))["version"]
    val, test = store.image_ids(kf, "val", 1), store.image_ids(kf, "test")
    assert store.exists(kf) and store.read_kept(kf)["parts"] == store.read(kf)["parts"]
    store.delete(kf)
    assert (
        not store.exists(kf) and store.versions() == [] and not (pdir / "datasets" / f"v{kf}.json").exists()
    )
    kept = store.read_kept(kf)
    assert kept["deleted"] and "labels" not in kept and kept["folds"]
    assert store.kept_image_ids(kf, "val", 1) == val and store.kept_image_ids(kf, "test") == test
    with pytest.raises(DatasetNotFound):
        store.read(kf)
    with pytest.raises(DatasetNotFound):
        store.image_ids(kf, "test")
    with pytest.raises(DatasetNotFound):
        store.read_kept(kf + 1)
    assert store.create(plan(pdir, project))["version"] == kf + 1  # the kept file does not take a number


def test_summary_keeps_the_video_report(tmp_path):
    pdir, project = video_case(tmp_path)
    store = DatasetStore(pdir)
    made = store.create(plan(pdir, project))
    assert made["videos"][0]["split"] and store.versions()[0]["videos"] == made["videos"]
    assert store.versions()[0]["track_formats"] == list(TRACK_FORMATS)  # what the export writes (#4468)
    assert store_module.TRACK_FORMATS == TRACK_FORMATS
    assert any(w["code"] == "video_split" for w in made["warnings"])


def test_leaks_of_a_cut_video_are_reported_in_the_preview_and_the_version(tmp_path):
    videos = dict.fromkeys(balanced(), "v1")
    pdir, project = build(tmp_path, balanced(), videos=videos, fps=1)
    Manifest(pdir).update({i: {"phash": "0" * 16} for i in videos})  # every frame looks the same
    p = plan(pdir, project, gap_seconds=0.5)
    assert any(v["split"] for v in p.videos)
    leaks = p.preview()["leaks"]
    assert leaks["pairs"] > 0 and leaks["checked"] == ["exact", "phash"]
    assert all(e["video"] and e["parts"][0] != e["parts"][1] for e in leaks["examples"])
    assert {"code": "split_leaks", "pairs": leaks["pairs"], "images": leaks["images"]} in p.warnings
    store = DatasetStore(pdir)
    summary = store.create(p)
    assert summary["leaks"] == leaks and store.get(summary["version"])["leaks"] == leaks
    whole = plan(pdir, project, videos="whole", split={"train": 100, "val": 0, "test": 0})
    assert whole.leaks["pairs"] == 0 and not [w for w in whole.warnings if w["code"] == "split_leaks"]


def test_a_version_made_before_the_leak_check_has_no_report(tmp_path):
    pdir, project = build(tmp_path, balanced(20))
    store = DatasetStore(pdir)
    number = store.create(plan(pdir, project))["version"]
    path = pdir / "datasets" / f"v{number}.json"
    data = json.loads(path.read_text(encoding="utf-8"))
    data.pop("leaks")
    write_json(path, data)
    assert store.get(number)["leaks"] is None


def _pose():
    """The labels of one image: a box with three keypoints."""
    return [Label("a", bbox=[0, 0, 0.5, 0.5], keypoints=[[0.1 * k, 0.2, 2] for k in range(3)])]


def test_a_pose_version_freezes_the_keypoint_schema_of_the_project(tmp_path):
    pdir, project = build_with(tmp_path, "keypoints", {f"p{k:02d}": _pose() for k in range(14)})
    schema = {"names": ["nose", "l", "r"], "flip_pairs": [[1, 2]], "skeleton": [[0, 1]]}
    named = ProjectStore(pdir.parent).update(
        project.id, keypoint_names=schema["names"], keypoint_flip_pairs=[[1, 2]], keypoint_skeleton=[[0, 1]]
    )
    store = DatasetStore(pdir)
    store.create(plan(pdir, named))
    ProjectStore(pdir.parent).update(
        project.id, keypoint_flip_pairs=[]
    )  # later changes leave the version alone
    assert store.read(1)["keypoints"] == schema


def test_a_version_of_another_task_has_no_keypoint_schema(tmp_path):
    pdir, project = build(tmp_path, balanced(30))
    DatasetStore(pdir).create(plan(pdir, project))
    assert DatasetStore(pdir).read(1)["keypoints"] is None


def test_a_version_freezes_the_label_attributes_of_the_project(tmp_path):
    pdir, project = build(tmp_path, balanced(30))
    attributes = [{"name": "color", "type": "choice", "options": ["red", "blue"], "classes": ["a"]}]
    named = ProjectStore(pdir.parent).update(project.id, attributes=attributes)
    store = DatasetStore(pdir)
    store.create(plan(pdir, named))
    ProjectStore(pdir.parent).update(project.id, attributes=[])  # later changes leave the version alone
    (frozen,) = store.read(1)["attributes"]
    assert (frozen["name"], frozen["default"], frozen["options"]) == ("color", "red", ["red", "blue"])


def test_a_version_of_a_project_without_attributes_has_an_empty_list(tmp_path):
    pdir, project = build(tmp_path, balanced(30))
    DatasetStore(pdir).create(plan(pdir, project))
    assert DatasetStore(pdir).read(1)["attributes"] == []


def test_prune_kept_removes_only_the_parts_no_model_needs(tmp_path):
    pdir, project = build(tmp_path, balanced())
    store = DatasetStore(pdir)
    first, second, live = (
        store.create(plan(pdir, project, split={"train": 80 - n, "val": 10 + n, "test": 10}))["version"]
        for n in (0, 5, 10)
    )
    store.delete(first)
    store.delete(second)
    assert store.prune_kept({second}) == [first]
    assert store.read_kept(second)["deleted"] and store.exists(live)
    with pytest.raises(DatasetNotFound):
        store.read_kept(first)
    assert store.prune_kept(set()) == [second] and not (pdir / "datasets" / "deleted").exists()
    assert store.exists(live)


def test_sizes_are_read_once_while_the_version_and_the_manifest_do_not_change(tmp_path):
    pdir, project = build(tmp_path, balanced(12))
    store = DatasetStore(pdir)
    store.create(plan(pdir, project))
    for path in (pdir / "datasets" / "v1.json", pdir / "images.json"):
        os.utime(path, (1_700_000_000, 1_700_000_000))  # older than the two seconds a fresh write is not kept
    with mock.patch.object(store_module, "size_stats", wraps=store_module.size_stats) as measured:
        first = store.sizes(1)
        first["images"] = -1  # each caller gets its own copy
        assert store.sizes(1)["images"] == 12
        assert measured.call_count == 1, "a version of 20,000 images is 20 MB: it is not parsed at each visit"
        Manifest(pdir).delete(["i000"])  # the manifest changed: measured again
        store.sizes(1)
        assert measured.call_count == 2
    with pytest.raises(DatasetNotFound):
        store.sizes(9)


def test_a_new_version_is_written_once_compact_with_the_images_excluded_then(tmp_path):
    """A version of 20,000 images keeps one label per box: it is written without indents (#3274)."""
    pdir, project = build(tmp_path, balanced(12), tasks=None)
    Manifest(pdir).set_status(["i003", "i001"], "excluded")
    new = plan(pdir, project)
    with mock.patch("activelabel.datasets.plan.fingerprint", wraps=fingerprint) as hashed:
        DatasetStore(pdir).create(new)
        assert hashed.call_count == 1, "the check against the newest version and the file share the hash"
    text = (pdir / "datasets" / "v1.json").read_text(encoding="utf-8")
    assert "\n" not in text.strip()
    assert json.loads(text)["excluded_at_creation"] == ["i001", "i003"]


def test_the_versions_are_ordered_as_a_whole_before_the_page_is_cut(tmp_path):
    """#3763: a column orders every version, so the oldest ones are not left behind on page 2."""
    pdir, project = build(tmp_path, balanced(30))
    store = DatasetStore(pdir)
    for seed in (1, 2, 3, 4):
        store.create(plan(pdir, project, seed=seed))
    for number, kept, created in ((1, 20, "2026-03-01"), (2, 10, "2026-01-01"), (3, 15, "2026-02-01")):
        path = pdir / "datasets" / f"v{number}.json"
        data = json.loads(path.read_text(encoding="utf-8"))
        data["parts"]["train"] = data["parts"]["train"][:kept]
        data["created"] = created
        path.write_text(json.dumps(data), encoding="utf-8")
    assert store.ordered_numbers() == [4, 3, 2, 1] and store.ordered_numbers(desc=False) == [1, 2, 3, 4]
    assert store.ordered_numbers("created", False)[:3] == [2, 3, 1]  # then v4, made after them all
    assert store.ordered_numbers("images", True) == [4, 1, 3, 2]  # 30, 29, 24 and 19 images
    assert [v["version"] for v in store.versions(1, 2, sort="images", desc=False)] == [3, 1]


def test_changes_lists_the_images_behind_the_stale_counts(tmp_path):
    pdir, project = build(tmp_path, balanced(10), tasks=None)
    store = DatasetStore(pdir)
    store.create(plan(pdir, project))
    assert store.changes(1) == {}
    Manifest(pdir).set_status(["i002"], "excluded")
    assert store.changes(1) == {"i002": "excluded"}
    with pytest.raises(DatasetNotFound):
        store.changes(9)


def test_4534_an_image_excluded_between_the_plan_and_the_save_counts_as_excluded_not_restored(tmp_path):
    pdir, project = build(tmp_path, balanced(30), tasks=None)
    made = plan(pdir, project)
    image_id = made.parts["train"][0]
    Manifest(pdir).set_status([image_id], "excluded")
    store = DatasetStore(pdir)
    store.create(made)
    assert image_id not in store.read(1)["excluded_at_creation"]
    assert store.get(1)["stale"]["excluded"] == 1
    Manifest(pdir).set_status([image_id], "active")
    assert (store.get(1)["stale"]["excluded"], store.get(1)["stale"]["restored"]) == (0, 0)
