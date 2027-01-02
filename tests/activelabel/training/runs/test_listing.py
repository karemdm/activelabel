from datetime import UTC, datetime

from activelabel.training.runs.listing import (
    RunQuery,
    all_tags,
    best_run,
    duration_ms,
    is_stopped,
    lead_run,
    matches,
    page_of,
    slim,
    summary,
)

NOW = datetime(2026, 1, 1, 12, 0, tzinfo=UTC)


def run(number, status="done", **fields):
    return {
        "number": number,
        "status": status,
        "name": "",
        "note": "",
        "tags": [],
        "started": "2026-01-01T10:00:00+00:00",
        "finished": "2026-01-01T10:01:00+00:00" if status not in ("queued", "running") else None,
        **fields,
    }


RUNS = [
    run(5, "running", name="big", tags=["yolo"], best={"value": 0.9}),
    run(4, "queued"),
    run(3, best={"value": 0.7}, note="lr 0.01", tags=["small", "yolo"], model_number=1),
    run(2, "failed"),
    run(1, best={"value": 0.8}, name="first"),
]


def test_matches_words_status_and_tags():
    assert [r["number"] for r in RUNS if matches(r, RunQuery(text="LR"))] == [3]
    assert [r["number"] for r in RUNS if matches(r, RunQuery(text="#2"))] == [2]
    assert [r["number"] for r in RUNS if matches(r, RunQuery(tags=("yolo", "small")))] == [3]
    assert [r["number"] for r in RUNS if matches(r, RunQuery(status="active"))] == [5, 4]
    assert [r["number"] for r in RUNS if matches(r, RunQuery(status="failed"))] == [2]


def test_page_sorts_pages_and_counts_the_matches():
    page, matched = page_of(RUNS, RunQuery(offset=1, limit=2), NOW)
    assert [r["number"] for r in page] == [4, 3] and matched == 5
    page, _ = page_of(RUNS, RunQuery(sort="best", descending=True), NOW)
    assert [r["number"] for r in page] == [5, 1, 3, 4, 2]  # no value last, in both directions
    page, _ = page_of(RUNS, RunQuery(sort="best", descending=False), NOW)
    assert [r["number"] for r in page] == [3, 1, 5, 4, 2]
    page, _ = page_of(RUNS, RunQuery(sort="status", descending=False), NOW)
    assert [r["number"] for r in page] == [5, 4, 3, 1, 2]
    page, matched = page_of(RUNS, RunQuery(text="nothing"), NOW)
    assert page == [] and matched == 0


def test_duration_leaves_out_the_environment_and_an_open_end():
    assert duration_ms(RUNS[2]) == 60000
    assert duration_ms(RUNS[0]) is None  # still training, no time to count to
    assert duration_ms(RUNS[0], NOW) == 2 * 3600 * 1000
    assert duration_ms({**RUNS[0], "phase": "environment"}, NOW) is None
    assert duration_ms({"started": "not a time"}) is None


def test_a_resumed_run_counts_what_it_trained_before_and_a_queued_one_has_no_duration():
    resumed = run(
        6, started="2026-01-01T11:00:00+00:00", finished="2026-01-01T11:01:00+00:00", trained_before_ms=266000
    )
    assert duration_ms(resumed) == 60000 + 266000
    assert duration_ms({**resumed, "status": "queued", "finished": None}, NOW) is None  # waiting to resume


def test_a_resume_stopped_before_it_trained_keeps_only_what_it_trained_before():
    """#4525: canceled in the queue or failed in its install, the resume adds neither the wait nor twice."""
    stopped = run(
        6, status="cancelled", started=None, finished="2026-01-03T11:00:00+00:00", trained_before_ms=266000
    )
    assert duration_ms(stopped) == 266000
    assert duration_ms({**stopped, "trained_before_ms": 0}) is None


def test_best_needs_one_metric_and_a_finished_run():
    assert best_run(RUNS, lambda r: "accuracy")["number"] == 1  # 0.9 is still training
    assert best_run(RUNS, lambda r: "accuracy" if r["number"] != 3 else "f1") is None


def accuracy(_run):
    return "accuracy"


def test_lead_is_the_best_finished_run_not_saved_with_its_weights():
    """#3051: the best value leads, the newest on a tie; a run that did not learn never leads."""
    assert lead_run(RUNS, accuracy) == 1
    assert lead_run([*RUNS, run(6, has_weights=False, best={"value": 0.95})], accuracy) == 1
    assert lead_run([run(7, model_number=2, best={"value": 0.5})], accuracy) is None
    ranked = [run(4, best={"value": 0.0}), run(3, best={"value": 0.54}), run(2, best={"value": 0.54}), run(1)]
    assert lead_run(ranked, accuracy) == 3  # 0.0 and no value never lead; the tie goes to the newest
    assert lead_run([run(2, best={"value": 0.0}), run(1, best={"value": float("nan")})], accuracy) is None
    errors = [run(2, best={"value": 0.4}), run(1, best={"value": 0.2})]
    assert lead_run(errors, lambda r: "rmse") == 1  # an error ranks the lowest first
    assert lead_run(errors, lambda r: "rmse" if r["number"] == 1 else "mae") == 2  # no rank: the newest


def test_summary_of_every_run():
    out = summary(RUNS, lambda r: "accuracy")
    assert out["total"] == 5 and out["counts"] == {"running": 1, "queued": 1, "done": 2, "failed": 1}
    assert out["stopped"] == 1
    assert out["active"] == [5, 4] and out["tags"] == all_tags(RUNS) == ["small", "yolo"]
    assert out["best"]["number"] == 1 and out["lead"] == 1
    assert out["time"] == {"ms": 3 * 60000, "timed": 3}
    assert out["time_done"] == {
        "ms": 2 * 60000,
        "timed": 2,
    }  # the failed run is not a training for the average (#3643)


def test_a_stopped_run_was_canceled_or_failed_and_not_paused():
    assert is_stopped(run(1, "failed")) and is_stopped(run(2, "cancelled"))
    assert not is_stopped(run(3, "cancelled", paused=True))
    assert not any(is_stopped(run(4, status)) for status in ("done", "queued", "running"))


def test_slim_keeps_the_details_of_an_active_run_only():
    heavy = {"packages": {"torch": "2"}, "setup": {"amp": False}, "device": {}}
    assert "packages" not in slim(run(1, **heavy)) and slim(run(1, **heavy))["number"] == 1
    assert slim(run(2, "running", **heavy))["setup"] == {"amp": False}


def test_best_is_one_rule_a_failed_run_never_wins_and_an_error_ranks_lowest_first():
    runs = [run(3, "failed", best={"value": 0.99}), run(2, best={"value": 0.6}), run(1, best={"value": 0.4})]
    assert best_run(runs, lambda r: "accuracy")["number"] == 2  # 0.99 is a failed run (#1934)
    assert best_run(runs, lambda r: "mae")["number"] == 1


def test_sort_by_best_puts_the_runs_under_the_floor_after_the_others():
    runs = [
        run(1, best={"value": 0.9, "short": True}),
        run(2, best={"value": 0.6}),
        run(3, best={"value": 0.8}),
        run(4),
    ]
    for descending in (True, False):
        page, _ = page_of(runs, RunQuery(sort="best", descending=descending), NOW)
        assert [r["number"] for r in page][2:] == [1, 4]
