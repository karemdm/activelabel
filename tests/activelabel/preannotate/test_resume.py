import pytest

from activelabel.core.errors import ConflictError
from activelabel.labels.model import AnnotationSet, Label, save_annotations
from activelabel.labels.tasks import Task
from activelabel.preannotate import marks, resume
from activelabel.preannotate.run import PreannotationStore


def test_written_adds_the_images_with_a_suggestion_with_nothing_or_left_as_they_were():
    run = {"counts": {"images": 3, "empty": 2, "skipped": 1, "objects": 9}}
    assert resume.written(run) == 6 and resume.written({}) == 0


@pytest.mark.parametrize(
    ("status", "expected"), [("cancelled", 4), ("failed", 4), ("done", None), ("running", None)]
)
def test_only_a_stopped_run_has_images_left(status, expected):
    assert resume.left({"status": status, "total": 10, "counts": {"images": 6}}) == expected


def test_left_is_never_negative():
    assert resume.left({"status": "cancelled", "total": 2, "counts": {"images": 3}}) == 0


def test_the_counts_of_the_whole_run_are_not_carried_into_the_next_attempt():
    run = {"counts": {"images": 2, "unreadable": 1, "max_detections": 100, "removed_classes": ["x"]}}
    assert resume.earlier_counts(run) == {"images": 2}


def test_requeue_puts_a_stopped_run_back_with_the_same_number(tmp_path):
    runs = PreannotationStore(tmp_path)
    number = runs.create(model=1, task=1, scope="unlabeled")["number"]
    runs.update(
        number, status="failed", error="interrupted", error_code="server_restarted", counts={"empty": 2}
    )
    queued = resume.requeue(runs, number)
    assert queued["number"] == number and queued["status"] == "queued"
    assert (queued["error"], queued["error_code"], queued["finished"]) == ("", "", None)
    assert [r["from"] for r in queued["resumes"]] == [2] and queued["counts"] == {"empty": 2}


@pytest.mark.parametrize("status", ["queued", "running", "done"])
def test_a_run_that_is_not_stopped_cannot_be_continued(tmp_path, status):
    runs = PreannotationStore(tmp_path)
    number = runs.create(model=1, task=1, scope="unlabeled")["number"]
    runs.update(number, status=status)
    with pytest.raises(ConflictError) as raised:
        resume.requeue(runs, number)
    assert raised.value.code == "preannotation_not_resumable"


def test_4523_caught_up_takes_the_counts_kept_with_the_marks_when_they_are_further_on():
    run = {"counts": {"images": 2, "unreadable": 1}}
    assert resume.caught_up(run, {"images": 3, "empty": 1}) == {"images": 3, "empty": 1, "unreadable": 1}
    assert resume.caught_up(run, {"images": 2}) is None and resume.caught_up(run, None) is None


def test_4523_a_run_that_died_before_its_record_continues_from_the_marked_counts(tmp_path):
    """The chunk and its marks were written, then the process died before the run's counts were."""
    runs = PreannotationStore(tmp_path)
    number = runs.create(model=1, task=1, scope="unlabeled")["number"]
    runs.update(number, status="failed", counts={"images": 1})
    sig = marks.signature(1, {}, None, None)
    marks.record(tmp_path, sig, {"a": True, "b": False}, run=number, counts={"images": 2, "empty": 1})
    queued = resume.requeue(runs, number)
    assert queued["counts"] == {"images": 2, "empty": 1} and [r["from"] for r in queued["resumes"]] == [3]


def test_4554_a_run_that_died_between_its_labels_and_its_marks_continues_with_the_chunk_counted(tmp_path):
    """Unlabeled scope: the images of the chunk now hold suggestions; only the settled chunk counts them."""
    runs = PreannotationStore(tmp_path)
    number = runs.create(model=1, task=1, scope="unlabeled")["number"]
    runs.update(number, status="failed", counts={"images": 1})
    guess = Label("a", score=0.9, model="m1")
    save_annotations(tmp_path, AnnotationSet(Task.CLASSIFICATION, ["a"], {"a": [guess]}, {}))
    sig = marks.signature(1, {}, None, None)
    marks.begin(tmp_path, sig, {"a": True, "b": False}, number, {"images": 2, "empty": 1}, {"a": [guess]})
    queued = resume.requeue(runs, number)
    assert queued["counts"] == {"images": 2, "empty": 1} and [r["from"] for r in queued["resumes"]] == [3]
    assert marks.pending_chunk(tmp_path, number) is None
