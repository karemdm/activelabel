import pytest
from sample_images import make_image

from activelabel.annotations import edit, review
from activelabel.core.errors import CodedError
from activelabel.images.ingest import ingest_folder
from activelabel.images.manifest import Manifest
from activelabel.labels.model import Label, load_annotations, save_annotations
from activelabel.preannotate.run import image_state, unreviewed_images
from activelabel.workspace.backups import list_backups
from activelabel.workspace.projects import ProjectStore

BOX = [0.1, 0.1, 0.3, 0.3]


def make(tmp_path, task="detection", count=2):
    """A project of ``task`` with ``count`` images; returns ``(store, project, ids)``."""
    store = ProjectStore(tmp_path / "projects")
    project = store.create("P", "", task, ["cat", "dog"])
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
    edit.save_image_labels(
        store, project_id, image_id, labels, edit.revision(labels_of(store, project_id, image_id))
    )


def guess(name, score, model="m1"):
    return Label(name, bbox=BOX, score=score, model=model)


def test_a_prediction_stays_a_prediction_until_a_person_accepts_it(tmp_path):
    store, project, ids = make(tmp_path)
    seed(store, project.id, ids[0], [guess("cat", 0.9)])
    assert review.queue_item(ids[0], labels_of(store, project.id, ids[0])) is not None
    assert unreviewed_images(store.dir(project.id)) == [ids[0]]
    before = edit.revision(labels_of(store, project.id, ids[0]))
    result = review.accept_above(store, project.id, ids, 0.5)
    after = labels_of(store, project.id, ids[0])
    assert (result.images, result.labels) == (1, 1)
    assert after[0].score is None and after[0].model is None and after[0].bbox == BOX
    assert edit.revision(after) != before  # the hash changes
    assert unreviewed_images(store.dir(project.id)) == []  # the "not reviewed" count falls
    assert image_state({ids[0]: after}, ids[0]) == "human"
    assert [b["reason"] for b in list_backups(store.dir(project.id))] == ["review"]


def test_accept_above_takes_only_the_scores_models_and_classes_asked(tmp_path):
    store, project, ids = make(tmp_path)
    seed(
        store,
        project.id,
        ids[0],
        [guess("cat", 0.9), guess("dog", 0.4), guess("cat", 0.95, "m2"), Label("dog", bbox=BOX)],
    )
    review.accept_above(store, project.id, ids, 0.8, model="m1", name="CAT")
    now = labels_of(store, project.id, ids[0])
    assert [(lb.score, lb.model) for lb in now] == [(None, None), (0.4, "m1"), (0.95, "m2"), (None, None)]


def test_nothing_waiting_writes_nothing_and_no_backup(tmp_path):
    store, project, ids = make(tmp_path)
    seed(store, project.id, ids[0], [guess("cat", 0.3)])
    result = review.accept_above(store, project.id, ids, 0.8)
    assert (result.images, result.labels, result.backup) == (0, 0, "")
    assert labels_of(store, project.id, ids[0])[0].score == 0.3
    assert list_backups(store.dir(project.id)) == []


def test_an_image_that_cannot_be_saved_is_skipped_and_the_others_go_on(tmp_path):
    store, project, ids = make(tmp_path, task="classification")
    seed(store, project.id, ids[1], [Label("dog", score=0.9, model="m1")])
    seed(store, project.id, ids[0], [Label("cat", score=0.9, model="m1")])
    found = load_annotations(store.dir(project.id))
    found.images[ids[0]] = [Label("cat"), Label("dog", score=0.9, model="m1")]  # two classes: refused on save
    save_annotations(store.dir(project.id), found)
    result = review.accept_above(store, project.id, ids, 0.5)
    assert result.skipped == [{"id": ids[0], "problem": "labels_invalid"}]
    assert (result.images, result.labels) == (1, 1)
    assert labels_of(store, project.id, ids[1])[0].score is None


def test_the_score_must_be_a_score(tmp_path):
    store, project, ids = make(tmp_path)
    with pytest.raises(CodedError) as caught:
        review.accept_above(store, project.id, ids, 1.5)
    assert caught.value.code == "score_invalid"


def test_accepted_keeps_every_other_field_and_the_order():
    labels = [Label("cat", bbox=BOX, score=0.9, model="m1", track=3), Label("dog", bbox=BOX)]
    out = review.accepted(labels, [True, False])
    assert out[0] == Label("cat", bbox=BOX, track=3) and out[1] is labels[1]


def test_queue_item_counts_what_waits():
    labels = [Label("dog", bbox=BOX), guess("cat", 0.7), guess("cat", 0.2)]
    assert review.queue_item("a", labels) == {"id": "a", "pending": 2}
    assert review.queue_item("a", [Label("dog")]) is None
    assert review.queue_item("a", []) is None


def test_accept_above_writes_the_annotations_once_for_every_image(tmp_path, monkeypatch):
    """#1810: the batch writes annotations.json and the links once, not once per image."""
    store, project, ids = make(tmp_path, count=3)
    for image_id in ids:
        seed(store, project.id, image_id, [guess("cat", 0.9), guess("dog", 0.3)])
    writes = []
    real = edit.save_annotations
    monkeypatch.setattr(edit, "save_annotations", lambda *a: (writes.append(1), real(*a))[1])
    result = review.accept_above(store, project.id, ids, 0.8)
    assert (result.images, result.labels, result.skipped) == (3, 3, [])
    assert len(writes) == 1
    for image_id in ids:
        assert [(lb.score, lb.model) for lb in labels_of(store, project.id, image_id)] == [
            (None, None),
            (0.3, "m1"),
        ]


def test_score_bucket_counts_hundredths_without_float_noise():
    scores = (0, 0.29, 0.8, 0.7999, 1, 1.5, -1)
    assert [review.score_bucket(v) for v in scores] == [0, 29, 80, 79, 100, 100, 0]


def test_score_summary_counts_per_model_class_and_hundredth():
    images = {
        "a": [guess("cat", 0.91), guess("cat", 0.915), Label("dog", bbox=BOX), guess("dog", None)],
        "b": [guess("dog", 0.4, "m2")],
        "c": [guess("cat", 0.5)],
    }
    assert review.score_summary(images, ["a", "b"]) == [["m1", "cat", 91, 2], ["m2", "dog", 40, 1]]
