from activelabel.core.progress import ignore_progress


def test_the_silent_reporter_takes_any_count_and_returns_nothing() -> None:
    assert ignore_progress(3, 10) is None
    assert ignore_progress(0, 0) is None
