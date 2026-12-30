"""A small project written straight to its files, for the tests of the index of the image list (#3646)."""

import os
import time
from pathlib import Path

from activelabel.core.storage import write_json
from activelabel.images import list_index, list_snapshot
from activelabel.images import manifest as manifest_module
from activelabel.images.manifest import ImageRecord, Manifest
from activelabel.images.tags import TAGS_FILE
from activelabel.labels import model as labels_model
from activelabel.labels.in_progress import FILE as IN_PROGRESS_FILE
from activelabel.labels.model import AnnotationSet, Label, save_annotations
from activelabel.labels.tasks import Task
from activelabel.workspace.tasks_store import ImageTask

IDS = [f"{k:016x}" for k in range(8)]


def write_project(folder: Path) -> None:
    """Write images, labels, tags, a task and the in-progress list of a detection project, settled in time.

    Image 1 is excluded and has an issue and an alias; image 2 is confirmed empty; image 3 has only a
    pre-annotation; image 4 is in progress; images 5 to 7 have no labels.

    Args:
        folder: The project folder (made).
    """
    folder.mkdir(parents=True, exist_ok=True)
    records = {
        i: ImageRecord(i, f"img_{k}.jpg", f"images/{i}.jpg", 640, 480, 1000, f"2026-01-0{k + 1}T00:00:00Z")
        for k, i in enumerate(IDS)
    }
    records[IDS[1]].status = "excluded"
    records[IDS[1]].issues = ["blurry"]
    records[IDS[1]].aliases = ["other.jpg"]
    Manifest(folder).save(records)
    labels = {
        IDS[0]: [Label("cat", bbox=[0.1, 0.1, 0.5, 0.5]), Label("dog", bbox=[0.5, 0.5, 0.01, 0.01])],
        IDS[1]: [Label("dog", bbox=[0.2, 0.2, 0.2, 0.2])],
        IDS[2]: [],
        IDS[3]: [Label("cat", bbox=[0.1, 0.1, 0.3, 0.3], score=0.8, model="m1")],
        IDS[4]: [Label("cat", bbox=[0.3, 0.3, 0.2, 0.2])],
    }
    save_annotations(folder, AnnotationSet(Task.DETECTION, ["cat", "dog"], labels, {}))
    write_json(folder / "tasks.json", {"next_id": 2, "tasks": [ImageTask(1, "T", "", 3, IDS).as_dict()]})
    write_json(folder / TAGS_FILE, {"images": {IDS[0]: ["look"]}})
    write_json(folder / IN_PROGRESS_FILE, {"images": [IDS[4], IDS[5]]})
    settle(folder)


def settle(folder: Path) -> None:
    """Move the files of a project a minute back, as in a project in use (no write in the last seconds).

    Args:
        folder: The project folder.
    """
    then = time.time() - 60
    for file in folder.glob("*.json"):
        os.utime(file, (then, then))


def forget_memory() -> None:
    """Drop what the process keeps of the files, as after a start of the server."""
    manifest_module._PARSED.clear()
    manifest_module._RECORDS.clear()
    labels_model._CACHE.clear()
    labels_model._TEXTS.clear()
    list_snapshot._RECORDS.clear()
    list_snapshot._FACTS.clear()


def built(folder: Path) -> list_snapshot.Snapshot:
    """Make the index of a project and open it.

    Args:
        folder: The project folder.

    Returns:
        The fresh index.
    """
    assert list_index.rebuild(folder)
    snapshot = list_index.open_fresh(folder)
    assert snapshot is not None
    return snapshot
