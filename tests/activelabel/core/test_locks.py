"""One lock per path, and an independent registry per store module."""

from pathlib import Path
from unittest import mock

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


def test_each_spelling_asks_the_file_system_once(tmp_path: Path) -> None:
    lock_for = folder_lock_registry()
    with mock.patch.object(Path, "resolve", autospec=True, side_effect=Path.resolve) as resolve:
        locks = {lock_for(tmp_path / "a") for _ in range(50)}
        assert len(locks) == 1
        assert resolve.call_count == 1, "a store object per request must not resolve its folder again"
        assert lock_for(tmp_path / "a" / ".." / "a") in locks
        assert resolve.call_count == 2
