"""The digest of a version saved beside it: a start of the server reads it, not the large version file."""

from functools import partial

from dataset_cases import balanced, build, plan

from activelabel.datasets import version_digest
from activelabel.datasets.leak_recheck import wait_for_checks
from activelabel.datasets.stale import versions_stale
from activelabel.datasets.store import DatasetStore
from activelabel.datasets.version_digest import _digest_of, digest_path


def _made(tmp_path):
    pdir, project = build(tmp_path, balanced(20))
    store = DatasetStore(pdir)
    store.create(plan(pdir, project))
    return pdir, store, store._file(1)


def _guarded(path, real, target, *args):
    assert target != path, "the version file was parsed again"
    return real(target, *args)


def _no_version_reads(monkeypatch, path):
    """Make reading the version file itself fail, and nothing kept in memory (a server started again)."""
    monkeypatch.setattr(version_digest, "read_json", partial(_guarded, path, version_digest.read_json))
    monkeypatch.setattr(version_digest, "cached_read", lambda file, build: build(file))


def test_the_list_and_the_counts_read_the_digest_after_a_restart(tmp_path, monkeypatch):
    pdir, store, path = _made(tmp_path)
    store.versions()
    assert wait_for_checks(30)  # the leak check the first look asked for (#3124)
    listed, counts = store.versions(), versions_stale(pdir, {1: path})
    assert digest_path(path).is_file() and "labels" not in digest_path(path).read_text(encoding="utf-8")
    _no_version_reads(monkeypatch, path)
    assert DatasetStore(pdir).versions() == listed
    assert versions_stale(pdir, {1: path}) == counts
    found = version_digest.read_digest(path)
    assert found.hashes and all(len(h) == 32 for h in found.hashes.values())


def test_a_version_written_again_or_a_damaged_digest_makes_it_again(tmp_path):
    pdir, store, path = _made(tmp_path)
    store.versions()
    store.set_note(1, "after the digest")
    assert _digest_of(path).data["note"] == "after the digest"
    digest_path(path).write_text("{not json", encoding="utf-8")
    assert _digest_of(path).data["note"] == "after the digest"


def test_a_deleted_version_takes_its_digest_along(tmp_path):
    _, store, path = _made(tmp_path)
    store.versions()
    store.delete(1)
    assert not digest_path(path).exists()
