"""Leaks of a saved version checked again once the curation measured its images (#2818), in the background."""

import threading
import time
from functools import partial
from types import SimpleNamespace

from dataset_cases import balanced, build, plan

from activelabel.datasets import leak_recheck
from activelabel.datasets.leak_recheck import saved_path, wait_for_checks
from activelabel.datasets.store import DatasetStore
from activelabel.images.manifest import Manifest


def _cross_pairs(sizes):
    """Pairs of images in different parts when every image looks the same."""
    n = [sizes[p] for p in ("train", "val", "test")]
    return n[0] * n[1] + n[0] * n[2] + n[1] * n[2]


def _hashes_later(pdir):
    """The curation runs after the version was made: every image gets the same perceptual hash."""
    Manifest(pdir).update({i: {"phash": "0" * 16} for i in Manifest(pdir).ids()})


def _checked(store, number=1):
    """The version once the background check asked by a first look has finished."""
    store.get(number)
    assert wait_for_checks(30)
    return store.get(number)


def test_a_version_made_before_the_curation_reports_the_leaks_found_later(tmp_path):
    pdir, project = build(tmp_path, balanced(20))
    store = DatasetStore(pdir)
    made = store.create(plan(pdir, project))
    assert made["leaks"]["checked"] == ["exact"] and made["leaks"]["pairs"] == 0
    assert _checked(store)["leaks"].get("rechecked") is None  # nothing more to compare yet
    _hashes_later(pdir)
    first = store.get(1)  # the last saved report, at once (#3124)
    assert first["leaks_checking"] is True and first["leaks"] == made["leaks"]
    assert wait_for_checks(30)
    for shown in (store.get(1), store.versions()[0]):
        leaks = shown["leaks"]
        expected = _cross_pairs(shown["sizes"])
        assert shown["leaks_checking"] is False
        assert leaks["rechecked"] is True and leaks["checked"] == ["exact", "phash"]
        assert leaks["pairs"] == expected and leaks["images"] == 20 and leaks["unchecked"]["phash"] == 0
        assert leaks["groups"] == made["leaks"]["groups"]  # the groups of the grouping stay as frozen
        assert {"code": "split_leaks", "pairs": expected, "images": 20} in shown["warnings"]
    assert "rechecked" not in store.read(1)["leaks"]  # the stored version is not rewritten


def test_a_version_that_already_compared_the_hashes_keeps_its_report(tmp_path):
    pdir, project = build(tmp_path, balanced(20))
    Manifest(pdir).update({i: {"phash": format(n, "016x")} for n, i in enumerate(Manifest(pdir).ids())})
    store = DatasetStore(pdir)
    made = store.create(plan(pdir, project))
    assert made["leaks"]["checked"] == ["exact", "phash"]
    shown = _checked(store)  # the map was not built: checked once in the background, nothing more found
    assert shown["leaks"] == made["leaks"] and shown["leaks_checking"] is False
    assert "rechecked" not in store.versions()[0]["leaks"]


def test_images_removed_since_the_version_are_left_out_of_the_new_check(tmp_path):
    pdir, project = build(tmp_path, balanced(20))
    store = DatasetStore(pdir)
    store.create(plan(pdir, project))
    gone = store.read(1)["parts"]["test"][0]
    Manifest(pdir).delete([gone])
    _hashes_later(pdir)
    leaks = _checked(store)["leaks"]
    assert leaks["rechecked"] is True and leaks["images"] == 19
    assert all(gone not in (e["a"], e["b"]) for e in leaks["examples"])


def _after_deleting(monkeypatch, tmp_path, unchecked_now):
    """``_recheck`` of 100 images (50 hashed when saved) after 40 of the hashed ones were deleted.

    Args:
        monkeypatch: the fixture.
        tmp_path: the project folder.
        unchecked_now: the images the new check could not hash, among the 60 left.

    Returns:
        What ``_recheck`` gives.
    """
    ids = [f"i{n}" for n in range(100)]
    frozen = {"checked": ["exact", "phash"], "unchecked": {"phash": 50, "map": 100}, "groups": None}
    data = {"parts": {"train": ids[:80], "test": ids[80:]}, "leaks": frozen}
    monkeypatch.setattr(leak_recheck, "read_digest", lambda path: SimpleNamespace(data=data))
    left = {i: {} for i in ids[40:]}
    monkeypatch.setattr(leak_recheck, "Manifest", lambda folder: SimpleNamespace(load=lambda: left))
    report = {"checked": ["exact", "phash"], "unchecked": {"phash": unchecked_now, "map": 60}}
    monkeypatch.setattr(leak_recheck, "find_leaks", lambda *args: report)
    return leak_recheck._recheck(tmp_path, tmp_path / "v1.json")


def test_images_hashed_after_others_were_deleted_are_checked_again(monkeypatch, tmp_path):
    """#4314: 10 hashed images left plus 20 hashed later (30 of 60) cover fewer than the 50 frozen."""
    assert _after_deleting(monkeypatch, tmp_path, unchecked_now=30)["rechecked"] is True


def test_nothing_new_to_compare_after_deleting_keeps_the_frozen_report(monkeypatch, tmp_path):
    shown = _after_deleting(monkeypatch, tmp_path, unchecked_now=50)  # the 50 not hashed then, all still here
    assert "rechecked" not in shown and shown["unchecked"]["phash"] == 50


def _slow(release, calls, real, *args):
    """A leak check that waits for ``release``, as one of 20 thousand images takes about a minute."""
    calls.append(1)
    release.wait(30)
    return real(*args)


def test_the_check_never_holds_the_request_and_runs_once_per_change(tmp_path, monkeypatch):
    pdir, project = build(tmp_path, balanced(20))
    store = DatasetStore(pdir)
    store.create(plan(pdir, project))
    _hashes_later(pdir)
    release, calls, real = threading.Event(), [], leak_recheck.find_leaks
    monkeypatch.setattr(leak_recheck, "find_leaks", partial(_slow, release, calls, real))
    started = time.perf_counter()
    for _ in range(3):  # the list and the detail asked again while the check runs
        assert store.get(1)["leaks_checking"] is True and store.versions()[0]["leaks_checking"] is True
    assert time.perf_counter() - started < 5
    release.set()
    assert wait_for_checks(30)
    assert store.get(1)["leaks"]["rechecked"] is True and store.leaks(1)["rechecked"] is True
    assert calls == [1]  # one check, although six looks asked for it; nothing changed since: no new check


def test_the_saved_report_outlives_the_server_and_goes_with_its_version(tmp_path, monkeypatch):
    pdir, project = build(tmp_path, balanced(20))
    store = DatasetStore(pdir)
    store.create(plan(pdir, project))
    _hashes_later(pdir)
    assert _checked(store)["leaks"]["rechecked"] is True
    monkeypatch.setattr(leak_recheck, "find_leaks", lambda *args: (_ for _ in ()).throw(AssertionError))
    restarted = lambda path, build: build(path)  # noqa: E731 - a server started again: nothing in memory
    monkeypatch.setattr(leak_recheck, "cached_read", restarted)
    shown = DatasetStore(pdir).get(1)
    assert shown["leaks"]["rechecked"] is True and shown["leaks_checking"] is False  # read, not checked again
    store.delete(1)
    assert not saved_path(store._file(1)).exists()


def _deleted_first(store, write, path, data, **kwargs):
    """Delete version 1, then write: the deletion lands between the check and the write (#4534)."""
    store.delete(1)
    write(path, data, **kwargs)


def test_4534_a_version_deleted_while_checked_leaves_no_saved_check(tmp_path, monkeypatch):
    pdir, project = build(tmp_path, balanced(10), tasks=None)
    store = DatasetStore(pdir)
    store.create(plan(pdir, project))
    version = store._file(1)
    monkeypatch.setattr(leak_recheck, "write_json", partial(_deleted_first, store, leak_recheck.write_json))
    leak_recheck._check_and_save(pdir, version)
    assert not saved_path(version).exists()
