import pytest
from sample_images import make_image

from activelabel.annotations import edit, review
from activelabel.core.errors import CodedError
from activelabel.images.ingest import ingest_folder
from activelabel.images.manifest import Manifest
from activelabel.labels.model import AnnotationSet, Label, load_annotations, save_annotations
from activelabel.labels.tasks import Task
from activelabel.preannotate.run import image_state, unreviewed_images
from activelabel.workspace.backups import list_backups, restore_backup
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


def seed_values(store, project_id, image_id, labels):
    """Predicted values of a regression image, written as a set (the label editor lacks that type)."""
    annotations = AnnotationSet(Task.REGRESSION, ["cat", "dog"], {image_id: labels}, {})
    save_annotations(store.dir(project_id), annotations)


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
    review.accept_above(store, project.id, ids, 0.8, model="m1", classes=["CAT"])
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
    store, project, ids = make(tmp_path)
    seed(store, project.id, ids[1], [guess("dog", 0.9)])
    seed(store, project.id, ids[0], [guess("cat", 0.9)])
    found = load_annotations(store.dir(project.id))
    found.images[ids[0]] = [Label("cat"), guess("dog", 0.9)]  # an object without a box: refused on save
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
    assert out[0] == Label("cat", bbox=BOX, track=3, source="accepted_batch") and out[1] is labels[1]


def test_4072_a_batch_marks_its_labels_accepted_batch_and_keeps_those_of_people(tmp_path):
    store, project, ids = make(tmp_path)
    seed(store, project.id, ids[0], [Label("dog", bbox=[0.5, 0.5, 0.2, 0.2]), guess("cat", 0.9)])
    seed(store, project.id, ids[1], [guess("cat", 0.8)])
    review.accept_above(store, project.id, ids[:1], 0.5)
    review.accept_preannotations(store, project.id, ids[1:])
    person, batch = labels_of(store, project.id, ids[0])
    assert (person.label, person.source) == ("dog", None)
    assert (batch.label, batch.source, batch.score) == ("cat", "accepted_batch", None)
    assert labels_of(store, project.id, ids[1])[0].source == "accepted_batch"


def test_4072_a_batch_never_gives_a_second_class_to_an_image_a_person_classed(tmp_path):
    """Classification: an image with a class of the ground truth and a suggestion is skipped, both ways."""
    store, project, ids = make(tmp_path, "classification", 2)
    seed_values(store, project.id, ids[0], [])  # the set exists; the images are written below
    annotations = load_annotations(store.dir(project.id))
    annotations.task = Task.CLASSIFICATION
    annotations.images = {
        ids[0]: [Label("dog"), Label("cat", score=0.9, model="m1")],
        ids[1]: [Label("cat", score=0.9)],
    }
    save_annotations(store.dir(project.id), annotations)
    above = review.accept_above(store, project.id, ids, 0.5)
    assert (above.images, above.labels) == (1, 1)
    assert above.skipped == [{"id": ids[0], "problem": "label_protected"}]
    assert [lb.source for lb in labels_of(store, project.id, ids[1])] == ["accepted_batch"]
    tab = review.accept_preannotations(store, project.id, ids[:1])
    assert (tab.images, tab.skipped) == (0, [{"id": ids[0], "problem": "label_protected"}])
    assert labels_of(store, project.id, ids[0])[1].score == 0.9  # still a suggestion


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


def test_4283_the_summary_and_the_batch_take_a_score_at_or_above_the_cutoff(tmp_path):
    store, project, ids = make(tmp_path)
    seed(store, project.id, ids[0], [guess("cat", 0.8859)])
    seed(store, project.id, ids[1], [guess("cat", 0.89)])
    images = {image: labels_of(store, project.id, image) for image in ids}
    # the summary puts 0.8859 in the hundredth 0.88: a cutoff of 0.88 counts both, as the batch takes both
    assert review.score_summary(images, ids) == [["m1", "cat", 88, 1], ["m1", "cat", 89, 1]]
    # at least: the cutoff itself is taken
    assert review.accept_above(store, project.id, ids, 0.8859, dry_run=True).labels == 2
    assert review.accept_above(store, project.id, ids, 0.886, dry_run=True).labels == 1
    assert review.accept_above(store, project.id, ids, 0.88).labels == 2


def test_accepting_the_preannotations_of_images_keeps_them_as_they_are_with_a_backup(tmp_path):
    """#1812: the tab and the annotator accept the same way: a safety copy and a write for the batch."""
    store, project, ids = make(tmp_path, "classification", 3)
    seed(store, project.id, ids[0], [Label("cat", score=0.9, model="m1")])
    seed(store, project.id, ids[1], [Label("dog")])  # a person's
    result = review.accept_preannotations(store, project.id, ids)  # ids[2] has nothing
    assert (result.images, result.labels, result.skipped) == (1, 1, [])
    (label,) = labels_of(store, project.id, ids[0])
    assert label.score is None and label.model is None
    assert [b["reason"] for b in list_backups(store.dir(project.id))] == ["review"]
    again = review.accept_preannotations(store, project.id, ids)
    assert (again.images, again.backup) == (0, "")  # nothing waits: nothing written, no second copy


def test_accepting_one_target_leaves_the_other_values_waiting(tmp_path):
    store, project, ids = make(tmp_path, "regression", 1)
    seed_values(
        store, project.id, ids[0], [Label("cat", value=41.0, model="m1"), Label("dog", value=1.8, model="m1")]
    )
    assert review.accept_preannotations(store, project.id, ids, ["dog"]).images == 1
    assert [(lb.label, lb.model) for lb in labels_of(store, project.id, ids[0])] == [
        ("cat", "m1"),
        ("dog", None),
    ]
    assert unreviewed_images(store.dir(project.id)) == [ids[0]]  # the first value still waits
    assert review.accept_preannotations(store, project.id, ids, ["dog"]).images == 0


def test_rejecting_removes_only_the_predictions_and_an_image_left_with_nothing_leaves_the_annotations(
    tmp_path,
):
    store, project, ids = make(tmp_path, "classification", 3)
    seed(store, project.id, ids[0], [Label("cat", score=0.9, model="m1")])
    seed(store, project.id, ids[1], [Label("dog")])
    result = review.reject_preannotations(store, project.id, ids)
    assert (result.images, result.labels) == (1, 1)
    assert (
        labels_of(store, project.id, ids[0]) == []
        and ids[0] not in load_annotations(store.dir(project.id)).images
    )
    assert [lb.label for lb in labels_of(store, project.id, ids[1])] == ["dog"]  # a person's label stays
    assert [b["reason"] for b in list_backups(store.dir(project.id))] == ["reject"]


def test_rejecting_one_target_keeps_the_other_predictions(tmp_path):
    store, project, ids = make(tmp_path, "regression", 1)
    seed_values(
        store, project.id, ids[0], [Label("cat", value=41.0, model="m1"), Label("dog", value=1.8, model="m1")]
    )
    assert review.reject_preannotations(store, project.id, ids, ["cat"]).images == 1
    assert [(lb.label, lb.model) for lb in labels_of(store, project.id, ids[0])] == [("dog", "m1")]


def test_reject_below_removes_only_the_predictions_under_the_score(tmp_path):
    """#1807: what a person made or accepted stays; an image left with nothing leaves the annotations."""
    store, project, ids = make(tmp_path)
    seed(store, project.id, ids[0], [guess("cat", 0.9), guess("dog", 0.4), Label("dog", bbox=BOX)])
    seed(store, project.id, ids[1], [guess("cat", 0.2)])
    result = review.reject_below(store, project.id, ids, 0.5)
    assert (result.images, result.labels, result.skipped) == (2, 2, []) and ".reject." in result.backup
    assert [(lb.label, lb.score) for lb in labels_of(store, project.id, ids[0])] == [
        ("cat", 0.9),
        ("dog", None),
    ]
    assert labels_of(store, project.id, ids[1]) == []
    # the model and the class narrow it, and a score equal to the limit is kept
    seed(store, project.id, ids[1], [guess("cat", 0.5), guess("dog", 0.1), guess("cat", 0.1, "m2")])
    review.reject_below(store, project.id, ids, 0.5, model="m1", classes=["DOG"])
    assert [(lb.label, lb.model) for lb in labels_of(store, project.id, ids[1])] == [
        ("cat", "m1"),
        ("cat", "m2"),
    ]
    with pytest.raises(CodedError):
        review.reject_below(store, project.id, ids, 1.5)


def test_a_dry_run_counts_and_writes_nothing(tmp_path):
    """#1807: the confirmation says how many images and suggestions before anything is written."""
    store, project, ids = make(tmp_path)
    seed(store, project.id, ids[0], [guess("cat", 0.9), guess("dog", 0.95)])
    seed(store, project.id, ids[1], [guess("cat", 0.3)])
    count = review.accept_above(store, project.id, ids, 0.8, dry_run=True)
    assert (count.images, count.labels, count.backup) == (1, 2, "")
    below = review.reject_below(store, project.id, ids, 0.8, dry_run=True)
    assert (below.images, below.labels, below.backup) == (1, 1, "")
    assert [lb.score for lb in labels_of(store, project.id, ids[0])] == [0.9, 0.95]
    assert list_backups(store.dir(project.id)) == []


def test_a_bulk_accept_can_be_undone_from_its_backup(tmp_path):
    """#1810: every batch accept copies the file first, and restoring the copy brings the suggestions back."""
    store, project, ids = make(tmp_path, "classification", 2)
    seed(store, project.id, ids[0], [Label("cat", score=0.9, model="m1")])
    seed(store, project.id, ids[1], [Label("dog", score=0.3, model="m1")])
    above = review.accept_above(store, project.id, ids, 0.5)
    rest = review.accept_preannotations(store, project.id, ids)
    assert above.backup and rest.backup and above.backup != rest.backup
    restore_backup(store, project.id, above.backup)
    assert [(lb.score, lb.model) for i in ids for lb in labels_of(store, project.id, i)] == [
        (0.9, "m1"),
        (0.3, "m1"),
    ]


def test_4174_an_image_waits_in_the_batch_queue_while_a_label_accepted_in_a_batch_is_not_confirmed():
    batch, done = Label("cat", source="accepted_batch"), Label("dog", source="confirmed")
    assert review.batch_item("a", [batch, done, Label("cat", source="accepted_batch")]) == {
        "id": "a",
        "pending": 2,
    }
    assert review.batch_item("a", [done, Label("cat", model="m1", score=0.9)]) is None


def test_review_rank_puts_uncertain_then_dont_know_then_likely():
    box = [0.1, 0.1, 0.2, 0.2]
    rank = review.review_rank
    assert rank([Label("cat", bbox=box, score=0.9), Label("cat", bbox=box, score=0.5)]) == 0
    assert rank([Label("cat", bbox=box, score=0.9), Label("cat", bbox=box, model="m1")]) == 1
    assert rank([Label("cat", bbox=box, score=0.3, model="m1")]) == 1
    assert rank([Label("cat", bbox=box, score=0.7)]) == 2
    assert rank([Label("cat", bbox=box, score=0.4), Label("dog", bbox=box)]) == 0
    assert rank([Label("cat", bbox=box)]) == 3
