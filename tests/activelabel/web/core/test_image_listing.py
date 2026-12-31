"""Tests of the image list query shared by the routers (``activelabel.web.core.image_listing``)."""

import pytest
from api_client import make_client, upload
from list_index_cases import built, forget_memory, write_project
from sample_images import make_image

from activelabel.core import storage
from activelabel.images import filters, list_index, list_snapshot
from activelabel.images.manifest import Manifest
from activelabel.labels import model as labels_model
from activelabel.web.core import facet_cache
from activelabel.web.core.errors import ApiError
from activelabel.web.core.image_listing import filtered_ids


def test_filtered_ids_answer_every_image_the_filter_keeps(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    upload(client, 1, [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(3)])
    assert sorted(filtered_ids(state, 1, {})) == sorted(state.manifest(1).ids())
    assert filtered_ids(state, 1, {"name": "0.png"}) == [
        r.id for r in state.manifest(1).active() if r.name == "0.png"
    ]


def test_filtered_ids_refuse_an_unknown_filter_and_a_missing_task(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    with pytest.raises(ApiError) as unknown:
        filtered_ids(state, 1, {"nope": 1})
    assert unknown.value.code == "filter_invalid"
    with pytest.raises(ApiError) as task:
        filtered_ids(state, 1, {"task": 9})
    assert (task.value.status_code, task.value.code) == (404, "task_not_found")


def test_filtered_ids_refuse_a_value_the_list_would_refuse(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    for wanted in ({"status": "bogus"}, {"sort": "x"}, {"objects_min": -1}, {"limit": 0}, {"task": "abc"}):
        with pytest.raises(ApiError) as bad:
            filtered_ids(state, 1, wanted)
        assert bad.value.code == "filter_invalid"
    assert filtered_ids(state, 1, {"ids": ["nope"], "status": "all", "classes": ["a", "b"]}) == []


QUERIES = [
    {},
    {"status": "excluded"},
    {"facets": 1},
    {"classes": "cat", "facets": 1},
    {"annotated": "no"},
    {"sort": "objects"},
    {"task": 1, "job": 2},
    {"tags": "look", "ids_only": 1},
    {"offset": 2, "limit": 3},
]


def _listed(client, query: dict) -> dict:
    """The answer of the image list after the process forgot what it kept of the files."""
    list_index.wait_idle(30)
    forget_memory()
    facet_cache._KEPT.clear()
    filters._MEMO.clear()
    storage._READS.clear()
    return client.get("/api/projects/1/images", params=query).json()


def _indexed_project(tmp_path, monkeypatch):
    """A project of the image list cases, served by a client with the index of the list in use."""
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection", "classes": ["cat", "dog"]})
    folder = state.store.dir(1)
    write_project(folder)
    monkeypatch.setattr(list_index, "DELAY_SECONDS", 0.0)
    list_index.install()
    built(folder)
    return client, folder


@pytest.mark.parametrize("query", QUERIES)
def test_the_list_answers_the_same_from_the_index_and_from_the_files(tmp_path, monkeypatch, query):
    client, _ = _indexed_project(tmp_path, monkeypatch)
    try:
        indexed = _listed(client, query)
        assert indexed["total"] > 0, indexed
        list_index.uninstall()
        assert indexed == _listed(client, query)
    finally:
        list_index.uninstall()


CLASS_QUERIES = [
    {"classes": "cat", "facets": 1},
    {"classes": "dog", "facets": 1, "status": "all"},
    {"classes": "cat,dog", "facets": 1, "offset": 1, "limit": 1},
    {"classes": "dog", "facets": 1, "status": "excluded"},
    {"classes": "bird", "facets": 1},
    {"classes": "cat"},
]


@pytest.mark.parametrize("query", CLASS_QUERIES)
def test_a_saved_class_filter_reads_a_window_and_answers_as_the_files(tmp_path, monkeypatch, query):
    client, _ = _indexed_project(tmp_path, monkeypatch)
    try:
        _listed(client, query)  # the counts are saved in the index
        list_index.wait_idle(30)
        forget_memory()
        facet_cache._KEPT.clear()
        storage._READS.clear()
        monkeypatch.setattr(list_snapshot.Snapshot, "_facts", _no_parse)  # #4044: no fact of every image
        monkeypatch.setattr(list_snapshot.Snapshot, "light_records", _no_parse)
        indexed = client.get("/api/projects/1/images", params=query).json()
        monkeypatch.undo()
        list_index.uninstall()
        assert indexed == _listed(client, query)
    finally:
        list_index.uninstall()


def _no_parse(*_args, **_kwargs):
    """Stand in for a parse of a big project file, which a fresh process must not need."""
    raise AssertionError("images.json or annotations.json was parsed")


def test_a_fresh_process_lists_a_page_without_parsing_the_big_files(tmp_path, monkeypatch):
    client, _ = _indexed_project(tmp_path, monkeypatch)
    try:
        expected = _listed(client, {})
        assert expected["total"] == 7
        list_index.wait_idle(30)
        forget_memory()
        storage._READS.clear()
        monkeypatch.setattr(Manifest, "_parsed", _no_parse)
        monkeypatch.setattr(labels_model, "_parsed_set", _no_parse)
        assert client.get("/api/projects/1/images").json() == expected
    finally:
        list_index.uninstall()
