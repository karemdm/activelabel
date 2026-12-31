"""The time limit of the model processes kept in the settings of the workspace (#4057)."""

import pytest

from activelabel.jobs import time_limit


def test_there_is_no_limit_until_one_is_set(tmp_path):
    assert time_limit.minutes(tmp_path) == 0
    assert time_limit.no_limit() == 0


def test_a_limit_is_kept_beside_the_other_settings(tmp_path):
    (tmp_path / time_limit.SETTINGS_FILE).write_text('{"weights_cache": {"enabled": true}}', encoding="utf-8")
    assert time_limit.set_minutes(tmp_path, 30) == 30
    assert time_limit.minutes(tmp_path) == 30
    text = (tmp_path / time_limit.SETTINGS_FILE).read_text(encoding="utf-8")
    assert "weights_cache" in text


@pytest.mark.parametrize("value", [-1, time_limit.MAX_MINUTES + 1])
def test_a_limit_out_of_range_is_refused_and_not_written(tmp_path, value):
    with pytest.raises(ValueError):
        time_limit.set_minutes(tmp_path, value)
    assert not (tmp_path / time_limit.SETTINGS_FILE).exists()


@pytest.mark.parametrize(
    "text", ['{"job_limit": {"minutes": "5"}}', '{"job_limit": {"minutes": true}}', '{"job_limit": 5}', "{"]
)
def test_a_value_that_is_not_minutes_or_a_damaged_file_is_no_limit(tmp_path, text):
    (tmp_path / time_limit.SETTINGS_FILE).write_text(text, encoding="utf-8")
    assert time_limit.minutes(tmp_path) == 0


def test_a_value_past_the_highest_is_read_as_the_highest(tmp_path):
    (tmp_path / time_limit.SETTINGS_FILE).write_text('{"job_limit": {"minutes": 99999}}', encoding="utf-8")
    assert time_limit.minutes(tmp_path) == time_limit.MAX_MINUTES


def test_the_failure_names_its_code_and_the_minutes():
    failure = time_limit.TimeLimitReached(5)
    assert (failure.code, failure.params) == (time_limit.CODE, {"minutes": 5})
