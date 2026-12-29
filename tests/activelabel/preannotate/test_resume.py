import pytest

from activelabel.core.errors import ConflictError
from activelabel.preannotate import resume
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
