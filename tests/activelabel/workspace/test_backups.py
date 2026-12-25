import os
import re

import pytest

from activelabel.core.errors import CodedError
from activelabel.images.manifest import ImageRecord, Manifest
from activelabel.labels.model import (
    AnnotationSet,
    Label,
    annotations_path,
    load_annotations,
    save_annotations,
)
from activelabel.labels.tasks import Task
from activelabel.workspace.backups import (
    KEEP_BACKUPS,
    backup_path,
    list_backups,
    make_backup,
    prune_backups,
    restore_backup,
)
from activelabel.workspace.projects import ProjectStore


@pytest.fixture
def project(tmp_path):
    store = ProjectStore(tmp_path / "projects")
    created = store.create("P", "", "detection", ["cat"])
    folder = store.dir(created.id)
    stamp = "2026-01-01T00:00:00+00:00"
    Manifest(folder).add([ImageRecord(i, f"{i}.jpg", f"images/{i}.jpg", 1, 1, 1, stamp) for i in ("a", "b")])
    labels = {"a": [Label("cat", bbox=[0, 0, 0.5, 0.5])], "b": []}
    save_annotations(folder, AnnotationSet(Task.DETECTION, ["cat"], labels, {"format": "x"}))
    return store, created.id, folder


def test_a_copy_is_named_with_utc_and_reason_and_two_in_a_second_do_not_collide(project):
    _, _, folder = project
    first, second = make_backup(folder, "classes"), make_backup(folder, "classes")
    assert re.fullmatch(r"annotations\.\d{8}T\d{6}Z\.classes\.bak\.json", first)
    assert first != second and (folder / first).exists() and (folder / second).exists()
    assert make_backup(folder / "nowhere") == ""
    with pytest.raises(ValueError, match="reason"):
        make_backup(folder, "because")


def test_list_backups_newest_first_with_counts_reason_and_legacy_names(project):
    _, _, folder = project
    legacy = folder / "annotations.20200101T000000.bak.json"
    legacy.write_bytes(annotations_path(folder).read_bytes())
    os.utime(legacy, (1_600_000_000, 1_600_000_000))
    (folder / "annotations.20990101T000000Z.sync.bak.json").write_bytes(annotations_path(folder).read_bytes())
    (folder / "annotations.20990202T000000Z.bak.json").write_text("{broken", encoding="utf-8")
    (folder / "annotations.notes.bak.json").write_text("{}", encoding="utf-8")  # not a copy of ours
    items = list_backups(folder)
    assert [i["name"] for i in items] == [
        "annotations.20990202T000000Z.bak.json",
        "annotations.20990101T000000Z.sync.bak.json",
        "annotations.20200101T000000.bak.json",
    ]
    assert items[0]["valid"] is False and items[0]["images"] is None
    assert items[1] | {"created": ""} == {
        "name": "annotations.20990101T000000Z.sync.bak.json",
        "created": "",
        "images": 1,
        "labels": 1,
        "reason": "sync",
        "valid": True,
    }
    assert items[1]["created"] == "2099-01-01T00:00:00+00:00"
    assert items[2]["created"] == "2020-09-13T12:26:40+00:00" and items[2]["reason"] == ""


@pytest.mark.parametrize(
    "name",
    [
        "../annotations.json",
        "annotations.json",
        "x/annotations.20990101T000000Z.bak.json",
        "..\a.bak.json",
        "annotations.20990101T000000Z.bak.json\n",
    ],
)
def test_backup_path_rejects_anything_but_a_copy_name(project, name):
    _, _, folder = project
    with pytest.raises(CodedError) as caught:
        backup_path(folder, name)
    assert caught.value.code == "backup_name_invalid"


def test_backup_path_of_a_missing_copy(project):
    _, _, folder = project
    with pytest.raises(FileNotFoundError):
        backup_path(folder, "annotations.20990101T000000Z.bak.json")


def test_restore_brings_the_old_labels_back_after_a_copy_of_the_current_ones(project):
    store, project_id, folder = project
    old = make_backup(folder, "classes")
    save_annotations(folder, AnnotationSet(Task.DETECTION, ["cat"], {"a": []}, {}))
    store.update(project_id, classes=[])  # the class was removed meanwhile
    summary = restore_backup(store, project_id, old)
    assert summary["restored"] == old and summary["images"] == 1 and summary["labels"] == 1
    assert (folder / summary["backup"]).exists() and summary["backup"].endswith(".restore.bak.json")
    restored = load_annotations(folder)
    assert restored is not None and restored.images["a"][0].label == "cat"
    assert store.get(project_id).classes == ["cat"]  # a class the labels use is back in the project
    # the file that was replaced can itself be restored
    again = restore_backup(store, project_id, summary["backup"])
    assert again["labels"] == 0


def test_labels_of_images_deleted_since_are_neither_counted_nor_restored(project):
    """A copy made before an image was deleted must not bring back labels without an image."""
    store, project_id, folder = project
    name = make_backup(folder, "bulk")
    Manifest(folder).delete(["a"])
    assert list_backups(folder)[0]["images"] == 0 and list_backups(folder)[0]["labels"] == 0
    summary = restore_backup(store, project_id, name)
    assert summary["images"] == 0 and summary["labels"] == 0
    restored = load_annotations(folder)
    assert restored is not None and set(restored.images) == {"b"}


def test_images_with_a_pre_annotation_to_review_are_not_counted_as_annotated(project):
    """The counts of a copy compare with the project's "annotated" count, which leaves suggestions out."""
    _, _, folder = project
    labels = {
        "a": [Label("cat", bbox=[0, 0, 0.5, 0.5])],
        "b": [Label("cat", bbox=[0, 0, 0.2, 0.2], score=0.9)],
    }
    save_annotations(folder, AnnotationSet(Task.DETECTION, ["cat"], labels, {}))
    make_backup(folder, "bulk")
    assert (list_backups(folder)[0]["images"], list_backups(folder)[0]["labels"]) == (1, 1)


def test_restore_follows_the_task_of_the_copy(project):
    store, project_id, folder = project
    name = make_backup(folder, "task")
    store.update(project_id, task="classification")
    restore_backup(store, project_id, name)
    assert store.get(project_id).task is Task.DETECTION


def test_restore_refuses_a_copy_that_cannot_be_read(project):
    store, project_id, folder = project
    (folder / "annotations.20990101T000000Z.bak.json").write_text("{broken", encoding="utf-8")
    with pytest.raises(CodedError) as caught:
        restore_backup(store, project_id, "annotations.20990101T000000Z.bak.json")
    assert caught.value.code == "backup_unreadable"
    assert load_annotations(folder) is not None  # untouched


def test_the_copies_kept_fit_in_the_size_limit_and_the_newest_is_always_kept(project):
    """A big project's copies are tens of MB each: the count alone could take GBs (#902)."""
    _, _, folder = project
    names = [make_backup(folder, "classes") for _ in range(4)]
    size = (folder / names[0]).stat().st_size
    assert prune_backups(folder, max_bytes=2 * size) == names[::-1][2:]
    assert [b["name"] for b in list_backups(folder)] == names[::-1][:2]
    assert prune_backups(folder, max_bytes=1) == names[::-1][1:2]  # too big alone: the newest stays
    assert [b["name"] for b in list_backups(folder)] == names[-1:]


def test_only_the_newest_copies_are_kept(project):
    _, _, folder = project
    old = folder / "annotations.20200101T000000Z.sync.bak.json"
    old.write_bytes(annotations_path(folder).read_bytes())
    names = [make_backup(folder, "classes") for _ in range(KEEP_BACKUPS + 2)]
    left = [item["name"] for item in list_backups(folder)]
    assert len(left) == KEEP_BACKUPS and not old.exists()
    assert left == names[::-1][:KEEP_BACKUPS]  # copies of the same second keep their order
    assert prune_backups(folder, keep=1) == left[1:] and [b["name"] for b in list_backups(folder)] == left[:1]


def test_restoring_the_oldest_copy_does_not_delete_it(project):
    store, project_id, folder = project
    oldest = folder / "annotations.20200101T000000Z.sync.bak.json"
    oldest.write_bytes(annotations_path(folder).read_bytes())
    for _ in range(KEEP_BACKUPS):
        make_backup(folder, "classes")
    oldest.write_bytes(annotations_path(folder).read_bytes())  # make_backup pruned it above: bring it back
    summary = restore_backup(store, project_id, oldest.name)
    assert summary["restored"] == oldest.name and oldest.exists()
    assert oldest.name in [b["name"] for b in list_backups(folder)]
