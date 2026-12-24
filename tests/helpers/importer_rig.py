"""The project, the expected labels and the files of each format for the importer round-trip tests."""

import json
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pytest
from api_client import make_client, upload
from fastapi.testclient import TestClient
from make_video import make_video
from sample_images import make_image

from activelabel.labels.model import Label, load_annotations
from activelabel.web.core.state import AppState
from activelabel.workspace.tasks_store import TaskStore

W, H = 64, 48
NAMES = ("a.png", "b.png", "c.png", "d.png", "e.png")
CLASSES = ["cat", "dog", "bird"]
COCO_IDS = {"cat": 4, "dog": 1, "bird": 9, "fish": 0}  # not sorted, not 1..n, one id 0
Pixels = tuple[float, ...]
Boxes = dict[str, list[tuple[str, int, int, int, int]]]
FORMATS = ["coco", "yolo", "voc", "cvat"]


# -- expected labels, written in pixels ---------------------------------------------------------------
def rel_box(x: float, y: float, w: float, h: float) -> list[float]:
    """Relative ``[x, y, w, h]`` of a box given in pixels of a 64x48 image.

    Args:
        x: left edge in pixels.
        y: top edge in pixels.
        w: width in pixels.
        h: height in pixels.

    Returns:
        The box as the importer stores it (0..1).
    """
    return [x / W, y / H, w / W, h / H]


def box(name: str, x: float, y: float, w: float, h: float, track: int | None = None) -> Label:
    """Expected detection label from a box in pixels.

    Args:
        name: class name.
        x: left edge in pixels.
        y: top edge in pixels.
        w: width in pixels.
        h: height in pixels.
        track: expected track id, or None.

    Returns:
        The label the importer should store.
    """
    return Label(name, bbox=rel_box(x, y, w, h), track=track)


def poly(name: str, rings: list[list[tuple[float, float]]], bbox: Pixels | None = None) -> Label:
    """Expected segmentation label from rings in pixels.

    Args:
        name: class name.
        rings: polygon rings as ``(x, y)`` pixel points.
        bbox: ``(x, y, w, h)`` in pixels when the file gives one; else the box around all points.

    Returns:
        The label the importer should store.
    """
    xs = [p[0] for ring in rings for p in ring]
    ys = [p[1] for ring in rings for p in ring]
    x, y, w, h = bbox if bbox else (min(xs), min(ys), max(xs) - min(xs), max(ys) - min(ys))
    polygons = [[[px / W, py / H] for px, py in ring] for ring in rings]
    return Label(name, bbox=rel_box(x, y, w, h), polygons=polygons)


def pose(name: str, bbox: Pixels, points: list[tuple[float, float, int]]) -> Label:
    """Expected pose label from a box and ``(x, y, visibility)`` points in pixels.

    Args:
        name: class name.
        bbox: ``(x, y, w, h)`` in pixels.
        points: keypoints as ``(x, y, v)`` with v 0, 1 or 2.

    Returns:
        The label the importer should store.
    """
    return Label(name, bbox=rel_box(*bbox), keypoints=[[px / W, py / H, float(v)] for px, py, v in points])


def flat(value: Any) -> list[float]:
    """All numbers of a nested list, in order.

    Args:
        value: a number, a list, or None.

    Returns:
        The numbers (empty for None).
    """
    if value is None:
        return []
    if isinstance(value, (int, float)):
        return [float(value)]
    return [n for item in value for n in flat(item)]


def same_labels(got: list[Label] | None, want: list[Label], where: str) -> None:
    """Assert two label lists are equal (same order), numbers within 1e-6 relative.

    Args:
        got: the stored labels (None means the image has no entry).
        want: the expected labels.
        where: text for the failure message.
    """
    assert got is not None, f"{where}: no labels stored, expected {len(want)}"
    assert [lb.label for lb in got] == [lb.label for lb in want], f"{where}: classes {got} vs {want}"
    assert [lb.track for lb in got] == [lb.track for lb in want], f"{where}: tracks"
    for g, w in zip(got, want, strict=True):
        for part in ("bbox", "polygons", "keypoints"):
            gv, wv = flat(getattr(g, part)), flat(getattr(w, part))
            assert gv == pytest.approx(wv, rel=1e-6, abs=1e-9), f"{where}: {part} {gv} vs {wv}"
            assert (getattr(g, part) is None) == (getattr(w, part) is None), f"{where}: {part} presence"


def same_images(got: dict[Any, list[Label] | None], want: dict[Any, list[Label] | None], where: str) -> None:
    """Assert the stored labels of every image equal the expected ones (None = no entry or empty).

    Args:
        got: stored labels by image name (or by frame).
        want: expected labels by the same keys.
        where: text for the failure message.
    """
    for key, labels in want.items():
        if labels is None:
            assert not got.get(key), f"{where}: {key} should have no labels, has {got.get(key)}"
        else:
            same_labels(got.get(key), labels, f"{where} {key}")
    for key in got:
        assert key in want, f"{where}: unexpected image {key}"


# -- a workspace with one project -----------------------------------------------------------------------
@dataclass
class Rig:
    """A temporary workspace with project 1 and its images."""

    client: TestClient
    state: AppState
    task: str

    def check(self, files: list[tuple[str, str]], **form: Any) -> dict[str, Any]:
        """Upload annotation files and return the validation report (status 200).

        Args:
            files: ``(file name, text)`` pairs.
            **form: extra form fields (``task`` for a video task, ``class_name``).

        Returns:
            The report with its ``token``.
        """
        response = self.client.post(
            "/api/projects/1/annotations",
            files=[("files", (name, text.encode())) for name, text in files],
            data={k: str(v) for k, v in form.items()},
        )
        assert response.status_code == 200, response.text
        return response.json()

    def load(
        self, files: list[tuple[str, str]], mode: str = "replace", action: str = "import", **form: Any
    ) -> dict[str, Any]:
        """Check and apply annotation files; returns the apply summary (status 200).

        Args:
            files: ``(file name, text)`` pairs.
            mode: ``replace`` or ``merge``.
            action: the apply action.
            **form: extra form fields of the check.

        Returns:
            The summary of the import.
        """
        report = self.check(files, **form)
        assert report["can_import"], report
        done = self.client.post(
            f"/api/projects/1/annotations/{report['token']}/apply", json={"action": action, "mode": mode}
        )
        assert done.status_code == 200, done.text
        return done.json()

    def stored(self) -> dict[str, list[Label] | None]:
        """Stored ground truth by image name (None when the image has no entry)."""
        records = self.state.manifest(1).load()
        found = load_annotations(self.state.store.dir(1))
        images = found.images if found else {}
        return {rec.name: images.get(rec.id) for rec in records.values()}

    def classes(self) -> list[str]:
        """Classes of the project."""
        return list(self.state.store.get(1).classes)

    def frames(self, task_id: int = 1) -> dict[int, list[Label] | None]:
        """Stored labels of a video task by video frame (None when the frame has no entry)."""
        stored = TaskStore(self.state.store.dir(1)).get(task_id)
        records = self.state.manifest(1).load()
        found = load_annotations(self.state.store.dir(1))
        images = found.images if found else {}
        return {records[i].frame: images.get(i) for i in stored.images}


def make_rig(tmp_path: Path, task: str = "detection", classes: list[str] | None = None) -> Rig:
    """Workspace with project 1 of this task and five 64x48 images ``a.png`` .. ``e.png``.

    Args:
        tmp_path: pytest temporary folder.
        task: project task.
        classes: classes of the project.

    Returns:
        The rig.
    """
    client, state = make_client(tmp_path)
    state.store.create("P", "", task, classes or [])
    paths = [make_image(tmp_path / "src" / n, size=(W, H), seed=i) for i, n in enumerate(NAMES)]
    assert upload(client, 1, paths, list(NAMES)).status_code == 200
    return Rig(client, state, task)


def wait(client: TestClient, job: dict[str, Any]) -> dict[str, Any]:
    """Wait for a job to end.

    Args:
        client: API client.
        job: the job as returned when it was created.

    Returns:
        The finished job.
    """
    for _ in range(400):
        current = next(j for j in client.get("/api/projects/1/jobs").json() if j["id"] == job["id"])
        if current["status"] in ("done", "failed", "cancelled"):
            return current
        time.sleep(0.05)
    raise AssertionError("job did not finish")


def make_video_rig(tmp_path: Path, tasks: int = 1) -> Rig:
    """Workspace with a detection project and a 60-frame 64x48 video; each task takes frames 10..50 step 10.

    Args:
        tmp_path: pytest temporary folder.
        tasks: number of video tasks.

    Returns:
        The rig.
    """
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    path = make_video(tmp_path / "clip.mp4")
    video = client.post("/api/projects/1/videos", files={"file": (path.name, path.read_bytes())}).json()["id"]
    for i in range(tasks):
        job = client.post(
            "/api/projects/1/tasks/from-video",
            json={"video": video, "name": f"T{i}", "start": 10, "stop": 50, "step": 10},
        )
        assert wait(client, job.json())["status"] == "done"
    return Rig(client, state, "detection")


# -- files of each format, written from boxes -----------------------------------------------------------
def expected_boxes(boxes: Boxes) -> dict[str, list[Label] | None]:
    """Labels the importer should store for these boxes (an image listed with no box has an empty list).

    Args:
        boxes: ``{image name: [(class, x, y, w, h) in pixels]}``.

    Returns:
        Expected labels by image name.
    """
    return {n: [box(c, *b) for c, *b in items] for n, items in boxes.items()}


def coco_files(boxes: Boxes, classes: list[str] | None = None) -> list[tuple[str, str]]:
    """One COCO file for these boxes (image ids and category ids are not 0..n-1).

    Args:
        boxes: ``{image name: [(class, x, y, w, h)]}``.
        classes: category names in file order.

    Returns:
        ``[(file name, text)]``.
    """
    names = list(boxes)
    images = [{"id": 10 + 5 * i, "file_name": n, "width": W, "height": H} for i, n in enumerate(names)]
    anns = []
    for i, name in enumerate(names):
        for cls, x, y, w, h in boxes[name]:
            anns.append(
                {
                    "id": len(anns) + 100,
                    "image_id": 10 + 5 * i,
                    "category_id": COCO_IDS[cls],
                    "bbox": [x, y, w, h],
                }
            )
    cats = [{"id": COCO_IDS[c], "name": c} for c in (classes or CLASSES)]
    return [("instances.json", json.dumps({"images": images, "annotations": anns, "categories": cats}))]


def yolo_files(boxes: Boxes, classes: list[str] | None = None) -> list[tuple[str, str]]:
    """YOLO txt files (and data.yaml) for these boxes.

    Args:
        boxes: ``{image name: [(class, x, y, w, h)]}``.
        classes: names in index order for ``data.yaml``.

    Returns:
        ``[(file name, text)]``.
    """
    names = classes or CLASSES
    files = [("data.yaml", "names: " + json.dumps(names))]
    for image, items in boxes.items():
        lines = [
            f"{names.index(c)} {(x + w / 2) / W!r} {(y + h / 2) / H!r} {w / W!r} {h / H!r}"
            for c, x, y, w, h in items
        ]
        files.append((f"{Path(image).stem}.txt", "\n".join(lines) + ("\n" if lines else "")))
    return files


def voc_files(boxes: Boxes, classes: list[str] | None = None) -> list[tuple[str, str]]:
    """One Pascal VOC XML per image for these boxes (coordinates as written).

    Args:
        boxes: ``{image name: [(class, x, y, w, h)]}``.
        classes: unused (VOC has no class list); kept so all builders have one signature.

    Returns:
        ``[(file name, text)]``.
    """
    files = []
    for image, items in boxes.items():
        objects = "".join(
            f"<object><name>{c}</name><bndbox><xmin>{x}</xmin><ymin>{y}</ymin><xmax>{x + w}</xmax>"
            f"<ymax>{y + h}</ymax></bndbox></object>"
            for c, x, y, w, h in items
        )
        xml = (
            f"<annotation><filename>{image}</filename>"
            f"<size><width>{W}</width><height>{H}</height><depth>3</depth></size>{objects}</annotation>"
        )
        files.append((f"{Path(image).stem}.xml", xml))
    return files


def cvat_files(boxes: Boxes, classes: list[str] | None = None) -> list[tuple[str, str]]:
    """One CVAT for images 1.1 XML for these boxes.

    Args:
        boxes: ``{image name: [(class, x, y, w, h)]}``.
        classes: labels declared in the meta.

    Returns:
        ``[(file name, text)]``.
    """
    labels = "".join(f"<label><name>{c}</name></label>" for c in (classes or CLASSES))
    images = []
    for i, (image, items) in enumerate(boxes.items()):
        shapes = "".join(
            f'<box label="{c}" occluded="0" source="manual" xtl="{x}" ytl="{y}" xbr="{x + w}" ybr="{y + h}" '
            'z_order="0"/>'
            for c, x, y, w, h in items
        )
        images.append(f'<image id="{i}" name="{image}" width="{W}" height="{H}">{shapes}</image>')
    xml = (
        f"<annotations><version>1.1</version><meta><task><labels>{labels}</labels></task></meta>"
        + "".join(images)
        + "</annotations>"
    )
    return [("annotations.xml", xml)]


BUILDERS = {"coco": coco_files, "yolo": yolo_files, "voc": voc_files, "cvat": cvat_files}

V1: Boxes = {
    "a.png": [("cat", 5, 5, 20, 10), ("dog", 30, 10, 20, 20)],
    "b.png": [("cat", 0, 0, 10, 10)],
    "c.png": [],
    "d.png": [("bird", 8, 8, 40, 30)],
}
# v1 edited: a box moved, a box deleted, another added; a class changed; an empty image gets a box; d dropped
V2: Boxes = {
    "a.png": [("cat", 6, 7, 20, 10), ("bird", 40, 30, 10, 10)],
    "b.png": [("dog", 0, 0, 10, 10)],
    "c.png": [("cat", 1, 1, 5, 5)],
}


RING_A = [(10, 5), (40, 8), (50, 30), (20, 40)]
RING_HOLE = [(15, 15), (25, 15), (25, 25), (15, 25)]
RING_B = [(0, 0), (30, 0), (0, 20)]
