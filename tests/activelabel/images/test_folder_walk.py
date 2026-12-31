"""Tests of the walk of a folder imported by path (``activelabel.images.folder_walk``)."""

import os
from functools import partial

import pytest

from activelabel.images import folder_walk
from activelabel.images.folder_walk import FolderWalk, is_data_folder, walk_files


def _refuse(name, real, path, *args, **kwargs):
    """``os.scandir`` that refuses the folder called ``name``, as a folder without permission does."""
    if os.path.basename(os.fspath(path)) == name:
        raise PermissionError(13, "denied", os.fspath(path))
    return real(path, *args, **kwargs)


def _stop_at_two(found):
    """A listing check that stops the walk once two images were found, as a cancel does."""
    if found == 2:
        raise RuntimeError("cancelled")


def _tree(tmp_path):
    root = tmp_path / "root"
    for folder in ("b", "a/inner", ".hidden", "__MACOSX"):
        (root / folder).mkdir(parents=True)
        (root / folder / "x.png").write_bytes(b"x")
    (root / "top.jpg").write_bytes(b"x")
    return root


def test_files_come_in_name_order_without_hidden_folders(tmp_path):
    root = _tree(tmp_path)
    found = FolderWalk()
    names = [p.relative_to(root).as_posix() for p in walk_files(root, found)]
    assert names == ["top.jpg", "a/inner/x.png", "b/x.png"]
    assert found == FolderWalk()


def test_a_folder_that_cannot_be_listed_is_named(tmp_path, monkeypatch):
    root = _tree(tmp_path)
    monkeypatch.setattr(os, "scandir", partial(_refuse, "inner", os.scandir))
    found = FolderWalk()
    names = [p.relative_to(root).as_posix() for p in walk_files(root, found)]
    assert "a/inner/x.png" not in names and "b/x.png" in names
    assert found.unreadable == ["a/inner"]


def test_a_data_folder_of_the_app_inside_is_left_out_with_all_it_holds(tmp_path):
    root = _tree(tmp_path)
    data = root / "b" / "al-data"
    (data / "projects" / "1" / "images").mkdir(parents=True)
    (data / "projects" / "1" / "images" / "copy.jpg").write_bytes(b"x")
    (data / "server.lock").write_text("")
    found = FolderWalk()
    names = [p.relative_to(root).as_posix() for p in walk_files(root, found)]
    assert not any(name.startswith("b/al-data") for name in names)
    assert found.data_folders == ["b/al-data"]
    assert [p.name for p in walk_files(data, FolderWalk())] == ["server.lock", "copy.jpg"]  # never the root


def test_a_data_folder_is_told_by_its_projects_and_one_of_its_files():
    assert is_data_folder(["projects"], ["settings.json"])
    assert is_data_folder(["jobs", "projects"], ["queue.json"])
    assert not is_data_folder(["projects"], ["notes.txt"])
    assert not is_data_folder(["images"], ["server.lock"])


def test_the_images_found_are_told_and_a_raise_stops_the_walk(tmp_path, monkeypatch):
    root = tmp_path / "root"
    for number in range(3):
        (root / f"d{number}").mkdir(parents=True)
        (root / f"d{number}" / "a.png").write_bytes(b"x")
        (root / f"d{number}" / "notes.md").write_text("x")
    monkeypatch.setattr(folder_walk, "LISTING_EVERY", 0)
    told = []
    files = list(walk_files(root, FolderWalk(), told.append, frozenset({".png"})))
    assert len(files) == 6 and told == [0, 0, 1, 2]
    with pytest.raises(RuntimeError):
        list(walk_files(root, FolderWalk(), _stop_at_two, frozenset({".png"})))
