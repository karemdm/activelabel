"""Tests of the CVAT status of the linked tasks (``activelabel.web.core.remote_status``)."""

import time

from api_client import make_client

from activelabel.web.core import remote_status


def test_forget_remote_drops_only_the_cache_of_that_project(tmp_path, monkeypatch):
    cache = {(1, "a"): (time.monotonic(), {}), (2, "b"): (time.monotonic(), {})}
    monkeypatch.setattr(remote_status, "_remote_cache", cache)
    remote_status.forget_remote(1)
    assert list(cache) == [(2, "b")]


def test_a_project_not_linked_to_cvat_has_no_remote_status(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    assert remote_status.remote_status(state, 1) == {}
