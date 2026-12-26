"""Tests of the CVAT status of the linked tasks (``activelabel.web.core.remote_status``)."""

import threading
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


def test_a_new_read_of_a_project_replaces_the_one_of_its_older_sync(monkeypatch):
    cache = {}
    monkeypatch.setattr(remote_status, "_remote_cache", cache)
    remote_status._remember((1, "7@a"), {"x": 1})
    remote_status._remember((2, "9@a"), {})
    remote_status._remember((1, "7@b"), {"x": 2})
    assert sorted(cache) == [(1, "7@b"), (2, "9@a")]


def _hammer_the_cache(n, errors):
    """Remember and forget entries of the cache in a loop; any failure is collected in ``errors``."""
    try:
        for i in range(300):
            remote_status._remember((n, str(i)), {})
            remote_status.forget_remote((n + 1) % 4)
    except Exception as exc:  # noqa: BLE001 - the test collects any failure
        errors.append(exc)


def test_threads_can_remember_and_forget_at_once(monkeypatch):
    monkeypatch.setattr(remote_status, "_remote_cache", {})
    errors = []
    threads = [threading.Thread(target=_hammer_the_cache, args=(n, errors)) for n in range(4)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert errors == []
