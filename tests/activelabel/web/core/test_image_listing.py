"""Tests of the image list query shared by the routers (``activelabel.web.core.image_listing``)."""

import pytest
from api_client import make_client, upload
from list_index_cases import built, forget_memory, write_project
from sample_images import make_image

from activelabel.core import storage
from activelabel.datasets.store import DatasetStore
from activelabel.images import filters, list_index, list_snapshot
from activelabel.images.manifest import Manifest
from activelabel.labels import model as labels_model
from activelabel.labels.model import AnnotationSet, Label, save_annotations
from activelabel.labels.tasks import Task
from activelabel.web.core import facet_cache
from activelabel.web.core.errors import ApiError
from activelabel.web.core.image_listing import filtered_ids, split_sizes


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
    {"facets": 1, "parts_of": 9},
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


def _split_project(tmp_path, kfold=None):
    """A project with a dataset version of 30 images (class ``b`` on every third), then 4 images more."""
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection", "classes": ["a", "b"]})
    upload(client, 1, [make_image(tmp_path / f"in/{k}.png", seed=k) for k in range(30)])
    ids = [r.id for r in state.manifest(1).all()]
    images = {i: [Label("a" if k % 3 else "b", bbox=[0, 0, 0.5, 0.5])] for k, i in enumerate(ids)}
    save_annotations(state.store.dir(1), AnnotationSet(Task.DETECTION, ["a", "b"], images, {}))
    body = {"kfold": kfold, "split": {"train": 0, "val": 0, "test": 10}} if kfold else {}
    assert client.post("/api/projects/1/datasets", json=body).status_code == 200
    upload(client, 1, [make_image(tmp_path / f"later/{k}.png", seed=100 + k) for k in range(4)])
    return client, state, ids


def _split_facet(client, **query):
    answer = client.get("/api/projects/1/images", params={"facets": 1, "parts_of": 1, **query})
    assert answer.status_code == 200, answer.text
    return answer.json()["facets"]["split"]


def test_the_images_outside_a_version_are_a_part_of_their_own(tmp_path):
    client, state, ids = _split_project(tmp_path)
    outside = client.get("/api/projects/1/images", params={"dataset": 1, "part": "none"}).json()
    later = {r.id for r in state.manifest(1).all()} - set(ids)
    assert outside["total"] == 4 and {i["id"] for i in outside["items"]} == later


def test_the_parts_of_a_version_are_counted_among_the_images_the_other_filters_keep(tmp_path):
    client, _, _ = _split_project(tmp_path)
    assert _split_facet(client) == {"train": 21, "val": 6, "test": 3, "none": 4}
    assert _split_facet(client, dataset=1, part="val") == {"train": 21, "val": 6, "test": 3, "none": 4}
    picked = _split_facet(client, classes="b")  # 10 of the 30 annotated images, none of the new ones
    assert sum(picked.values()) == 10 and picked["none"] == 0
    assert sum(_split_facet(client, tags="nope").values()) == 0
    assert client.get("/api/projects/1/images", params={"facets": 1}).json()["facets"].get("split") is None


def test_the_folds_are_counted_and_a_version_that_is_gone_counts_nothing(tmp_path):
    client, state, ids = _split_project(tmp_path, kfold=3)
    assert _split_facet(client) == {"fold0": 9, "fold1": 9, "fold2": 9, "test": 3, "none": 4}
    assert _split_facet(client, parts_of=9) == {}
    DatasetStore(state.store.dir(1)).delete(1)
    assert split_sizes(state.store.dir(1), 1, ids) == {}
