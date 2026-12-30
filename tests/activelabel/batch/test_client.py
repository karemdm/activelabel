"""Tests of the client of the batch commands (``activelabel.batch.client``)."""

import httpx
import pytest

from activelabel.batch import client as batch_client
from activelabel.batch.client import BatchClient, BatchError


def _client(handler) -> BatchClient:
    return BatchClient(httpx.Client(base_url="http://fake", transport=httpx.MockTransport(handler)))


def test_the_server_address_comes_from_the_option_then_the_environment(monkeypatch):
    monkeypatch.setenv("ACTIVELABEL_SERVER_URL", "http://example:1/")
    assert batch_client.server_url(None) == "http://example:1"
    monkeypatch.delenv("ACTIVELABEL_SERVER_URL")
    assert batch_client.server_url(None) == batch_client.DEFAULT_SERVER


def test_a_project_is_found_by_its_number_or_its_exact_name():
    projects = [{"id": 1, "name": "Flowers"}, {"id": 2, "name": "Roses"}, {"id": 3, "name": "Roses"}]
    client = _client(lambda request: httpx.Response(200, json=projects))
    assert client.project_id("1") == 1 and client.project_id("Flowers") == 1
    with pytest.raises(BatchError, match="2 projects are named 'Roses'"):
        client.project_id("Roses")
    with pytest.raises(BatchError, match="no project 'Tulips'"):
        client.project_id("Tulips")


def test_download_writes_the_file_and_leaves_no_partial_one(tmp_path):
    client = _client(lambda request: httpx.Response(200, content=b"zip"))
    target = tmp_path / "out.zip"
    client.download("/x", target)
    assert target.read_bytes() == b"zip"
    assert [p.name for p in tmp_path.iterdir()] == ["out.zip"]


def test_follow_tells_each_change_and_returns_the_finished_state():
    states = iter(
        [{"status": "running", "done": 1, "total": 2}, {"status": "running", "done": 1, "total": 2}]
        + [{"status": "done", "done": 2, "total": 2}]
    )
    lines: list[str] = []
    last = BatchClient.follow(lambda: next(states), lines.append, 0)
    assert last["status"] == "done"
    assert lines == ["running 1/2", "done 2/2"]
