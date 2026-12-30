"""Tests of the folders a person may browse to import by path (``activelabel.images.folder_listing``)."""

import os
import subprocess

import pytest

from activelabel.core.errors import CodedError
from activelabel.images import folder_listing
from activelabel.images.folder_listing import list_folders


def _link(link, target):
    """A link that leaves the root: a symbolic link, or a junction on Windows (which needs no privilege)."""
    if os.name == "nt":
        assert (
            subprocess.run(
                ["cmd", "/c", "mklink", "/J", str(link), str(target)], capture_output=True
            ).returncode
            == 0
        )
    else:
        link.symlink_to(target, target_is_directory=True)


def _tree(tmp_path):
    root = tmp_path / "root"
    for name in ("b", "C", "a/inner", ".hidden", "__MACOSX"):
        (root / name).mkdir(parents=True)
    (root / "file.png").write_bytes(b"x")
    return root


def test_it_is_off_without_a_root(tmp_path):
    answer = list_folders(None, None)
    assert answer["enabled"] is False and answer["folders"] == [] and answer["root"] is None


def test_it_lists_the_folders_of_the_root_sorted_without_hidden_ones_or_files(tmp_path):
    root = _tree(tmp_path)
    answer = list_folders(None, root)
    assert answer["enabled"] and answer["root"] == str(root.resolve()) and answer["path"] == answer["root"]
    assert [f["name"] for f in answer["folders"]] == ["a", "b", "C"]  # not ".hidden", "__MACOSX" nor the file
    assert answer["parent"] is None and answer["truncated"] is False
    assert all(os.path.isabs(f["path"]) for f in answer["folders"])


def test_a_sub_folder_has_the_root_side_parent(tmp_path):
    root = _tree(tmp_path)
    inner = list_folders(root / "a", root)
    assert [f["name"] for f in inner["folders"]] == ["inner"]
    assert inner["parent"] == str(root.resolve())


def test_a_path_outside_the_root_is_refused(tmp_path):
    root = _tree(tmp_path)
    for path in (tmp_path, root / "..", root / "a" / ".." / "..", tmp_path / "root-sibling"):
        with pytest.raises(CodedError) as err:
            list_folders(path, root)
        assert err.value.code in {"import_folder_outside_root", "import_not_a_folder"}


def test_a_path_that_is_not_a_folder_is_refused(tmp_path):
    root = _tree(tmp_path)
    with pytest.raises(CodedError) as err:
        list_folders(root / "file.png", root)
    assert err.value.code == "import_not_a_folder"


def test_a_link_that_leaves_the_root_is_neither_listed_nor_entered(tmp_path):
    root = _tree(tmp_path)
    outside = tmp_path / "outside"
    (outside / "secret").mkdir(parents=True)
    _link(root / "escape", outside)
    names = [f["name"] for f in list_folders(None, root)["folders"]]
    assert "escape" not in names
    with pytest.raises(CodedError) as err:
        list_folders(root / "escape", root)
    assert err.value.code == "import_folder_outside_root"


def test_more_folders_than_the_limit_are_cut(tmp_path, monkeypatch):
    root = _tree(tmp_path)
    monkeypatch.setattr(folder_listing, "MAX_FOLDERS", 2)
    answer = list_folders(None, root)
    assert len(answer["folders"]) == 2 and answer["truncated"] is True
