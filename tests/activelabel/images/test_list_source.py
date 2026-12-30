"""Tests of the source of the image list (``activelabel.images.list_source``, #3646)."""

import pytest
from list_index_cases import IDS, built, forget_memory, write_project

from activelabel.images import list_index
from activelabel.images.list_source import open_source
from activelabel.images.manifest import Manifest
from activelabel.labels.model import load_annotations_readonly


@pytest.fixture(autouse=True)
def _installed(monkeypatch):
    monkeypatch.setattr(list_index, "DELAY_SECONDS", 0.0)
    list_index.install()
    yield
    list_index.uninstall()
    list_index.wait_idle(30)


def test_the_index_is_read_while_the_files_are_not_in_memory(tmp_path):
    write_project(tmp_path)
    built(tmp_path)
    forget_memory()
    assert open_source(tmp_path, Manifest(tmp_path)).snapshot is not None
    assert open_source(tmp_path, Manifest(tmp_path), index_ok=False).snapshot is None
    Manifest(tmp_path).all_readonly()
    load_annotations_readonly(tmp_path)
    assert open_source(tmp_path, Manifest(tmp_path)).snapshot is None  # both in memory: the files


def test_both_sources_give_the_same_facts_pages_and_names(tmp_path):
    write_project(tmp_path)
    built(tmp_path)
    forget_memory()
    from_index = open_source(tmp_path, Manifest(tmp_path))
    files = open_source(tmp_path, Manifest(tmp_path), index_ok=False)
    assert from_index.snapshot is not None
    assert from_index.facts(IDS) == files.facts(IDS)
    assert from_index.facts(IDS)[IDS[4]].drawing  # listed in progress, with a drawn label
    assert not from_index.facts(IDS)[IDS[5]].drawing  # listed, but without labels
    assert [r.id for r in from_index.records()] == [r.id for r in files.records()]
    page = [r for r in from_index.records() if r.id in (IDS[0], IDS[3])]
    records, labels = from_index.page(page)
    expected, every = files.page([r for r in files.records() if r.id in (IDS[0], IDS[3])])
    assert records == expected
    assert labels is not None and every is not None
    assert labels.images == {i: every.images[i] for i in (IDS[0], IDS[3])}
    assert from_index.names([IDS[1]]) == files.names([IDS[1]]) == {IDS[1]: "img_1.jpg"}
