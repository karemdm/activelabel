import json

import pytest

from activelabel.core.errors import CodedError
from activelabel.images.manifest import Manifest
from activelabel.importing import example_project
from activelabel.labels.model import load_annotations
from activelabel.workspace.projects import ProjectStore
from activelabel.workspace.tasks_store import TaskStore


def test_every_image_of_the_manifest_ships_and_the_set_stays_small():
    spec = example_project.example_manifest()
    files = {item["file"] for item in spec["images"]}
    assert len(files) == 40 and all((example_project.DATA / f).is_file() for f in files)
    assert {item["class"] for item in spec["images"]} == set(spec["classes"])
    assert 0 < sum(item["labelled"] for item in spec["images"]) < len(files)
    assert sum(f.stat().st_size for f in example_project.DATA.iterdir()) < 1_000_000


def test_sources_record_the_licence():
    text = (example_project.DATA / "SOURCES.md").read_text(encoding="utf-8")
    assert "CC BY-SA 4.0" in text and "robots.ox.ac.uk" in text
    json.loads((example_project.DATA / "manifest.json").read_text(encoding="utf-8"))


def test_the_example_project_has_its_images_in_one_task_and_the_labeled_ones_labeled(tmp_path):
    store = ProjectStore(tmp_path / "projects")
    project = example_project.create_example_project(store, "Pets", "")
    spec = example_project.example_manifest()
    folder = store.dir(project.id)
    assert project.task.value == "classification" and project.classes == spec["classes"]
    assert len(Manifest(folder).all()) == len(spec["images"])
    tasks = TaskStore(folder).load()
    assert len(tasks) == 1 and len(tasks[0].images) == len(spec["images"])
    labeled = [i for i in tasks[0].images if load_annotations(folder).images.get(i)]
    assert len(labeled) == sum(item["labelled"] for item in spec["images"])


def test_the_example_project_numbers_its_name_when_it_is_taken(tmp_path):
    store = ProjectStore(tmp_path / "projects")
    names = [example_project.create_example_project(store, "Pets", "").name for _ in range(3)]
    assert names == ["Pets", "Pets 2", "Pets 3"]


def test_the_example_project_gives_up_after_many_taken_names(tmp_path, monkeypatch):
    monkeypatch.setattr(example_project, "NAME_TRIES", 2)
    store = ProjectStore(tmp_path / "projects")
    for _ in range(2):
        example_project.create_example_project(store, "Pets", "")
    with pytest.raises(CodedError) as caught:
        example_project.create_example_project(store, "Pets", "")
    assert caught.value.code == "project_name_taken"
