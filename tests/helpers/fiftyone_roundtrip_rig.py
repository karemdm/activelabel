"""Shared rig of the FiftyOne round-trip tests: scenes, truths and helpers to send, edit, pull and apply."""

import math
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pytest
from api_client import make_client, upload
from fiftyone import ViewField as F
from sample_images import make_image

from activelabel.annotate.fiftyone_tool import FiftyOneTool
from activelabel.fiftyone_bridge import datasets as bridge_datasets
from activelabel.fiftyone_bridge import sessions
from activelabel.labels.model import AnnotationSet, Label, load_annotations, save_annotations
from activelabel.labels.tasks import Task
from activelabel.sync.contract import ToolSettings
from activelabel.web.core import annotation_tools

ROOT_PREFIX = "test-activelabel-rt"
SIZES = [(64, 48), (80, 40)]  # width, height: never square, alternating per image
COUNT = 4
EPS = 1e-6
NAN = float("nan")


@dataclass
class Scene:
    """A project with its images and the ground truth it started with.

    Attributes:
        client: API test client.
        state: application state of the temporary workspace.
        pid: project id.
        ids: image id by image index.
        task: project type.
        folder: the project folder.
    """

    client: Any
    state: Any
    pid: int
    ids: list[str]
    task: Task
    folder: Path

    def labels(self) -> dict[str, list[Label]]:
        """The ground truth of the project now, by image id (an empty dict when there is none)."""
        saved = load_annotations(self.folder)
        return saved.images if saved else {}


# -- the project -------------------------------------------------------------------
def make_scene(tmp_path: Path, task: Task, classes: list[str], truth: dict[int, list[Label]]) -> Scene:
    """Create a project, upload ``COUNT`` images of alternating sizes and put ``truth`` in it.

    Args:
        tmp_path: temporary folder (the workspace goes inside).
        task: project type.
        classes: class names of the project.
        truth: labels by image index.

    Returns:
        The scene.
    """
    client, state = make_client(tmp_path)
    pid = state.store.create("rt", "", task, classes).id
    paths = [
        make_image(tmp_path / "src" / f"img{k}.png", size=SIZES[k % 2], seed=k, fmt="PNG")
        for k in range(COUNT)
    ]
    assert upload(client, pid, paths).status_code == 200
    by_name = {r.name: r.id for r in state.manifest(pid).all()}
    ids = [by_name[f"img{k}.png"] for k in range(COUNT)]
    scene = Scene(client, state, pid, ids, task, state.store.dir(pid))
    put_truth(scene, truth)
    return scene


def put_truth(scene: Scene, truth: dict[int, list[Label]]) -> None:
    """Replace the ground truth of the project.

    Args:
        scene: the project.
        truth: labels by image index (images without labels are left out of the file).
    """
    images = {scene.ids[k]: labels for k, labels in truth.items() if labels}
    classes = list(scene.state.store.get(scene.pid).classes)
    save_annotations(scene.folder, AnnotationSet(scene.task, classes, images, {"format": "activelabel"}))


def wait(scene: Scene, job: dict[str, Any]) -> dict[str, Any]:
    """Wait until a job ends.

    Args:
        scene: the project.
        job: the job as the API returned it.

    Returns:
        The finished job.
    """
    for _ in range(600):
        jobs = scene.client.get(f"/api/projects/{scene.pid}/jobs").json()
        data = next(j for j in jobs if j["id"] == job["id"])
        if data["status"] in ("done", "failed", "cancelled"):
            return data
        time.sleep(0.05)
    raise AssertionError("job did not finish")


def base_url(scene: Scene, session: str) -> str:
    """URL prefix of a session.

    Args:
        scene: the project.
        session: session id.

    Returns:
        The path before ``/pull``, ``/apply``.
    """
    return f"/api/projects/{scene.pid}/annotate/{session}"


def send(scene: Scene, **body: Any) -> dict[str, Any]:
    """Send a session to FiftyOne (scope ``all`` unless given) and return the job result.

    Args:
        scene: the project.
        **body: extra request fields (``scope``, ``ids``...).

    Returns:
        The result of the job (``session``, ``links``, maybe ``kept_fiftyone_edits``).
    """
    if scene.task is Task.KEYPOINTS:  # the API refuses these (#458): open the session as the API would
        return send_keypoints(scene)
    payload = {"tool": "fiftyone", "scope": "all", **body}
    reply = scene.client.post(f"/api/projects/{scene.pid}/annotate", json=payload)
    assert reply.status_code == 200, reply.text
    job = wait(scene, reply.json())
    assert job["status"] == "done", job
    return job["result"]


def send_keypoints(scene: Scene) -> dict[str, Any]:
    """Open a session on a keypoints project without the API (it refuses them: the App cannot edit them).

    The dataset, the tool and the session are the ones the API uses, so ``pull`` and ``apply`` still go
    through the API. This keeps the read path (what comes back from FiftyOne) tested.

    Args:
        scene: the project.

    Returns:
        ``{"session": ..., "links": ...}`` like the result of the send job.
    """
    project = scene.state.project(scene.pid)
    dataset = annotation_tools.prepare_dataset(project, scene.state)
    session_id = sessions.new_id()
    sent = FiftyOneTool().send(dataset, scene.ids, project, ToolSettings("fiftyone"), session_id)
    session = sessions.create(scene.folder, "fiftyone", "all", scene.ids, sent.links, sent.ref, session_id)
    return {"session": sessions.public(session), "links": sent.links}


def pull(scene: Scene, session: str) -> dict[str, Any]:
    """Bring the labels back and return the diff.

    Args:
        scene: the project.
        session: session id.

    Returns:
        The diff of the pull job.
    """
    reply = scene.client.post(f"{base_url(scene, session)}/pull")
    assert reply.status_code == 200, reply.text
    job = wait(scene, reply.json())
    assert job["status"] == "done", job
    return job["result"]["diff"]


def apply(scene: Scene, session: str) -> Any:
    """Apply the pulled labels.

    Args:
        scene: the project.
        session: session id.

    Returns:
        The HTTP response.
    """
    return scene.client.post(f"{base_url(scene, session)}/apply")


def flow(scene: Scene) -> tuple[str, dict[str, Any]]:
    """Send, then (after the caller edited FiftyOne) nothing more; used by tests that edit in between.

    Args:
        scene: the project.

    Returns:
        The session id and the send result.
    """
    result = send(scene)
    return result["session"]["id"], result


# -- FiftyOne side -----------------------------------------------------------------
def dataset_of(scene: Scene) -> Any:
    """The project's FiftyOne dataset.

    Args:
        scene: the project.

    Returns:
        The dataset (it must exist).
    """
    dataset = bridge_datasets.existing_dataset(scene.folder, scene.pid)
    assert dataset is not None
    dataset.reload()
    return dataset


def sample_of(scene: Scene, index: int) -> Any:
    """The sample of image ``index``.

    Args:
        scene: the project.
        index: image index.

    Returns:
        The sample, read fresh from the database.
    """
    return dataset_of(scene).match(F("image_id") == scene.ids[index]).first()


def edit(scene: Scene, index: int, change: Any) -> None:
    """Edit ``ground_truth`` of one image the way the App does, and save it.

    Args:
        scene: the project.
        index: image index.
        change: function that receives the sample and changes it in place.
    """
    sample = sample_of(scene, index)
    change(sample)
    sample.save()


def is_nan(value: Any) -> bool:
    """Whether ``value`` is a float NaN.

    Args:
        value: any value.

    Returns:
        True for NaN.
    """
    return isinstance(value, float) and math.isnan(value)


def fo_dump(value: Any) -> Any:
    """The content of a FiftyOne ground-truth value as plain Python, to compare with project labels.

    Args:
        value: ``Classification``, ``Detections``, ``Polylines``, ``Keypoints`` or None.

    Returns:
        ``(label, track, ...)`` tuples: a string for a classification; boxes, rings or points inside.
    """
    if value is None:
        return []
    kind = type(value).__name__
    if kind == "Classification":
        return value.label
    if kind == "Detections":
        return [(d.label, d.index, list(d.bounding_box)) for d in value.detections]
    if kind == "Polylines":
        return [
            (p.label, p.index, [[list(pt) for pt in ring] for ring in p.points], p.closed, p.filled)
            for p in value.polylines
        ]
    return [
        (k.label, k.index, [list(pt) for pt in k.points], list(k.visibility or []), list(k.box or []))
        for k in value.keypoints
    ]


def shape(label: Label) -> list[float]:
    """All the numbers of a label in one list (with markers so that different shapes never match).

    Args:
        label: the label.

    Returns:
        Flat list: box present flag and box, ring lengths and polygon points, keypoint count and points.
    """
    box = label.bbox or []
    rings = label.polygons or []
    points = label.keypoints or []
    return [
        len(box),
        *box,
        len(rings),
        *[len(r) for r in rings],
        *[v for ring in rings for p in ring for v in p],
        len(points),
        *[v for p in points for v in p],
    ]


def assert_same(actual: list[Label], expected: list[Label], where: str = "") -> None:
    """The two label lists are the same (class, track, geometry to 1e-6, in the same order).

    Args:
        actual: labels found.
        expected: labels expected.
        where: text that says where, for the failure message.
    """
    pair = (
        f"\n{where}\nactual:   {[x.as_dict() for x in actual]}\nexpected: {[x.as_dict() for x in expected]}"
    )
    assert len(actual) == len(expected), "count differs" + pair
    for a, e in zip(actual, expected, strict=True):
        assert (a.label, a.track) == (e.label, e.track), "class or track differs" + pair
        assert shape(a) == pytest.approx(shape(e), abs=EPS), "geometry differs" + pair


def assert_project(scene: Scene, expected: dict[int, list[Label]]) -> None:
    """The ground truth of the project is exactly ``expected`` (images not listed have no labels).

    Args:
        scene: the project.
        expected: labels by image index.
    """
    saved = scene.labels()
    for k, image_id in enumerate(scene.ids):
        assert_same(saved.get(image_id, []), expected.get(k, []), f"image {k}")


def assert_counts(diff: dict[str, Any], added: int, removed: int, edited: int, images: int) -> None:
    """The totals of a diff.

    Args:
        diff: the diff.
        added: labels added.
        removed: labels removed.
        edited: labels edited.
        images: images changed.
    """
    got = (diff["added"], diff["removed"], diff["edited"], diff["images_changed"])
    assert got == (added, removed, edited, images), diff


def per_class(diff: dict[str, Any]) -> dict[str, tuple[int, int, int]]:
    """Counts per class of a diff as ``{class: (added, removed, edited)}``.

    Args:
        diff: the diff.

    Returns:
        The tuples.
    """
    return {c: (v["added"], v["removed"], v["edited"]) for c, v in diff["per_class"].items()}


def problem_codes(diff: dict[str, Any]) -> set[str]:
    """The codes of the problems of a diff.

    Args:
        diff: the diff.

    Returns:
        The codes.
    """
    return {p["code"] for p in diff["problems"]}


# -- ground truths -----------------------------------------------------------------
def det_truth() -> dict[int, list[Label]]:
    """Detection labels: a track id, an image without labels, two objects of two classes.

    Returns:
        Labels by image index.
    """
    return {
        0: [
            Label("cat", bbox=[0.1, 0.125, 0.3, 0.375], track=3),
            Label("dog", bbox=[0.5, 0.25, 0.25, 0.5]),
        ],
        1: [Label("cat", bbox=[0.2, 0.1, 0.4, 0.5])],
        2: [],
        3: [Label("dog", bbox=[0.1, 0.1, 0.2, 0.2]), Label("cat", bbox=[0.5, 0.5, 0.3, 0.3])],
    }


def square(x: float, y: float, w: float, h: float) -> list[list[float]]:
    """A rectangle as a ring of four points.

    Args:
        x: left.
        y: top.
        w: width.
        h: height.

    Returns:
        The ring.
    """
    corners = [[x, y], [x + w, y], [x + w, y + h], [x, y + h]]
    return [[round(a, 6), round(b, 6)] for a, b in corners]  # the 6 decimals the project keeps


def seg_truth() -> dict[int, list[Label]]:
    """Segmentation labels: a triangle, a two-ring polygon, a five-point polygon with a track id.

    Returns:
        Labels by image index (every box is the box of its polygon).
    """
    ring_a, ring_b = square(0.5, 0.5, 0.2, 0.2), [[0.75, 0.1], [0.9, 0.1], [0.9, 0.3]]
    return {
        0: [
            Label("cat", bbox=[0.1, 0.1, 0.3, 0.4], polygons=[[[0.1, 0.1], [0.4, 0.1], [0.25, 0.5]]]),
            Label("dog", bbox=[0.5, 0.1, 0.4, 0.6], polygons=[ring_a, ring_b]),
        ],
        1: [Label("cat", bbox=[0.2, 0.2, 0.3, 0.4], polygons=[square(0.2, 0.2, 0.3, 0.4)])],
        2: [],
        3: [
            Label(
                "dog",
                bbox=[0.1, 0.1, 0.4, 0.4],
                polygons=[[[0.1, 0.2], [0.3, 0.1], [0.5, 0.2], [0.4, 0.5], [0.2, 0.5]]],
                track=4,
            ),
            Label("dog", bbox=[0.6, 0.6, 0.2, 0.2], polygons=[square(0.6, 0.6, 0.2, 0.2)]),
        ],
    }


def kp_truth() -> dict[int, list[Label]]:
    """Keypoint labels with visibility 0, 1 and 2, boxes larger than their points and a track id.

    Returns:
        Labels by image index.
    """
    return {
        0: [
            Label(
                "person",
                bbox=[0.1, 0.2, 0.6, 0.7],
                keypoints=[[0.2, 0.3, 2.0], [0.4, 0.5, 1.0], [0.0, 0.0, 0.0]],
            ),
            Label(
                "person",
                bbox=[0.05, 0.05, 0.9, 0.9],
                keypoints=[[0.3, 0.3, 2.0], [0.5, 0.4, 2.0], [0.6, 0.8, 1.0]],
                track=5,
            ),
        ],
        1: [
            Label(
                "person",
                bbox=[0.2, 0.2, 0.5, 0.6],
                keypoints=[[0.3, 0.3, 2.0], [0.5, 0.5, 2.0], [0.4, 0.7, 2.0]],
            )
        ],
        2: [],
        3: [
            Label(
                "person",
                bbox=[0.3, 0.3, 0.4, 0.4],
                keypoints=[[0.4, 0.4, 1.0], [0.5, 0.5, 1.0], [0.6, 0.6, 2.0]],
            )
        ],
    }


def cls_truth() -> dict[int, list[Label]]:
    """Classification labels (one class per image, one image without).

    Returns:
        Labels by image index.
    """
    return {0: [Label("cat")], 1: [Label("dog")], 2: [], 3: [Label("bird")]}
