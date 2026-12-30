"""Tests of the index of the image list (``activelabel.images.list_index``, #3646)."""

import pytest
from list_index_cases import IDS, built, forget_memory, settle, write_project

from activelabel.core.storage import write_json
from activelabel.images import filters, list_index, list_snapshot
from activelabel.images.manifest import Manifest
from activelabel.labels.model import Label, load_annotations, load_annotations_readonly, save_annotations


@pytest.fixture(autouse=True)
def _installed(monkeypatch):
    monkeypatch.setattr(list_index, "DELAY_SECONDS", 0.0)
    list_index.install()
    yield
    list_index.uninstall()
    list_index.wait_idle(30)


def test_the_index_holds_what_the_files_hold(tmp_path):
    write_project(tmp_path)
    snapshot = built(tmp_path)
    full = Manifest(tmp_path).all()
    light = snapshot.light_records()
    assert [(r.id, r.status, r.name, r.added, r.issues, r.aliases) for r in light] == [
        (r.id, r.status, r.name, r.added, r.issues, r.aliases) for r in full
    ]
    annotations = load_annotations_readonly(tmp_path)
    assert snapshot.facts(IDS) == filters.facts_for(annotations, IDS)
    assert snapshot.drawn() == {IDS[0], IDS[1], IDS[4]}
    records, labels = snapshot.page([IDS[3], IDS[0], IDS[6]])
    assert records == [full[3], full[0], full[6]]
    assert labels is not None and labels.classes == ["cat", "dog"]
    assert labels.images == {i: annotations.images[i] for i in (IDS[3], IDS[0])}


def test_a_save_of_one_image_updates_its_row_and_the_index_stays_fresh(tmp_path):
    write_project(tmp_path)
    built(tmp_path)
    annotations = load_annotations(tmp_path)
    annotations.images[IDS[6]] = [Label("dog", bbox=[0.1, 0.1, 0.2, 0.2])]
    save_annotations(tmp_path, annotations, handed_over=True, changed=[IDS[6]])
    snapshot = list_index.open_fresh(tmp_path)
    assert snapshot is not None  # no rebuild needed: the row was written with the save
    assert snapshot.facts([IDS[6]])[IDS[6]].classes == frozenset({"dog"})
    assert snapshot.page([IDS[6]])[1].images[IDS[6]] == annotations.images[IDS[6]]


def test_a_change_the_hooks_did_not_see_leaves_the_index_stale_until_it_is_made_again(tmp_path):
    write_project(tmp_path)
    built(tmp_path)
    items = [dict(item) for item in Manifest(tmp_path).items_readonly()]
    items[0]["name"] = "renamed.jpg"
    write_json(tmp_path / "images.json", items, indent=None)  # not through Manifest.save
    assert list_index.open_fresh(tmp_path) is None
    assert list_index.fresh_ids(tmp_path) is None
    settle(tmp_path)
    assert list_index.wait_idle(30)
    snapshot = list_index.open_fresh(tmp_path)
    assert snapshot is not None and snapshot.light_records()[0].name == "renamed.jpg"


def test_the_worker_makes_a_missing_index(tmp_path):
    write_project(tmp_path)
    assert list_index.open_fresh(tmp_path) is None  # asks the worker
    assert list_index.wait_idle(30)
    assert list_index.open_fresh(tmp_path) is not None


def test_the_ids_come_from_the_index_without_parsing_the_images(tmp_path, monkeypatch):
    write_project(tmp_path)
    built(tmp_path)
    forget_memory()
    monkeypatch.setattr(Manifest, "_parsed", lambda self: pytest.fail("images.json parsed"))
    assert Manifest(tmp_path).ids() == IDS


def test_nothing_is_written_before_install(tmp_path):
    list_index.uninstall()
    assert list_index.wait_idle(30)
    write_project(tmp_path)
    assert list_index.open_fresh(tmp_path) is None
    assert list_index.wait_idle(5)
    assert not list_index.index_path(tmp_path).exists()


def test_facet_counts_saved_in_the_index_answer_only_the_same_files(tmp_path):
    write_project(tmp_path)
    built(tmp_path)
    list_index.keep_counts(tmp_path, "q", "s1", {"classes": {"cat": 2}})
    assert list_index.saved_counts(tmp_path, "q", "s1") == {"classes": {"cat": 2}}
    assert list_index.saved_counts(tmp_path, "q", "s2") is None
    assert list_index.saved_counts(tmp_path, "other", "s1") is None


def test_a_read_of_every_image_uses_a_covering_index(tmp_path):
    """#3940: the light records, the ids and the facts are read without the record and labels of each row."""
    write_project(tmp_path)
    built(tmp_path)
    with list_snapshot.Closing(list_index.index_path(tmp_path)) as connection:
        for query in (
            "SELECT id FROM images ORDER BY pos",
            "SELECT id, status, name, aliases, added, issues FROM images ORDER BY pos",
            "SELECT id, facts, drawn FROM images",
        ):
            plan = " ".join(str(row[-1]) for row in connection.execute(f"EXPLAIN QUERY PLAN {query}"))
            assert "COVERING INDEX" in plan, (query, plan)
