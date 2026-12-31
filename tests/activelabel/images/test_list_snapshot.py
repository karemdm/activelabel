"""Tests of the reading of the index of the image list (``activelabel.images.list_snapshot``, #3646)."""

import sqlite3

import pytest
from list_index_cases import IDS, built, write_project

from activelabel.images import filters, list_index, list_snapshot
from activelabel.labels.model import Label, load_annotations, save_annotations


@pytest.fixture(autouse=True)
def _installed(monkeypatch):
    monkeypatch.setattr(list_index, "DELAY_SECONDS", 0.0)
    list_index.install()
    yield
    list_index.uninstall()
    list_index.wait_idle(30)


def test_a_window_counts_one_status_and_gives_a_slice_in_order(tmp_path):
    write_project(tmp_path)
    snapshot = built(tmp_path)
    total, page = snapshot.window("active", 2, 3)
    assert total == 7
    assert [r.id for r in page] == [IDS[3], IDS[4], IDS[5]]
    assert snapshot.window("excluded", 0, 10)[0] == 1
    assert [r.id for r in snapshot.window("all", 7, 10)[1]] == [IDS[7]]


def test_a_window_of_some_classes_keeps_what_the_class_filter_keeps(tmp_path):
    write_project(tmp_path)
    snapshot = built(tmp_path)
    facts = snapshot.facts(IDS)
    for status in ("active", "excluded", "all"):
        for picked in ({"cat"}, {"dog"}, {"cat", "dog"}, {"bird"}):
            wanted = filters.ImageFilter(classes=frozenset(picked))
            total, page = snapshot.window(status, 0, 10, frozenset(picked))
            expected = [
                r.id
                for r in snapshot.light_records()
                if (status == "all" or r.status == status) and filters.keeps(wanted, facts[r.id])
            ]
            assert (total, [r.id for r in page]) == (len(expected), expected), (status, picked)
    # the pre-annotation of image 3 is not a class of it; the slice is taken after the filter
    total, page = snapshot.window("active", 1, 5, frozenset({"cat"}))
    assert (total, [r.id for r in page]) == (2, [IDS[4]])


def test_the_names_of_some_images(tmp_path):
    write_project(tmp_path)
    assert built(tmp_path).names([IDS[2], "nope", IDS[2]]) == {IDS[2]: "img_2.jpg"}


def test_the_decoded_rows_are_kept_and_a_save_carries_the_facts_over(tmp_path):
    write_project(tmp_path)
    snapshot = built(tmp_path)
    assert snapshot.light_records() is snapshot.light_records()
    snapshot.facts(IDS)
    with sqlite3.connect(snapshot.path) as connection:  # a read of the rows again would see this
        connection.execute("UPDATE images SET facts = '[9, 0, 0, [], []]'")
    connection.close()
    assert snapshot.facts([IDS[0]])[IDS[0]].objects == 2
    annotations = load_annotations(tmp_path)
    annotations.images[IDS[0]] = []
    save_annotations(tmp_path, annotations, handed_over=True, changed=[IDS[0]])
    fresh = list_index.open_fresh(tmp_path)
    assert fresh is not None
    assert fresh.facts([IDS[0], IDS[5]]) == {IDS[0]: filters.Facts(reviewed=True), IDS[5]: filters.Facts()}
    assert IDS[0] not in fresh.drawn()


def test_labels_updated_drops_kept_facts_of_another_version(tmp_path):
    write_project(tmp_path)
    snapshot = built(tmp_path)
    snapshot.facts(IDS)
    list_snapshot.labels_updated(snapshot.path, "other", "after", {IDS[0]: ("[1, 0, 0, [], []]", True)})
    assert snapshot.path not in list_snapshot._FACTS


def test_decode_facts_reads_what_the_index_stores():
    labels = [Label("cat", bbox=[0, 0, 0.5, 0.5]), Label("dog", bbox=[0, 0, 0.01, 0.01])]
    facts = filters.facts_of(labels, None)
    assert list_snapshot.decode_facts(list_index._encode_facts(facts)) == facts
