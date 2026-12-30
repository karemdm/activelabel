"""The facet counts of the image list kept while no file of the project changed (#3243)."""

from __future__ import annotations

import os
import time
from functools import partial
from pathlib import Path

from api_client import make_client
from list_index_cases import built, forget_memory

from activelabel.images import list_index, list_snapshot
from activelabel.images.manifest import ImageRecord, Manifest
from activelabel.images.tags import set_tags
from activelabel.labels.model import AnnotationSet, Label, save_annotations
from activelabel.labels.tasks import Task
from activelabel.web.core import facet_cache, image_listing

URL = "/api/projects/1/images"


def _settle(folder: Path) -> None:
    """Put every file of the project a minute back, as in a project in use (counts are then kept)."""
    then = time.time() - 60
    for file in folder.glob("*.json"):
        os.utime(file, (then, then))


def _project(tmp_path: Path):
    """A detection project of four images: three with a cat, one with nothing."""
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection", "classes": ["cat", "dog"]})
    folder = state.store.dir(1)
    ids = [f"{k:016x}" for k in range(4)]
    stamp = "2026-01-01T00:00:00+00:00"
    Manifest(folder).save({i: ImageRecord(i, f"{i}.jpg", f"images/{i}.jpg", 64, 48, 10, stamp) for i in ids})
    labels = {i: [Label("cat", bbox=[0.1, 0.1, 0.2, 0.2])] for i in ids[:3]}
    save_annotations(folder, AnnotationSet(Task.DETECTION, ["cat", "dog"], labels, {}))
    client.get(URL)  # the first read puts the images in a task (tasks.json)
    _settle(folder)
    return client, state, folder, ids


def _counted(calls, real, *args, **kwargs):
    """The facet count of the image list, counting its calls."""
    calls.append(1)
    return real(*args, **kwargs)


def _counting(monkeypatch) -> list[int]:
    """Count the calls of the facet count of the image list."""
    calls: list[int] = []
    real = image_listing.filters.facets
    monkeypatch.setattr(image_listing.filters, "facets", partial(_counted, calls, real))
    return calls


def test_the_same_counts_asked_again_are_not_counted_again(tmp_path, monkeypatch):
    client, _, _, _ = _project(tmp_path)
    calls = _counting(monkeypatch)
    first = client.get(URL, params={"facets": 1, "limit": 1}).json()
    assert first["facets"]["classes"] == {"cat": 3, "dog": 0} and len(calls) == 1
    again = client.get(URL, params={"facets": 1, "limit": 2, "offset": 1}).json()  # another page: same counts
    assert again["facets"] == first["facets"] and again["total"] == 4 and len(again["items"]) == 2
    assert len(calls) == 1
    filtered = client.get(URL, params={"facets": 1, "classes": "cat", "limit": 1}).json()
    assert len(calls) == 2 and filtered["total"] == 3  # other filters: counted


def test_a_change_of_the_labels_counts_again_at_once(tmp_path):
    client, _, folder, ids = _project(tmp_path)
    assert client.get(URL, params={"facets": 1}).json()["facets"]["classes"] == {"cat": 3, "dog": 0}
    labels = {i: [Label("dog", bbox=[0.1, 0.1, 0.2, 0.2])] for i in ids}
    save_annotations(folder, AnnotationSet(Task.DETECTION, ["cat", "dog"], labels, {}))
    after = client.get(URL, params={"facets": 1}).json()["facets"]
    assert after["classes"] == {"cat": 0, "dog": 4} and after["annotated"]["yes"] == 4


def test_a_tag_and_an_exclusion_count_again_at_once(tmp_path):
    client, _, folder, ids = _project(tmp_path)
    assert client.get(URL, params={"facets": 1}).json()["facets"]["tags"] == {}
    set_tags(folder, {ids[0]: ["blurry"]})
    assert client.get(URL, params={"facets": 1}).json()["facets"]["tags"] == {"blurry": 1}
    _settle(folder)
    client.get(URL, params={"facets": 1})  # kept again
    client.post("/api/projects/1/images/exclude", json={"ids": [ids[0]]})
    after = client.get(URL, params={"facets": 1}).json()
    assert after["total"] == 3 and after["facets"]["tags"] == {} and after["facets"]["classes"]["cat"] == 2


def test_counts_are_not_kept_while_a_file_just_changed(tmp_path, monkeypatch):
    """A second write in the same tick of the file clock, of the same size, would look unchanged."""
    client, _, folder, _ = _project(tmp_path)
    os.utime(folder / "annotations.json")  # changed now
    calls = _counting(monkeypatch)
    client.get(URL, params={"facets": 1})
    client.get(URL, params={"facets": 1})
    assert len(calls) == 2  # nothing was kept: counted again


def test_the_kept_counts_are_a_copy_and_their_number_is_bounded(tmp_path, monkeypatch):
    monkeypatch.setattr(facet_cache, "MAX_KEPT", 2)
    stamps = facet_cache.signature(tmp_path)
    facet_cache.keep(tmp_path, "a", stamps, {"classes": {"cat": 1}})
    _, got = facet_cache.lookup(tmp_path, "a")
    assert got == {"classes": {"cat": 1}}
    got["classes"]["cat"] = 9
    assert facet_cache.lookup(tmp_path, "a")[1] == {"classes": {"cat": 1}}
    facet_cache.keep(tmp_path, "b", stamps, {})
    facet_cache.keep(tmp_path, "c", stamps, {})
    assert facet_cache.lookup(tmp_path, "a")[1] is None and facet_cache.lookup(tmp_path, "c")[1] == {}


def test_counts_kept_in_the_index_of_the_list_outlive_the_memory(tmp_path, monkeypatch):
    client, _, folder, _ = _project(tmp_path)
    monkeypatch.setattr(list_index, "DELAY_SECONDS", 0.0)
    list_index.install()
    try:
        built(folder)
        calls = _counting(monkeypatch)
        first = client.get(URL, params={"facets": 1, "limit": 1}).json()["facets"]
        facet_cache._KEPT.clear()  # as after a start of the server
        assert client.get(URL, params={"facets": 1, "limit": 1}).json()["facets"] == first
        assert len(calls) == 1
    finally:
        list_index.uninstall()
        list_index.wait_idle(30)


def _not_read(*_args, **_kwargs):
    """Stand in for a read of every image, which a plain page with saved counts must not need."""
    raise AssertionError("every image was read")


def test_a_plain_page_with_saved_counts_reads_only_its_window_of_the_index(tmp_path, monkeypatch):
    """#3940: after a start, the first page of the gallery with its counts does not read every image."""
    client, _, folder, _ = _project(tmp_path)
    monkeypatch.setattr(list_index, "DELAY_SECONDS", 0.0)
    list_index.install()
    try:
        built(folder)
        params = {"facets": 1, "limit": 2, "offset": 1}
        first = client.get(URL, params=params).json()
        facet_cache._KEPT.clear()  # as after a start of the server
        forget_memory()
        monkeypatch.setattr(list_snapshot.Snapshot, "light_records", _not_read)
        assert client.get(URL, params=params).json() == first
        assert first["total"] == 4 and len(first["items"]) == 2
    finally:
        list_index.uninstall()
        list_index.wait_idle(30)
