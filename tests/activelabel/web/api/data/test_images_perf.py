"""Costs of the image list with a project of 50 000 images (#902).

Marked ``perf`` and skipped unless ``ACTIVELABEL_PERF=1``: the normal CI does not run it. Run it with
``ACTIVELABEL_PERF=1 python -m pytest -q -s -m perf tests/activelabel/web/api/data/test_images_perf.py``; it
prints the CPU time of each step. The project is synthetic: records, labels and one task are written
straight to the files, and only the image whose thumbnail is asked for has a file.
"""

from __future__ import annotations

import os
import time
from pathlib import Path

import pytest
from api_client import make_client
from sample_images import make_image

from activelabel.core.storage import write_json
from activelabel.images import manifest as manifest_module
from activelabel.images.manifest import ImageRecord, Manifest
from activelabel.labels.model import AnnotationSet, Label, load_annotations, save_annotations
from activelabel.labels.tasks import Task
from activelabel.workspace.tasks_store import ImageTask

IMAGES = 50_000
PAGE = 240
#: Regression guards, about three times the CPU time measured on a laptop (page 1.0 s, filtered page with
#: facets 2.2 s, save of one label 1.7 s): a page still builds every record and reads every label. The save
#: was 3.6 s before the labels were copied and written field by field and the JSON encoded in one go (#1009).
MAX_PAGE_SECONDS = 6.0
MAX_SAVE_SECONDS = 5.0

pytestmark = [
    pytest.mark.perf,
    pytest.mark.skipif(os.environ.get("ACTIVELABEL_PERF") != "1", reason="needs ACTIVELABEL_PERF=1"),
]
#: The same filtered page asked again: the records and the facts of the labels are kept while the files do
#: not change (#1009), so only the filter and the facets are worked out (0.4 s with 30 000 images).
MAX_REPEAT_SECONDS = 2.0


class _CountedRecord(ImageRecord):
    """An image record that counts how many are built."""

    built = 0

    def __init__(self, *args, **kwargs) -> None:
        type(self).built += 1
        super().__init__(*args, **kwargs)


def _big_project(tmp_path: Path):
    """A detection project of :data:`IMAGES` images, two boxes each, all in one task."""
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "Big", "task": "detection", "classes": ["cat", "dog"]})
    folder = state.store.dir(1)
    ids = [f"{k:016x}" for k in range(IMAGES)]
    records = {
        i: ImageRecord(i, f"img/{k}.jpg", f"images/{i}.jpg", 640, 480, 1000, "2026-01-01T00:00:00+00:00")
        for k, i in enumerate(ids)
    }
    Manifest(folder).save(records)
    labels = {
        i: [Label("cat", bbox=[0.1, 0.1, 0.2, 0.2]), Label("dog", bbox=[0.5, 0.5, 0.4, 0.4])] for i in ids
    }
    save_annotations(folder, AnnotationSet(Task.DETECTION, ["cat", "dog"], labels, {}))
    task = ImageTask(1, "Task 1", "2026-01-01T00:00:00+00:00", 500, ids)
    write_json(folder / "tasks.json", {"next_id": 2, "tasks": [task.as_dict()]}, indent=None)
    make_image(folder / "images" / f"{ids[0]}.jpg", size=(64, 48), fmt="JPEG")
    then = time.time() - 60  # settled files, as in a project in use: the read caches keep them
    for file in folder.glob("*.json"):
        os.utime(file, (then, then))
    return client, state, ids


def _cpu(action) -> float:
    """CPU seconds an action takes."""
    started = time.process_time()
    action()
    return time.process_time() - started


def test_a_big_project_stays_fast(tmp_path: Path, monkeypatch) -> None:
    client, state, ids = _big_project(tmp_path)
    url = "/api/projects/1/images"
    client.get(url, params={"limit": PAGE})  # the first read parses the files
    page = _cpu(lambda: client.get(url, params={"limit": PAGE, "offset": PAGE}))
    filtered = _cpu(lambda: client.get(url, params={"limit": PAGE, "classes": "cat", "facets": 1}))
    again = _cpu(lambda: client.get(url, params={"limit": PAGE, "classes": "cat", "facets": 1}))
    monkeypatch.setattr(manifest_module, "ImageRecord", _CountedRecord)
    thumb = _cpu(lambda: client.get(f"{url}/{ids[0]}/thumb"))
    built = _CountedRecord.built
    monkeypatch.undo()
    folder = state.store.dir(1)
    annotations = load_annotations(folder)
    annotations.images[ids[1]] = [Label("cat", bbox=[0.2, 0.2, 0.1, 0.1])]
    save = _cpu(lambda: save_annotations(folder, annotations))
    poll = _cpu(lambda: client.get("/api/projects/1/curation/uniqueness", params={"scores": "false"}))
    print(
        f"\n{IMAGES} images: page {page:.3f} s, filtered page with facets {filtered:.3f} s,"
        f" the same again {again:.3f} s, thumbnail {thumb:.3f} s ({built} records built),"
        f" save one label {save:.3f} s,"
        f" uniqueness poll {poll:.3f} s (CPU)"
    )
    assert built <= 2  # the thumbnail builds its own record, not one per image
    assert page < MAX_PAGE_SECONDS and filtered < MAX_PAGE_SECONDS
    assert again < MAX_REPEAT_SECONDS
    assert save < MAX_SAVE_SECONDS
