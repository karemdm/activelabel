import pytest
from sample_images import make_image

from activelabel.annotations import bulk, edit
from activelabel.core.errors import CodedError
from activelabel.core.storage import read_json
from activelabel.images.ingest import ingest_folder
from activelabel.images.manifest import Manifest
from activelabel.labels.model import Label, load_annotations
from activelabel.workspace.backups import list_backups
from activelabel.workspace.projects import ProjectStore

BOX = [0.1, 0.1, 0.3, 0.3]


def make(tmp_path, task="detection", classes=("cat", "dog"), count=2):
    """A project of ``task`` with ``count`` images; returns ``(store, project, ids)``."""
    store = ProjectStore(tmp_path / "projects")
    project = store.create("P", "", task, list(classes))
    folder = tmp_path / "src"
    for i in range(count):
        make_image(folder / f"img{i}.png", seed=i + 1, fmt="PNG")
    manifest = Manifest(store.dir(project.id))
    ingest_folder(manifest, folder, folder)
    by_name = {r.name: r.id for r in manifest.all()}
    return store, project, [by_name[f"img{i}.png"] for i in range(count)]


def labels_of(store, project_id, image_id):
    found = load_annotations(store.dir(project_id))
    return found.images.get(image_id, []) if found else []


def seed(store, project_id, image_id, labels):
    revision = edit.revision(labels_of(store, project_id, image_id))
    edit.save_image_labels(store, project_id, image_id, labels, revision)


def refusal(*args, **kw):
    with pytest.raises(CodedError) as caught:
        bulk.bulk_set_class(*args, **kw)
    return caught.value


def test_replace_keeps_the_shape_and_leaves_images_without_labels(tmp_path):
    store, project, ids = make(tmp_path)
    seed(store, project.id, ids[0], [Label("cat", bbox=BOX)])
    result = bulk.bulk_set_class(store, project.id, ids, "dog", "replace")
    assert (result.changed, result.unchanged) == (1, 1)
    assert labels_of(store, project.id, ids[0])[0].label == "dog"
    assert labels_of(store, project.id, ids[0])[0].bbox == BOX
    assert labels_of(store, project.id, ids[1]) == []
    assert result.revisions[ids[0]] == edit.revision(labels_of(store, project.id, ids[0]))
    assert [b["reason"] for b in list_backups(store.dir(project.id))] == ["bulk"]


def test_classification_replace_and_add(tmp_path):
    store, project, ids = make(tmp_path, task="classification")
    seed(store, project.id, ids[0], [Label("cat")])
    bulk.bulk_set_class(store, project.id, ids, "dog", "replace")
    assert [lb.label for lb in labels_of(store, project.id, ids[0])] == ["dog"]
    assert [lb.label for lb in labels_of(store, project.id, ids[1])] == ["dog"]
    error = refusal(store, project.id, ids, "cat", "add")
    assert error.code == "bulk_conflicts" and error.params["images"][0]["problem"] == "multiple_classes"
    assert [lb.label for lb in labels_of(store, project.id, ids[1])] == ["dog"]


def test_a_stale_revision_refuses_everything_and_writes_nothing(tmp_path):
    store, project, ids = make(tmp_path)
    seed(store, project.id, ids[0], [Label("cat", bbox=BOX)])
    seed(store, project.id, ids[1], [Label("cat", bbox=BOX)])
    stale = {ids[0]: edit.revision(labels_of(store, project.id, ids[0])), ids[1]: "old"}
    error = refusal(store, project.id, ids, "dog", "replace", revisions=stale)
    assert error.code == "bulk_conflicts" and error.params["count"] == 1
    assert error.params["images"] == [
        {
            "id": ids[1],
            "problem": "labels_changed",
            "revision": edit.revision(labels_of(store, project.id, ids[1])),
        }
    ]
    assert all(labels_of(store, project.id, i)[0].label == "cat" for i in ids)
    assert list_backups(store.dir(project.id)) == []


def test_unknown_class_needs_add_classes_and_modes_are_checked(tmp_path):
    store, project, ids = make(tmp_path)
    seed(store, project.id, ids[0], [Label("cat", bbox=BOX)])
    assert refusal(store, project.id, ids, "bird", "replace").code == "classes_new"
    assert refusal(store, project.id, ids, "dog", "merge").code == "bulk_mode_invalid"
    assert refusal(store, project.id, ids, "dog", "add").code == "bulk_add_needs_classification"
    result = bulk.bulk_set_class(store, project.id, ids, "bird", "replace", add_classes=True)
    assert result.classes_added == ["bird"] and "bird" in store.get(project.id).classes


def test_undo_restores_the_labels_once(tmp_path):
    store, project, ids = make(tmp_path)
    seed(store, project.id, ids[0], [Label("cat", bbox=BOX)])
    result = bulk.bulk_set_class(store, project.id, ids, "dog", "replace")
    undone = bulk.undo_bulk(store, project.id, result.undo)
    assert undone["restored"] == 1
    assert labels_of(store, project.id, ids[0])[0].label == "cat"
    assert refusal_undo(store, project.id, result.undo).code == "undo_not_found"


def refusal_undo(store, project_id, token):
    with pytest.raises(CodedError) as caught:
        bulk.undo_bulk(store, project_id, token)
    return caught.value


def test_undo_refuses_an_image_edited_since(tmp_path):
    store, project, ids = make(tmp_path)
    seed(store, project.id, ids[0], [Label("cat", bbox=BOX)])
    result = bulk.bulk_set_class(store, project.id, ids, "dog", "replace")
    seed(store, project.id, ids[0], [Label("dog", bbox=[0.2, 0.2, 0.3, 0.3])])
    error = refusal_undo(store, project.id, result.undo)
    assert error.code == "bulk_conflicts" and error.params["images"][0]["id"] == ids[0]
    assert labels_of(store, project.id, ids[0])[0].bbox == [0.2, 0.2, 0.3, 0.3]
    assert refusal_undo(store, project.id, "wrong").code == "undo_not_found"


def test_nothing_to_change_makes_no_backup(tmp_path):
    store, project, ids = make(tmp_path)
    result = bulk.bulk_set_class(store, project.id, ids, "dog", "replace")
    assert (result.changed, result.unchanged, result.backup, result.undo) == (0, 2, "", "")


def test_the_origin_of_the_images_is_kept_with_the_undo(tmp_path):
    store, project, ids = make(tmp_path)
    seed(store, project.id, ids[0], [Label("cat", bbox=BOX)])
    bulk.bulk_set_class(store, project.id, ids, "dog", "replace", origin="cluster")
    assert read_json(store.dir(project.id) / bulk.UNDO_FILE)["origin"] == "cluster"


def test_many_images_are_saved_with_one_write_of_the_annotations(tmp_path, monkeypatch):
    store, project, ids = make(tmp_path, task="classification", count=6)
    writes = []
    original = edit.save_annotations
    monkeypatch.setattr(edit, "save_annotations", lambda *a, **kw: writes.append(1) or original(*a, **kw))
    result = bulk.bulk_set_class(store, project.id, ids, "Dog", "replace")  # the project spells it "dog"
    assert writes == [1] and result.changed == 6
    assert {lb.label for i in ids for lb in labels_of(store, project.id, i)} == {"dog"}
    assert result.revisions == {i: edit.revision(labels_of(store, project.id, i)) for i in ids}
    bulk.undo_bulk(store, project.id, result.undo)
    assert writes == [1, 1] and all(labels_of(store, project.id, i) == [] for i in ids)


def test_a_new_class_is_added_once_before_the_write(tmp_path):
    store, project, ids = make(tmp_path, task="classification", count=3)
    result = bulk.bulk_set_class(store, project.id, ids, "bird", "replace", add_classes=True)
    assert result.classes_added == ["bird"] and result.changed == 3
    assert store.get(project.id).classes == ["cat", "dog", "bird"]


def test_a_dry_run_counts_the_images_and_writes_nothing(tmp_path):
    store, project, ids = make(tmp_path, task="classification", count=3)
    seed(store, project.id, ids[0], [Label("dog")])
    counted = bulk.bulk_set_class(store, project.id, ids, "dog", "replace", dry_run=True)
    assert (counted.changed, counted.unchanged, counted.undo) == (2, 1, "")
    assert labels_of(store, project.id, ids[1]) == [] and not list_backups(store.dir(project.id))


def test_a_failed_write_puts_the_labels_back(tmp_path, monkeypatch):
    store, project, ids = make(tmp_path, task="classification", count=3)
    seed(store, project.id, ids[0], [Label("cat")])
    monkeypatch.setattr(edit.links, "mark_edited_many", _links_fail)  # labels written, links not
    with pytest.raises(OSError):
        bulk.bulk_set_class(store, project.id, ids, "dog", "replace")
    assert [lb.label for lb in labels_of(store, project.id, ids[0])] == ["cat"]
    assert labels_of(store, project.id, ids[1]) == []


def _links_fail(*_args):
    raise OSError("disk full")


def test_each_image_can_take_a_class_of_its_own_and_one_undo_takes_them_all_back(tmp_path):
    """#2305: the suggestions of the label check are accepted all at once, each image its own class."""
    store, project, ids = make(tmp_path, task="classification", classes=("cat", "dog", "fox"), count=3)
    for image_id in ids:
        seed(store, project.id, image_id, [Label("cat")])
    result = bulk.bulk_set_classes(
        store, project.id, {ids[0]: "dog", ids[1]: "fox", ids[2]: "cat"}, "label_check"
    )
    assert (result.changed, result.unchanged) == (2, 1)
    assert [labels_of(store, project.id, i)[0].label for i in ids] == ["dog", "fox", "cat"]
    record = read_json(store.dir(project.id) / bulk.UNDO_FILE)
    assert (record["class"], record["origin"]) == ("dog, fox", "label_check")
    assert bulk.undo_bulk(store, project.id, result.undo)["restored"] == 2
    assert [labels_of(store, project.id, i)[0].label for i in ids] == ["cat", "cat", "cat"]
    with pytest.raises(CodedError) as caught:
        bulk.bulk_set_classes(store, project.id, {ids[0]: "owl"}, "label_check")
    assert caught.value.code == "classes_new"
