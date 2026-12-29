"""Tests of the list of FiftyOne datasets still to drop (#3647)."""

from activelabel.fiftyone_bridge import pending_drops


def test_a_dataset_stays_listed_until_it_is_dropped(tmp_path):
    assert pending_drops.pending(tmp_path) == {}
    pending_drops.add(tmp_path, "activelabel-1-a", 1)
    pending_drops.add(tmp_path, "activelabel-2-b", 2)
    assert pending_drops.pending(tmp_path) == {"activelabel-1-a": 1, "activelabel-2-b": 2}
    pending_drops.done(tmp_path, "activelabel-1-a")
    assert pending_drops.pending(tmp_path) == {"activelabel-2-b": 2}
    pending_drops.done(tmp_path, "activelabel-2-b")
    assert not (tmp_path / pending_drops.PENDING_FILE).exists()  # the file goes with the last one


def test_dropping_an_unlisted_dataset_writes_nothing(tmp_path):
    pending_drops.done(tmp_path, "never-listed")
    assert not (tmp_path / pending_drops.PENDING_FILE).exists()


def test_an_unreadable_list_is_empty(tmp_path):
    (tmp_path / pending_drops.PENDING_FILE).write_text("[1, 2]", encoding="utf-8")
    assert pending_drops.pending(tmp_path) == {}
