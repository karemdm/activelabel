"""Tests of the creation and summary of training runs (``activelabel.web.core.training_runs``)."""

import pytest
from api_client import make_client
from dataset_cases import balanced, build, plan

from activelabel.datasets.leak_recheck import wait_for_checks
from activelabel.datasets.store import DatasetStore
from activelabel.images.manifest import Manifest
from activelabel.training.runs.store import RunStore
from activelabel.web.core.errors import status_of
from activelabel.web.core.training_runs import check_device, run_store, version_leak_alerts
from activelabel.workspace.projects import ProjectNotFound


def test_the_run_store_of_a_missing_project_is_refused(tmp_path):
    _, state = make_client(tmp_path)
    with pytest.raises(ProjectNotFound) as error:
        run_store(state, 99)
    assert (status_of(error.value), error.value.code) == (404, "project_not_found")


def test_the_default_device_is_accepted(tmp_path):
    _, state = make_client(tmp_path)
    assert check_device(state, None) == "auto"


def test_a_run_learns_that_its_version_has_near_duplicates_in_the_test_part(tmp_path):
    """A version made before the curation: once the hashes show shared images, the run is told (#2818)."""
    pdir, project = build(tmp_path, balanced(20))
    store = DatasetStore(pdir)
    store.create(plan(pdir, project))
    runs = RunStore(pdir)
    assert version_leak_alerts(runs, 1) == []  # only identical copies were compared: none
    Manifest(pdir).update({i: {"phash": "0" * 16} for i in Manifest(pdir).ids()})
    sizes = store.get(1)["sizes"]
    with_test = sizes["test"] * (sizes["train"] + sizes["val"])
    alert = {"code": "test_leaks", "params": {"pairs": with_test, "version": 1}}
    assert version_leak_alerts(runs, 1) == []  # the last saved report, while the check runs in the background
    assert wait_for_checks(30)
    assert version_leak_alerts(runs, 1) == [alert]
    assert version_leak_alerts(runs, 9) == []  # a version that does not exist
