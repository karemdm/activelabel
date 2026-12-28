"""Tests of the project overview (``activelabel.web.core.project_overview``)."""

import json
import os
import time
from pathlib import Path
from types import SimpleNamespace

from api_client import make_client, upload
from raisers import Raises
from sample_images import make_image

from activelabel.web.api.workspace.projects import list_projects
from activelabel.web.core import project_overview as project_overview_module
from activelabel.web.core.project_overview import _signature, notes_everywhere, project_overview
from activelabel.web.core.state import AppState


def test_the_overview_of_a_new_project_and_of_one_with_images(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    empty = project_overview(state, state.project(1))
    assert empty["counts"]["images"] == 0 and empty["steps"]["images"] == "empty"
    upload(client, 1, [make_image(tmp_path / "in/0.png", seed=0)])
    filled = project_overview(state, state.project(1))
    assert filled["counts"]["active"] == 1 and filled["steps"] == {
        "images": "done",
        "annotations": "none",
        "curation": "not_analyzed",
    }


def test_an_informative_check_every_active_image_has_is_listed_once():
    """#2292: said once for the project, not on each card."""
    small_gray = SimpleNamespace(issues=["small", "grayscale", "blurry"])
    small = SimpleNamespace(issues=["small", "dark"])
    assert notes_everywhere([small_gray, small]) == ["small"]
    assert notes_everywhere([small_gray, SimpleNamespace(issues=[])]) == []
    assert notes_everywhere([]) == []


def test_the_signature_follows_each_source_file_from_one_listing(tmp_path):
    """#3140: one listing of the folder instead of a stat per file; a missing file stays None."""
    (tmp_path / "project.json").write_text("{}", encoding="utf-8")
    (tmp_path / "images.json").mkdir()  # a folder of that name is not the file
    first = _signature(tmp_path)
    assert first[0] is not None and first[1:] == (None,) * 5
    (tmp_path / "tasks.json").write_text("[]", encoding="utf-8")
    assert _signature(tmp_path)[3] is not None
    assert _signature(tmp_path / "gone") == (None,) * 6


def _settled(folder) -> None:
    """Put the files of a project a minute back, as in a project in use (they are then kept)."""
    then = time.time() - 60
    for file in folder.glob("*.json"):
        os.utime(file, (then, then))


def test_after_a_start_the_list_reads_no_file_of_a_project_that_did_not_change(tmp_path, monkeypatch):
    """#3242: the first list after a start opened every project.json and read every project's images."""
    client, state = make_client(tmp_path)
    for name in ("A", "B"):
        client.post("/api/projects", json={"name": name, "task": "detection"})
    upload(client, 1, [make_image(tmp_path / "in/0.png", seed=0)])
    client.get("/api/projects")  # what the last start made, and its tasks.json
    for folder in state.store.root.iterdir():
        if folder.is_dir():
            _settled(folder)
    first = client.get("/api/projects").json()
    restarted = AppState(state.settings)
    project_overview_module._KEPT.clear()
    project_overview_module._SAVED.clear()
    read = []
    real = Path.read_text
    monkeypatch.setattr(
        Path, "read_text", lambda path, *a, **k: read.append(path.name) or real(path, *a, **k)
    )
    monkeypatch.setattr(project_overview_module, "project_overview", Raises(AssertionError("made again")))
    again = list_projects(state=restarted)
    assert json.loads(json.dumps(again)) == first and first[1]["counts"]["images"] == 1
    assert sorted(read) == ["index.json", "overviews.json"]  # one file each, not one per project


def test_a_project_changed_while_the_server_was_off_is_counted_again(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "A", "task": "detection"})
    upload(client, 1, [make_image(tmp_path / "in/0.png", seed=0)])
    client.get("/api/projects")
    _settled(state.store.dir(1))
    assert client.get("/api/projects").json()[0]["counts"]["images"] == 1
    upload(client, 1, [make_image(tmp_path / "in/1.png", seed=1)])
    client.patch("/api/projects/1", json={"name": "Renamed"})
    project_overview_module._KEPT.clear()
    project_overview_module._SAVED.clear()
    (again,) = list_projects(state=AppState(state.settings))
    assert again["counts"]["images"] == 2 and again["name"] == "Renamed"
