"""Import of a project package as a new project (#896)."""

import json
import shutil
import stat
import zipfile
from pathlib import Path

import pytest

from activelabel.core.errors import CodedError
from activelabel.core.storage import read_json, write_json
from activelabel.workspace import migrations, package_import
from activelabel.workspace.package_export import export_project
from activelabel.workspace.package_import import clear_imports, free_name, import_package
from activelabel.workspace.projects import ProjectStore

FREE = 10 * 1024**3


def _source(tmp_path: Path) -> tuple[ProjectStore, Path]:
    """A workspace with one project that has a file of every kind that goes in a package."""
    workspace = tmp_path / "from"
    store = ProjectStore(workspace / "projects")
    project = store.create("Cats", "d", "detection", ["cat", "dog"])
    folder = store.dir(project.id)
    write_json(folder / "images.json", [])
    write_json(folder / "annotations.json", {"images": {"x": 1}})
    write_json(folder / "tasks.json", {"tasks": [{"id": 1}]})
    (folder / "images").mkdir()
    (folder / "images" / "a.png").write_bytes(b"png")
    write_json(folder / "links.json", {"cvat": {"url": "http://cvat.example", "password": "p"}})
    return store, workspace


def _package(tmp_path: Path) -> Path:
    store, workspace = _source(tmp_path)
    target = tmp_path / "cats.zip"
    export_project(store.dir(1), workspace, target)
    return target


def _target(tmp_path: Path) -> tuple[ProjectStore, Path]:
    workspace = tmp_path / "to"
    return ProjectStore(workspace / "projects"), workspace


def _rewrite(package: Path, changes: dict[str, bytes | None]) -> Path:
    """A copy of a package with some members replaced (``None`` removes one)."""
    out = package.with_name("changed.zip")
    with zipfile.ZipFile(package) as src, zipfile.ZipFile(out, "w") as dst:
        for info in src.infolist():
            if info.filename not in changes:
                dst.writestr(info, src.read(info))
        for name, data in changes.items():
            if data is not None:
                dst.writestr(name, data)
    return out


def _refused(tmp_path: Path, package: Path, code: str, **kw) -> CodedError:
    store, workspace = _target(tmp_path)
    with pytest.raises(CodedError) as caught:
        import_package(workspace, store, package, kw.get("free", FREE))
    assert caught.value.code == code
    assert store.list() == []
    left = workspace / "tmp" / "imports"
    assert not left.exists() or not list(left.iterdir())
    return caught.value


def test_a_package_becomes_a_project_with_a_new_id_and_its_files(tmp_path):
    package = _package(tmp_path)
    store, workspace = _target(tmp_path)
    store.create("Other", "", "classification", ["a"])  # the id 1 of the package is taken here
    seen: list[tuple[int, int]] = []
    project = import_package(workspace, store, package, FREE, lambda d, t: seen.append((d, t)))
    assert project.id == 2 and project.name == "Cats" and project.classes == ["cat", "dog"]
    assert project.task.value == "detection" and project.description == "d"
    folder = store.dir(2)
    assert read_json(folder / "annotations.json") == {"images": {"x": 1}}
    assert (folder / "images" / "a.png").read_bytes() == b"png"
    assert "password" not in (folder / "links.json").read_text()
    assert store.get(2).name == "Cats" and seen[-1][0] == seen[-1][1] > 0
    assert not list((workspace / "tmp" / "imports").iterdir())  # the unpacking is gone


def test_a_name_in_use_gets_a_number(tmp_path):
    package = _package(tmp_path)
    store, workspace = _target(tmp_path)
    assert import_package(workspace, store, package, FREE).name == "Cats"
    assert import_package(workspace, store, package, FREE).name == "Cats (2)"
    assert import_package(workspace, store, package, FREE).name == "Cats (3)"
    assert free_name("X" * 100, {("X" * 100).casefold()}) == "X" * 96 + " (2)"
    assert len(free_name("X" * 100, {("X" * 100).casefold()})) <= 100


def test_a_newer_package_is_refused_with_nothing_written(tmp_path):
    package = _rewrite(_package(tmp_path), {"format.json": b'{"format_version": 99}'})
    error = _refused(tmp_path, package, "package_newer")
    assert error.params["version"] == 99


def test_an_older_package_is_migrated_before_it_becomes_a_project(tmp_path, monkeypatch):
    step = migrations.Migration(
        4,
        "tasks get a colour",
        ("projects/*/tasks.json",),
        lambda data: {**data, "colour": "red"},
    )
    monkeypatch.setattr(migrations, "MIGRATIONS", (*migrations.MIGRATIONS, step))
    package = _rewrite(_package(tmp_path), {"format.json": b'{"format_version": 3}'})
    store, workspace = _target(tmp_path)
    project = import_package(workspace, store, package, FREE)
    tasks = json.loads((store.dir(project.id) / "tasks.json").read_text())
    assert tasks["colour"] == "red" and tasks["format_version"] == 4


@pytest.mark.parametrize(
    "name",
    [
        "project/../../evil.txt",
        "/abs.txt",
        "C:/x.txt",
        "project/a/../../../b",
        "other/file.txt",
        "..\\x",
        "project/images/Q:x.txt",  # a drive in the middle: Windows writes it to the drive's current folder
        "project\\images\\Q:x.txt",
        "project/images/a.png:stream",  # an alternate data stream
    ],
)
def test_a_path_that_leaves_the_project_folder_is_refused(tmp_path, name):
    package = _rewrite(_package(tmp_path), {name: b"bad"})
    _refused(tmp_path, package, "package_path_unsafe")


@pytest.mark.parametrize("file", ["../../../outside/canary.txt", "C:/outside/victim.txt"])
def test_an_image_list_that_points_outside_the_project_is_refused(tmp_path, file):
    """A malicious images.json (#1657): the file would be served and deleted through the image."""
    image = {
        "id": "ab12",
        "name": "a.png",
        "file": file,
        "width": 1,
        "height": 1,
        "size_bytes": 3,
        "added": "",
    }
    package = _rewrite(_package(tmp_path), {"project/images.json": json.dumps([image]).encode()})
    _refused(tmp_path, package, "package_path_unsafe")


def test_a_link_in_the_zip_is_refused(tmp_path):
    package = _package(tmp_path)
    out = package.with_name("link.zip")
    shutil.copy(package, out)
    with zipfile.ZipFile(out, "a") as archive:
        info = zipfile.ZipInfo("project/images/l.png")
        info.external_attr = (stat.S_IFLNK | 0o777) << 16
        archive.writestr(info, "/etc/passwd")
    _refused(tmp_path, out, "package_path_unsafe")


def test_what_is_not_a_package_is_refused(tmp_path):
    not_zip = tmp_path / "x.zip"
    not_zip.write_text("hello")
    _refused(tmp_path, not_zip, "package_invalid")
    package = _package(tmp_path)
    _refused(
        tmp_path,
        _rewrite(package, {"package.json": json.dumps({"kind": "other"}).encode()}),
        "package_invalid",
    )
    _refused(tmp_path, _rewrite(package, {"package.json": None}), "package_invalid")
    _refused(tmp_path, _rewrite(package, {"format.json": b'{"format_version": "3"}'}), "package_invalid")
    _refused(tmp_path, _rewrite(package, {"package.json": b"[1]"}), "package_invalid")
    _refused(tmp_path, _rewrite(package, {"project/project.json": b"{}"}), "package_invalid")


def test_the_size_and_the_disk_are_checked_before_unpacking(tmp_path, monkeypatch):
    package = _package(tmp_path)
    error = _refused(tmp_path, package, "not_enough_disk", free=10)
    assert error.params["free_mb"] == 0
    monkeypatch.setattr(package_import, "MAX_FILES", 1)
    _refused(tmp_path, package, "package_too_large")


def test_a_failure_while_moving_the_files_leaves_no_project(tmp_path, monkeypatch):
    package = _package(tmp_path)
    store, workspace = _target(tmp_path)

    def broken(src, dst):
        raise OSError("disk full")

    monkeypatch.setattr(package_import.shutil, "move", broken)
    with pytest.raises(OSError):
        import_package(workspace, store, package, FREE)
    assert store.list() == []


def test_clear_imports_removes_what_a_stopped_import_left(tmp_path):
    left = tmp_path / "tmp" / "imports" / "abc"
    left.mkdir(parents=True)
    (left / "f").write_text("x")
    clear_imports(tmp_path)
    assert not (tmp_path / "tmp" / "imports").exists()


def test_a_package_without_its_image_list_is_refused_and_leaves_no_files(tmp_path):
    package = _package(tmp_path)
    error = _refused(tmp_path, _rewrite(package, {"project/images.json": None}), "package_incomplete")
    assert error.params["files"] == "images.json"  # #1683: the images would have no record


def test_a_package_without_project_json_is_refused_before_unpacking(tmp_path):
    package = _package(tmp_path)
    _refused(tmp_path, _rewrite(package, {"project/project.json": None}), "package_incomplete")


def test_a_package_without_images_may_lack_the_image_list(tmp_path):
    package = _package(tmp_path)
    with zipfile.ZipFile(package) as src, zipfile.ZipFile(tmp_path / "bare.zip", "w") as dst:
        for info in src.infolist():
            if not info.filename.startswith("project/images"):
                dst.writestr(info, src.read(info))
    store, workspace = _target(tmp_path)
    assert import_package(workspace, store, tmp_path / "bare.zip", FREE).name == "Cats"


def test_a_zip_cut_short_or_damaged_says_so(tmp_path):
    package = _package(tmp_path)
    data = package.read_bytes()
    cut = tmp_path / "cut.zip"
    cut.write_bytes(data[: len(data) // 2])
    _refused(tmp_path, cut, "package_corrupt")
    damaged = tmp_path / "damaged.zip"
    bad = bytearray(data)
    start = data.index(b"png")  # the stored bytes of images/a.png
    bad[start] ^= 0xFF
    damaged.write_bytes(bytes(bad))
    _refused(tmp_path, damaged, "package_corrupt")
