"""Tests of the job history kept on disk (``activelabel.jobs.history``)."""

from activelabel.jobs.history import JobHistory
from activelabel.jobs.jobs import Job


def _job(job_id, status="done"):
    return Job(
        id=job_id, project_id=1, kind="similarity", status=status, finished="2026-01-01T00:00:00+00:00"
    )


def test_records_outlive_a_new_reader(tmp_path):
    path = tmp_path / "jobs" / "history.jsonl"
    history = JobHistory(path)
    history.record(_job("a"))
    history.record(_job("b", "failed"))
    again = JobHistory(path)
    assert [e["id"] for e in again.list()] == ["a", "b"]
    assert again.get("b")["status"] == "failed" and again.get("nope") is None


def test_a_job_recorded_twice_keeps_its_last_state(tmp_path):
    history = JobHistory(tmp_path / "h.jsonl")
    history.record(_job("a", "cancelled"))
    history.record(_job("b"))
    history.record(_job("a", "done"))
    assert [(e["id"], e["status"]) for e in JobHistory(tmp_path / "h.jsonl").list()] == [
        ("b", "done"),
        ("a", "done"),
    ]


def test_keeps_only_the_newest_jobs(tmp_path):
    path = tmp_path / "h.jsonl"
    history = JobHistory(path, keep=4)
    for number in range(6):
        history.record(_job(f"j{number}"))
    assert [e["id"] for e in history.list()] == ["j2", "j3", "j4", "j5"]
    assert len(path.read_text(encoding="utf-8").splitlines()) == 4


def test_skips_damaged_lines(tmp_path):
    path = tmp_path / "h.jsonl"
    path.write_text('{"id": "a", "status": "done"}\n{"id": "b", "sta\n[1]\n', encoding="utf-8")
    assert [e["id"] for e in JobHistory(path).list()] == ["a"]


def test_a_copy_does_not_change_the_history(tmp_path):
    history = JobHistory(tmp_path / "h.jsonl")
    history.record(_job("a"))
    history.list()[0]["status"] = "x"
    history.get("a")["status"] = "y"
    assert history.get("a")["status"] == "done"


def test_a_job_is_recorded_with_the_name_its_project_has_then(tmp_path):
    names = {1: "Cats"}
    history = JobHistory(tmp_path / "h.jsonl", project_name=lambda project_id: names.get(project_id, ""))
    history.record(_job("a"))
    names.clear()  # the project is deleted afterwards: the line keeps the name
    again = JobHistory(tmp_path / "h.jsonl")
    assert again.get("a")["project_name"] == "Cats"
    history.record(_job("b"))
    assert "project_name" not in history.get("b")  # a project that cannot be named adds nothing


def test_forget_takes_jobs_out_in_memory_and_on_disk(tmp_path):
    path = tmp_path / "h.jsonl"
    history = JobHistory(path)
    for job_id, status in (("a", "done"), ("b", "failed"), ("c", "done")):
        history.record(_job(job_id, status))
    assert history.forget(lambda e: e["status"] == "done") == ["a", "c"]
    assert [e["id"] for e in history.list()] == ["b"]
    assert [e["id"] for e in JobHistory(path).list()] == ["b"]
    assert history.forget(lambda e: False) == []
