"""Tests of one page of the task list (``activelabel.web.core.task_page``)."""

import pytest

from activelabel.web.core.task_page import (
    folded,
    id_list,
    in_state,
    job_page,
    matches,
    natural,
    progress_state,
    task_page,
    without_jobs,
)


def _task(i, name, active=4, annotated=0, jobs=1, at=None):
    view = {"id": i, "name": name, "active": active, "annotated": annotated, "job_count": jobs, "jobs": []}
    if at:
        view["last_session"] = {"at": at}
    return view


def test_a_search_ignores_case_and_accents_and_finds_an_id():
    assert folded("Árvore ÇA") == "arvore ca"
    task = _task(12, "Rua São Paulo")
    assert matches(task, "sao") and matches(task, "  ") and matches(task, "#12") and matches(task, "12")
    assert not matches(task, "13") and not matches(task, "rio")


def test_the_progress_state_of_a_task():
    assert progress_state({"active": 4, "annotated": 4}) == "done"
    assert progress_state({"active": 4, "annotated": 1}) == "partial"
    assert progress_state({"active": 4, "annotated": 0}) == "todo"
    assert progress_state({"active": 0, "annotated": 0}) == "todo"


def test_a_page_is_searched_filtered_sorted_and_cut():
    views = [_task(i, f"Task {i}", annotated=i % 3, jobs=10 - i) for i in range(1, 10)]
    page, total = task_page(views, offset=2, limit=3)
    assert [v["id"] for v in page] == [3, 4, 5] and total == 9
    page, total = task_page(views, sort="jobs", limit=2)
    assert [v["id"] for v in page] == [9, 8] and total == 9
    page, total = task_page(views, sort="name", desc=True, limit=1)
    assert page[0]["id"] == 9
    page, total = task_page(views, state="todo")
    assert [v["id"] for v in page] == [3, 6, 9] and total == 3
    page, total = task_page(views, query="task 1")
    assert [v["id"] for v in page] == [1]
    assert [v["id"] for v in task_page(views, desc=True, limit=2)[0]] == [9, 8]


def test_tasks_are_sorted_by_progress_and_by_their_last_edit():
    views = [
        _task(1, "A", annotated=1),
        _task(2, "B", annotated=4, at="2026-01-02"),
        _task(3, "C", at="2026-01-01"),
    ]
    assert [v["id"] for v in task_page(views, sort="progress", desc=True)[0]] == [2, 1, 3]
    assert [v["id"] for v in task_page(views, sort="edited", desc=True)[0]] == [2, 3, 1]


def test_an_unknown_sort_or_state_is_refused():
    with pytest.raises(ValueError, match="sort"):
        task_page([], sort="colour")
    with pytest.raises(ValueError, match="state"):
        task_page([], state="maybe")
    with pytest.raises(ValueError, match="state"):
        job_page([], state="maybe")


def test_jobs_are_searched_by_number_and_cut():
    jobs = [{"n": n, "active": 2, "annotated": 2 if n == 13 else 0} for n in range(1, 31)]
    page, total = job_page(jobs, query="3")
    assert [j["n"] for j in page] == [3, 13, 23, 30] and total == 4
    page, total = job_page(jobs, state="done")
    assert [j["n"] for j in page] == [13]
    page, total = job_page(jobs, offset=10, limit=5)
    assert [j["n"] for j in page] == [11, 12, 13, 14, 15] and total == 30


def test_a_task_without_its_jobs_and_a_list_of_ids():
    assert "jobs" not in without_jobs(_task(1, "A")) and without_jobs(_task(1, "A"))["job_count"] == 1
    assert id_list("3, 7,3,,12") == [3, 7, 12]
    with pytest.raises(ValueError, match="task id"):
        id_list("3,x")


def test_natural_sorts_numbers_inside_names_as_numbers_any_case_or_accent():
    """#1701: "Task 2" comes before "Task 10", as the table sorted its rows before paging."""
    names = ["Task 10", "task 2", "Task 1", "Ébano", "abc", "Task 1b"]
    assert sorted(names, key=natural) == ["abc", "Ébano", "Task 1", "Task 1b", "task 2", "Task 10"]
    views = [_task(i, f"Task {i}") for i in (10, 2, 1)]
    assert [v["id"] for v in task_page(views, sort="name")[0]] == [1, 2, 10]


def test_missing_keeps_what_has_images_left_to_annotate():
    """The Annotate tab filters on "missing": partial and not started, never done or empty (#2296)."""
    todo, partial, done, empty = (
        {"active": 4, "annotated": 0},
        {"active": 4, "annotated": 1},
        {"active": 4, "annotated": 4},
        {"active": 0, "annotated": 0},
    )
    assert [in_state(v, "missing") for v in (todo, partial, done, empty)] == [True, True, False, False]
    assert all(in_state(v, "") for v in (todo, done, empty))
    views = [{"id": i, "name": f"T{i}", **v} for i, v in enumerate((todo, partial, done, empty), 1)]
    page, total = task_page(views, state="missing")
    assert [v["id"] for v in page] == [1, 2] and total == 2
    jobs = [{"n": 1, **done}, {"n": 2, **partial}]
    assert job_page(jobs, state="missing") == ([jobs[1]], 1)
