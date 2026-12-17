"""Tests of the creation and summary of training runs (``activelabel.web.core.training_runs``)."""

import pytest
from api_client import make_client

from activelabel.web.core.errors import ApiError
from activelabel.web.core.training_runs import check_device, run_store


def test_the_run_store_of_a_missing_project_is_refused(tmp_path):
    _, state = make_client(tmp_path)
    with pytest.raises(ApiError) as error:
        run_store(state, 99)
    assert error.value.status_code == 404


def test_the_default_device_is_accepted(tmp_path):
    _, state = make_client(tmp_path)
    assert check_device(state, None) == "auto"
