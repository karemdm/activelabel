"""One lock per path, and an independent registry per store module."""

from pathlib import Path

from activelabel.core.locks import FolderLockRegistry, folder_lock_registry


def test_the_same_path_gives_the_same_lock_whatever_its_spelling(tmp_path: Path) -> None:
    lock_for = folder_lock_registry()
    (tmp_path / "a").mkdir()
    assert lock_for(tmp_path / "a") is lock_for(tmp_path / "a" / ".." / "a")


def test_different_paths_and_different_registries_do_not_share_locks(tmp_path: Path) -> None:
    first, second = folder_lock_registry(), folder_lock_registry()
    assert first(tmp_path / "a") is not first(tmp_path / "b")
    assert first(tmp_path / "a") is not second(tmp_path / "a")


def test_the_lock_is_re_entrant(tmp_path: Path) -> None:
    lock = FolderLockRegistry().lock_for(tmp_path)
    with lock, lock:
        assert lock is not None
