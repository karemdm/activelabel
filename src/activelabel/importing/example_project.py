"""The example project: real photos of four breeds, part of them already labelled (#1457).

The images ship with the package (``example_data/``: resized JPEGs of the Oxford-IIIT Pet Dataset, CC BY-SA
4.0; see ``example_data/SOURCES.md``), so the example works offline and needs no download.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from activelabel.annotations.edit import revision, save_image_labels
from activelabel.core.errors import CodedError
from activelabel.images.ingest import ingest_files
from activelabel.images.manifest import Manifest
from activelabel.labels.model import Label
from activelabel.workspace.projects import Project, ProjectStore
from activelabel.workspace.tasks_store import TaskStore

DATA = Path(__file__).parent / "example_data"
NAME_TRIES = 20  # "Name", "Name 2"... before giving up


def example_manifest() -> dict[str, Any]:
    """The description of the shipped example.

    Returns:
        ``{classes, images}``: the class names and, for each image, its ``file``, its ``class`` and whether it
        comes ``labelled``.
    """
    manifest: dict[str, Any] = json.loads((DATA / "manifest.json").read_text(encoding="utf-8"))
    return manifest


def _create(store: ProjectStore, name: str, description: str, classes: list[str]) -> Project:
    """Create the project, numbering the name (``Name 2``...) when it is taken.

    Args:
        store: The project store.
        name: The wanted name.
        description: The description.
        classes: The class names.

    Returns:
        The new classification project.

    Raises:
        CodedError: ``project_name_taken`` when every numbered name is taken, or the error of a bad name.
    """
    for n in range(1, NAME_TRIES + 1):
        try:
            return store.create(name if n == 1 else f"{name} {n}", description, "classification", classes)
        except CodedError as exc:
            if exc.code != "project_name_taken" or n == NAME_TRIES:
                raise
    raise AssertionError("unreachable")  # pragma: no cover


def create_example_project(store: ProjectStore, name: str, description: str) -> Project:
    """Create the example project with its images and the labels of the images that come labelled.

    Args:
        store: The project store.
        name: The wanted name of the project (a number is added when it is taken).
        description: The description of the project.

    Returns:
        The new project, with its images in one task and a label on each image marked ``labelled``.
    """
    spec = example_manifest()
    project = _create(store, name, description, spec["classes"])
    manifest = Manifest(store.dir(project.id))
    tasks = TaskStore(store.dir(project.id))
    files = [(item["file"], (DATA / item["file"]).open("rb")) for item in spec["images"]]
    try:
        with tasks.locked():
            tasks.ensure()
            report = ingest_files(manifest, files)
            tasks.create(images=report.ids)
    finally:
        for _, stream in files:
            stream.close()
    for item, image_id in zip(spec["images"], report.ids, strict=True):
        if item["labelled"]:
            save_image_labels(store, project.id, image_id, [Label(item["class"])], revision([]))
    return project
