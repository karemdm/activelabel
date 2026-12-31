"""Putting images back as a dataset version froze them, and the undo of that (#4134)."""

from functools import partial

import pytest
from dataset_cases import balanced, build, plan

from activelabel.core.errors import CodedError
from activelabel.datasets import revert
from activelabel.datasets.store import DatasetStore
from activelabel.images.manifest import Manifest
from activelabel.labels.model import Label, load_annotations, revision, save_annotations
from activelabel.workspace.backups import list_backups
from activelabel.workspace.projects import ProjectStore


def _project(tmp_path, spec=None):
    pdir, project = build(tmp_path, spec or balanced(10), tasks=None)
    DatasetStore(pdir).create(plan(pdir, project))
    return ProjectStore(tmp_path / "projects"), project.id, pdir


def _labels(pdir):
    return load_annotations(pdir).images


def _set(pdir, image_id, labels):
    annotations = load_annotations(pdir)
    if labels is None:
        annotations.images.pop(image_id, None)
    else:
        annotations.images[image_id] = labels
    save_annotations(pdir, annotations)


def _refuse_second(real, calls, store, project_id, changes):
    """A save that writes the first image of the first call and refuses the other; later calls write."""
    calls.append(sorted(changes))
    if len(calls) > 1:
        return real(store, project_id, changes)
    first = sorted(changes)[0]
    saved, _ = real(store, project_id, {first: changes[first]})
    return saved, [{"id": i, "problem": "labels_changed"} for i in sorted(changes)[1:]]


def test_edited_and_excluded_images_go_back_and_nothing_else_is_touched(tmp_path):
    store, pid, pdir = _project(tmp_path)
    frozen = {i: [lb.as_dict() for lb in v] for i, v in _labels(pdir).items()}
    _set(pdir, "i000", [Label("rare", bbox=[0, 0, 1, 1])])
    _set(pdir, "i001", None)
    _set(pdir, "i002", [Label("c", bbox=[0, 0, 0.2, 0.2])])  # not asked: stays edited
    Manifest(pdir).set_status(["i003"], "excluded", "blurry")
    result = revert.revert_images(store, pid, 1, ["i000", "i001", "i003"], {})
    assert (result.labels, result.restored, result.excluded, result.unchanged) == (2, 1, 0, 0)
    assert result.backup and result.undo
    now = _labels(pdir)
    assert [lb.as_dict() for lb in now["i000"]] == frozen["i000"]
    assert [lb.as_dict() for lb in now["i001"]] == frozen["i001"]
    assert now["i002"][0].label == "c", "an image not asked is left as it is"
    assert Manifest(pdir).get("i003").status == "active"
    assert DatasetStore(pdir).changes(1) == {"i002": "changed_images"}
    assert any("version" in b["name"] for b in list_backups(pdir))


def test_a_suggestion_waiting_for_review_stays(tmp_path):
    store, pid, pdir = _project(tmp_path)
    suggestion = Label("b", bbox=[0.5, 0.5, 0.2, 0.2], score=0.7)
    _set(pdir, "i000", [Label("rare", bbox=[0, 0, 1, 1]), suggestion])
    revert.revert_images(store, pid, 1, ["i000"], {})
    now = _labels(pdir)["i000"]
    assert [lb.label for lb in now] == ["a", "b"] and now[1].score == 0.7


def test_an_image_restored_since_the_version_is_excluded_again(tmp_path):
    pdir, project = build(tmp_path, balanced(10), tasks=None)
    Manifest(pdir).set_status(["i004"], "excluded", "dark")
    DatasetStore(pdir).create(plan(pdir, project))
    Manifest(pdir).set_status(["i004"], "active")
    store = ProjectStore(tmp_path / "projects")
    result = revert.revert_images(store, project.id, 1, ["i004"], {})
    assert (result.labels, result.restored, result.excluded) == (0, 0, 1)
    assert result.backup == "", "no label written: no safety copy"
    assert Manifest(pdir).get("i004").status == "excluded"
    assert DatasetStore(pdir).changes(1) == {}


def test_a_new_image_and_one_no_longer_changed_are_left_alone(tmp_path):
    store, pid, pdir = _project(tmp_path, {**balanced(6), "x0": None})
    _set(pdir, "x0", [Label("a", bbox=[0, 0, 1, 1])])
    result = revert.revert_images(store, pid, 1, ["x0", "i000"], {})
    assert (result.labels, result.unchanged, result.undo) == (0, 2, "")
    assert _labels(pdir)["x0"][0].label == "a"
    assert not (pdir / revert.UNDO_FILE).exists()


def test_an_image_edited_since_it_was_listed_stops_everything(tmp_path):
    store, pid, pdir = _project(tmp_path)
    _set(pdir, "i000", [Label("rare", bbox=[0, 0, 1, 1])])
    listed = revision(_labels(pdir)["i000"])
    _set(pdir, "i001", [Label("rare", bbox=[0, 0, 1, 1])])
    _set(pdir, "i000", [Label("c", bbox=[0, 0, 1, 1])])
    Manifest(pdir).set_status(["i003"], "excluded")
    with pytest.raises(CodedError) as caught:
        revert.revert_images(store, pid, 1, ["i000", "i001", "i003"], {"i000": listed})
    assert caught.value.code == "revert_conflicts" and caught.value.params["count"] == 1
    assert _labels(pdir)["i001"][0].label == "rare", "nothing was written"
    assert Manifest(pdir).get("i003").status == "excluded"


def test_a_refused_write_puts_every_image_back(tmp_path, monkeypatch):
    store, pid, pdir = _project(tmp_path)
    _set(pdir, "i000", [Label("rare", bbox=[0, 0, 1, 1])])
    _set(pdir, "i001", [Label("rare", bbox=[0, 0, 1, 1])])
    calls = []
    monkeypatch.setattr(
        revert.edit,
        "save_many_image_labels",
        partial(_refuse_second, revert.edit.save_many_image_labels, calls),
    )
    with pytest.raises(CodedError):
        revert.revert_images(store, pid, 1, ["i000", "i001"], {})
    assert [lb.label for lb in _labels(pdir)["i000"]] == ["rare"], "the image written is put back"


def test_the_undo_puts_back_what_each_image_had_unless_it_changed_since(tmp_path):
    store, pid, pdir = _project(tmp_path)
    _set(pdir, "i000", [Label("rare", bbox=[0, 0, 1, 1])])
    _set(pdir, "i001", [Label("rare", bbox=[0, 0, 1, 1])])
    Manifest(pdir).set_status(["i003"], "excluded", "blurry")
    result = revert.revert_images(store, pid, 1, ["i000", "i001", "i003"], {})
    _set(pdir, "i001", [Label("c", bbox=[0, 0, 1, 1])])  # edited after the revert: kept
    assert revert.undo_revert(store, pid, result.undo) == {"undone": 2, "kept": 1}
    now = _labels(pdir)
    assert now["i000"][0].label == "rare" and now["i001"][0].label == "c"
    record = Manifest(pdir).get("i003")
    assert (record.status, record.excluded_reason) == ("excluded", "blurry")
    with pytest.raises(CodedError) as caught:
        revert.undo_revert(store, pid, result.undo)
    assert caught.value.code == "undo_not_found", "the token is spent"


def test_the_undo_excludes_nothing_the_person_changed_since(tmp_path):
    pdir, project = build(tmp_path, balanced(10), tasks=None)
    Manifest(pdir).set_status(["i004"], "excluded", "dark")
    DatasetStore(pdir).create(plan(pdir, project))
    Manifest(pdir).set_status(["i004"], "active")
    store = ProjectStore(tmp_path / "projects")
    result = revert.revert_images(store, project.id, 1, ["i004"], {})
    Manifest(pdir).set_status(["i004"], "active")
    assert revert.undo_revert(store, project.id, result.undo) == {"undone": 0, "kept": 1}
    assert Manifest(pdir).get("i004").status == "active"
