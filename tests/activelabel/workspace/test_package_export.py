"""Export of a whole project as a package zip (#896)."""

import json
import zipfile
from pathlib import Path

import pytest

from activelabel.core.storage import write_json
from activelabel.training.runs.config import RunConfig
from activelabel.training.runs.store import RunStore
from activelabel.workspace.package_export import export_project, project_files, scrub

CHECKPOINT = "last.pt"


def _file(path: Path, text: str = "x") -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    return path


def _project(tmp_path: Path) -> Path:
    project = tmp_path / "ws" / "projects" / "1"
    write_json(project / "project.json", {"id": 1, "name": "P", "task": "detection", "classes": ["a"]})
    write_json(project / "images.json", [])
    write_json(project / "annotations.json", {"images": {}})
    _file(project / "images" / "a.png", "png")
    _file(project / "thumbs" / "a.jpg", "jpg")
    _file(project / "datasets" / "v1.json", "{}")
    write_json(
        project / "links.json",
        {
            "cvat": {
                "url": "http://cvat.example",
                "username": "u",
                "password": "p",
                "items": {"1": {"key": "k"}},
            }
        },
    )
    for ignored in (
        "annotations.20261208T010101Z.bak.json",
        "export.log",
        "similarity.npz",
        "staging/t/x.json",
        "annotate.json",
    ):
        _file(project / ignored)
    return project


def _names(target: Path) -> set[str]:
    with zipfile.ZipFile(target) as archive:
        return set(archive.namelist())


def test_scrub_drops_the_credentials_at_any_depth():
    data = {"url": "u", "Password": "p", "items": [{"token": "t", "key": "k"}], "a": {"user": "x", "ok": 1}}
    assert scrub(data) == {"url": "u", "items": [{"key": "k"}], "a": {"ok": 1}}


def test_the_package_holds_the_project_and_leaves_out_what_is_made_again(tmp_path):
    project = _project(tmp_path)
    target = tmp_path / "p.zip"
    manifest = export_project(project, tmp_path / "ws", target)
    assert _names(target) == {
        "format.json",
        "package.json",
        "project/project.json",
        "project/images.json",
        "project/annotations.json",
        "project/links.json",
        "project/images/a.png",
        "project/thumbs/a.jpg",
        "project/datasets/v1.json",
    }
    assert manifest["kind"] == "activelabel-project"
    assert manifest["project"] == {"name": "P", "task": "detection"}
    assert manifest["contents"] == {"models": False, "runs": False} and manifest["counts"]["images"] == 0
    with zipfile.ZipFile(target) as archive:
        assert json.loads(archive.read("format.json"))["format_version"] >= 3
        assert json.loads(archive.read("package.json"))["counts"] == manifest["counts"]
        links = archive.read("project/links.json").decode()
    assert "http://cvat.example" in links and "password" not in links and "username" not in links


def test_models_and_only_ended_runs_without_checkpoints_go_in_when_asked(tmp_path):
    project = _project(tmp_path)
    _file(project / "models" / "m1" / "model.json", "{}")
    _file(project / "models" / "m1" / "best.pt", "w")
    _file(project / "models" / ".deleting-m2" / "best.pt", "w")
    _file(project / "models" / "current.json", "{}")
    runs = RunStore(project)
    ended, waiting = (runs.create(RunConfig(dataset=1, model="resnet18"))["number"] for _ in range(2))
    runs.update(ended, status="done")
    for number in (ended, waiting):
        _file(runs.path(number) / "best.pt", "w")
        _file(runs.path(number) / CHECKPOINT, "l")
    names = {p.relative_to(project).as_posix() for p in project_files(project, models=True, runs=True)}
    assert {"models/m1/best.pt", "models/m1/model.json", "models/current.json"} <= names
    assert not any(".deleting" in n for n in names)
    assert f"runs/r{ended}/best.pt" in names and f"runs/r{ended}/run.json" in names
    assert "runs/counter.json" in names
    assert not any(n.endswith("last.pt") or n.startswith(f"runs/r{waiting}/") for n in names)
    plain = {p.relative_to(project).as_posix() for p in project_files(project)}
    assert not any(n.startswith(("models/", "runs/")) for n in plain)


def _stop_after_two(done: int, total: int) -> None:
    """A progress callback that interrupts the export after two files."""
    if done > 2:
        raise KeyboardInterrupt


def test_progress_is_reported_and_a_stop_removes_the_zip(tmp_path):
    project = _project(tmp_path)
    seen: list[tuple[int, int]] = []
    export_project(project, tmp_path / "ws", tmp_path / "a.zip", progress=lambda d, t: seen.append((d, t)))
    assert seen[0][0] == 0 and seen[-1][0] == seen[-1][1] > 0

    with pytest.raises(KeyboardInterrupt):
        export_project(project, tmp_path / "ws", tmp_path / "b.zip", progress=_stop_after_two)
    assert not (tmp_path / "b.zip").exists()
