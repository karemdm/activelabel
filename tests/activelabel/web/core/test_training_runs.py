"""Tests of the creation and summary of training runs (``activelabel.web.core.training_runs``)."""

import pytest
from api_client import make_client

from activelabel.web.core.errors import status_of
from activelabel.web.core.training_runs import check_device, run_store
from activelabel.workspace.projects import ProjectNotFound


def test_the_run_store_of_a_missing_project_is_refused(tmp_path):
    _, state = make_client(tmp_path)
    with pytest.raises(ProjectNotFound) as error:
        run_store(state, 99)
    assert (status_of(error.value), error.value.code) == (404, "project_not_found")


def test_the_default_device_is_accepted(tmp_path):
    _, state = make_client(tmp_path)
    assert check_device(state, None) == "auto"
