"""Shared builders of the tests of cvat_remote."""

import math
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any

import pytest
from cvat_fake import FakeCvatServer
from sample_images import make_image
from sync_fakes import progress

from activelabel.annotations import links
from activelabel.core.storage import write_json
from activelabel.images.ingest import ingest_folder
from activelabel.images.manifest import Manifest
from activelabel.labels.model import AnnotationSet, Label, load_annotations, save_annotations
from activelabel.labels.tasks import Task
from activelabel.sync import apply as sync_apply
from activelabel.sync import plan as sync_plan
from activelabel.sync.contract import ToolSettings
from activelabel.sync.cvat.remote import CvatRemote
from activelabel.sync.plan_read import remote_name
from activelabel.workspace.projects import Project, ProjectStore
from activelabel.workspace.tasks_store import ImageTask

SETTINGS = ToolSettings("cvat", "https://cvat.test", "ana", "not-a-real-secret")
W, H = 200, 100
TOL = 1e-6


@dataclass
class Env:
    """A project on a temp dir, the fake CVAT and the real adapter between them."""

    store: ProjectStore
    project: Project
    ids: list[str]
    dir: Path
    server: FakeCvatServer
    remote: CvatRemote
    rid: str = ""
    tid: int = 0

    @property
    def pid(self) -> int:
        """The CVAT project id."""
        return int(self.rid)

    def label_id(self, name: str) -> int:
        """Id of a label of the CVAT project.

        Args:
            name: the label name.

        Returns:
            The label id.
        """
        return self.server.label_id(self.pid, name)


# -- helpers --------------------------------------------------------------------------------------------
def make_env(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    task: Task = Task.DETECTION,
    count: int = 3,
    labels: dict[int, list[Label]] | None = None,
    job_size: int | None = None,
    names: list[str] | None = None,
    schema: dict[str, Any] | None = None,
) -> Env:
    """A project with ``count`` 200 x 100 images in one local task, its ground truth and a fake CVAT.

    Args:
        tmp_path: pytest temp dir.
        monkeypatch: pytest monkeypatch (the HTTP layer is replaced).
        task: project type.
        count: number of images.
        labels: ground truth ``{image index: [Label]}``.
        job_size: images per job of the local task.
        names: image file names (``img0.png`` ...).
        schema: keypoint fields of the project (``keypoint_names``, ``keypoint_skeleton``), or None.

    Returns:
        The environment (not linked to CVAT yet).
    """
    server = FakeCvatServer().install(monkeypatch)
    store = ProjectStore(tmp_path / "projects")
    classes = ["cat", "dog"]
    project = store.create("Pets", "", task.value, classes, **(schema or {}))
    folder = tmp_path / "src"
    names = names or [f"img{i}.png" for i in range(count)]
    for i, name in enumerate(names):
        make_image(folder / name, size=(W, H), seed=i + 1, fmt="PNG" if name.endswith(".png") else "JPEG")
    manifest = Manifest(store.dir(project.id))
    ingest_folder(manifest, folder, folder)
    by_name = {r.name: r.id for r in manifest.all()}
    ids = [by_name[n] for n in names]
    directory = store.dir(project.id)
    local_task = ImageTask(1, "T", "2026-01-01T00:00:00", job_size, ids)
    write_json(directory / "tasks.json", {"next_id": 2, "tasks": [local_task.as_dict()]})
    env = Env(store, project, ids, directory, server, CvatRemote())
    for index, found in (labels or {}).items():
        set_local(env, index, found)
    return env


def plan(env: Env, **kw: Any) -> dict[str, Any]:
    """Compare the project with CVAT (``sync_plan.make_plan``).

    Args:
        env: the environment.
        **kw: options of ``make_plan`` (``direction``, ``scope``, ``task_id``, ``job``, ``create``).

    Returns:
        The plan summary.
    """
    return sync_plan.make_plan(env.store, env.project.id, "cvat", SETTINGS, env.remote, progress(), **kw)


def apply(
    env: Env, plan_id: str, resolutions: dict[str, str] | None = None, default: str | None = None
) -> dict[str, Any]:
    """Apply a plan (``sync_apply.apply_plan``).

    Args:
        env: the environment.
        plan_id: the plan.
        resolutions: ``{image_id: "local" | "remote"}`` for conflicts.
        default: choice for the conflicts without a resolution.

    Returns:
        The counts.
    """
    return sync_apply.apply_plan(
        env.store,
        env.project.id,
        "cvat",
        SETTINGS,
        env.remote,
        plan_id,
        resolutions or {},
        default,
        progress(),
    )


def sync(env: Env, **kw: Any) -> tuple[dict[str, Any], dict[str, Any]]:
    """Plan and apply in one go.

    Args:
        env: the environment.
        **kw: options of ``make_plan``.

    Returns:
        ``(plan, result)``.
    """
    p = plan(env, **kw)
    return p, apply(env, p["plan_id"])


def first_push(env: Env) -> dict[str, Any]:
    """Send the whole project to a new CVAT project and remember its ids.

    Args:
        env: the environment.

    Returns:
        The apply result.
    """
    p = plan(env, create=True)
    result = apply(env, p["plan_id"])
    link = links.get_link(env.dir, "cvat") or {}
    env.rid = str(link["remote_id"])
    env.tid = int(link["tasks"]["1"]["remote_task"])
    return result


def set_local(env: Env, index: int, labels: list[Label]) -> None:
    """Replace the ground truth of image ``index``.

    Args:
        env: the environment.
        index: image position.
        labels: its new labels.
    """
    found = load_annotations(env.dir) or AnnotationSet(env.project.task, list(env.project.classes), {}, {})
    found.images[env.ids[index]] = labels
    save_annotations(env.dir, found)


def local(env: Env, index: int) -> list[Label]:
    """Ground truth of image ``index`` (sorted by class and position).

    Args:
        env: the environment.
        index: image position.

    Returns:
        Its labels.
    """
    found = load_annotations(env.dir)
    labels = found.images.get(env.ids[index], []) if found else []
    return sorted(labels, key=lambda lb: (lb.label, flat(lb.bbox), flat(lb.keypoints)))


def frame_of(env: Env, index: int) -> int:
    """CVAT task frame of image ``index`` (from the link).

    Args:
        env: the environment.
        index: image position.

    Returns:
        The frame number.
    """
    entry = (links.get_link(env.dir, "cvat") or {})["items"][env.ids[index]]
    return int(entry["key"].partition(":")[2])


def flat(value: Any) -> list[float]:
    """Every number of a nested list, in order.

    Args:
        value: numbers, nested lists or None.

    Returns:
        The flat list.
    """
    if value is None:
        return []
    if isinstance(value, (list, tuple)):
        return [x for item in value for x in flat(item)]
    return [float(value)]


def shapes(env: Env, frame: int | None = None) -> list[dict[str, Any]]:
    """Shapes CVAT holds for the task (of one frame), in id order.

    Args:
        env: the environment.
        frame: only this task frame.

    Returns:
        The stored shapes.
    """
    found = env.server.annotations(env.tid)["shapes"]
    return [s for s in found if frame is None or s["frame"] == frame]


def rows(env: Env, frame: int | None = None) -> list[tuple[int, int, str, tuple[float, ...]]]:
    """``(frame, label id, type, points)`` of the CVAT shapes, points rounded to 6 decimals, sorted.

    Args:
        env: the environment.
        frame: only this task frame.

    Returns:
        One tuple per shape.
    """
    return sorted(
        (s["frame"], s["label_id"], s["type"], tuple(round(v, 6) for v in s["points"]))
        for s in shapes(env, frame)
    )


def px(x0: float, y0: float, x1: float, y1: float) -> list[float]:
    """Relative ``[x, y, w, h]`` of a pixel rectangle ``x0, y0, x1, y1`` of a 200 x 100 image.

    Args:
        x0: left.
        y0: top.
        x1: right.
        y1: bottom.

    Returns:
        The relative box.
    """
    return [x0 / W, y0 / H, (x1 - x0) / W, (y1 - y0) / H]


def rel_box(name: str, x0: float, y0: float, x1: float, y1: float) -> Label:
    """A detection label from a pixel rectangle.

    Args:
        name: the class.
        x0: left.
        y0: top.
        x1: right.
        y1: bottom.

    Returns:
        The label.
    """
    return Label(name, bbox=px(x0, y0, x1, y1))


def rel_poly(name: str, pts: list[tuple[float, float]]) -> Label:
    """A segmentation label from pixel vertices (its box is the box of the vertices).

    Args:
        name: the class.
        pts: ``(x, y)`` in pixels.

    Returns:
        The label.
    """
    xs, ys = [p[0] for p in pts], [p[1] for p in pts]
    return Label(
        name, bbox=px(min(xs), min(ys), max(xs), max(ys)), polygons=[[[x / W, y / H] for x, y in pts]]
    )


def rect(frame: int, label_id: int, pts: list[float], **extra: Any) -> dict[str, Any]:
    """A CVAT rectangle shape.

    Args:
        frame: task frame.
        label_id: the label.
        pts: ``[xtl, ytl, xbr, ybr]`` in pixels.
        **extra: more fields (``rotation``, ``occluded``, ``z_order`` ...).

    Returns:
        The shape.
    """
    return {"type": "rectangle", "frame": frame, "label_id": label_id, "points": pts, **extra}


def poly(frame: int, label_id: int, pts: list[float], **extra: Any) -> dict[str, Any]:
    """A CVAT polygon shape.

    Args:
        frame: task frame.
        label_id: the label.
        pts: ``[x0, y0, x1, y1, ...]`` in pixels.
        **extra: more fields (``group``, ``occluded`` ...).

    Returns:
        The shape.
    """
    return {"type": "polygon", "frame": frame, "label_id": label_id, "points": pts, **extra}


def same_without_ids(a: dict[str, Any], b: dict[str, Any]) -> bool:
    """Whether two CVAT objects are equal apart from their ids.

    Args:
        a: one object.
        b: the other.

    Returns:
        True when equal.
    """
    return {k: v for k, v in a.items() if k != "id"} == {k: v for k, v in b.items() if k != "id"}


def rotated_box(pts: list[float], degrees: float) -> list[float]:
    """Pixel box ``[x0, y0, x1, y1]`` that encloses a rectangle rotated clockwise around its center.

    Args:
        pts: ``[xtl, ytl, xbr, ybr]``.
        degrees: rotation.

    Returns:
        The enclosing axis-aligned rectangle.
    """
    cx, cy = (pts[0] + pts[2]) / 2, (pts[1] + pts[3]) / 2
    hw, hh = (pts[2] - pts[0]) / 2, (pts[3] - pts[1]) / 2
    a = math.radians(degrees)
    ex = hw * abs(math.cos(a)) + hh * abs(math.sin(a))
    ey = hw * abs(math.sin(a)) + hh * abs(math.cos(a))
    return [cx - ex, cy - ey, cx + ex, cy + ey]


class DrawOnce:
    """A hook for ``FakeCvatServer.after``: a person draws a box between the read and the PUT of a push."""

    def __init__(self, env: Env, points: list[float]) -> None:
        """Remember what to draw.

        Args:
            env: the environment.
            points: the rectangle, in pixels.
        """
        self.env, self.points, self.reads = env, points, 0

    def __call__(self) -> None:
        """Draw the box right after the second read of the task (the one of ``write``)."""
        self.reads += 1
        if self.reads == 2:
            self.env.server.add_shape(self.env.tid, rect(1, self.env.label_id("dog"), self.points))


@pytest.fixture
def detection(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Env:
    """Three images; img0 has a cat and a dog, img1 a cat, img2 nothing; already sent to CVAT."""
    env = make_env(
        tmp_path,
        monkeypatch,
        labels={
            0: [rel_box("cat", 20, 20, 80, 60), rel_box("dog", 100, 10, 140, 40)],
            1: [rel_box("cat", 50, 25, 150, 75)],
        },
    )
    first_push(env)
    return env


RING_A = [(20, 10), (100, 10), (60, 80)]
RING_B = [(120, 20), (180, 20), (180, 60), (120, 60)]
RING_C = [(5, 60), (40, 60), (40, 95)]


def rel_ring(ring: list[tuple[float, float]]) -> list[list[float]]:
    """A ring of pixel vertices as relative points.

    Args:
        ring: ``(x, y)`` in pixels.

    Returns:
        The relative points.
    """
    return [[x / W, y / H] for x, y in ring]


def two_part_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Env:
    """A segmentation project whose image 1 has one dog of two parts, already sent to CVAT.

    Args:
        tmp_path: pytest temp dir.
        monkeypatch: pytest monkeypatch.

    Returns:
        The linked environment.
    """
    dog = Label("dog", bbox=px(20, 10, 180, 80), polygons=[rel_ring(RING_A), rel_ring(RING_B)])
    env = make_env(tmp_path, monkeypatch, Task.SEGMENTATION, labels={0: [rel_poly("cat", RING_A)], 1: [dog]})
    first_push(env)
    return env


# -- push: local edits -> CVAT, untouched shapes stay ---------------------------------------------------
def decorate(env: Env) -> dict[int, dict[str, Any]]:
    """Give the shapes of img0 everything a person adds in CVAT; return them by label id.

    Args:
        env: the environment (synchronized).

    Returns:
        ``{label id: stored shape}``.
    """
    srv = env.server
    spec = srv.add_attribute(env.label_id("dog"), "colour")
    spec_cat = srv.add_attribute(env.label_id("cat"), "colour")
    a, b = shapes(env, 0)
    srv.edit_shape(
        env.tid,
        a["id"],
        occluded=True,
        z_order=3,
        group=1,
        attributes=[{"spec_id": spec_cat, "value": "grey"}],
    )
    srv.edit_shape(
        env.tid,
        b["id"],
        rotation=30,
        z_order=5,
        source="auto",
        attributes=[{"spec_id": spec, "value": "brown"}],
    )
    return {s["label_id"]: s for s in shapes(env, 0)}


# -- shape types the project does not convert -----------------------------------------------------------
def add_unsupported(env: Env) -> None:
    """Draw an ellipse, a polyline and a mask on img0 and an oblong cuboid-free set of extras.

    Args:
        env: the environment (synchronized, detection).
    """
    any_label = env.label_id("cat")
    env.server.add_shape(
        env.tid, {"type": "ellipse", "frame": 0, "label_id": any_label, "points": [100, 60, 140, 80]}
    )
    env.server.add_shape(
        env.tid, {"type": "polyline", "frame": 0, "label_id": any_label, "points": [10, 10, 40, 40, 60, 10]}
    )
    env.server.add_shape(
        env.tid,
        {"type": "mask", "frame": 0, "label_id": any_label, "points": [0, 0, 5, 3, 7, 10, 10, 20, 12]},
    )


def skeleton_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[Env, int, int, int]:
    """A keypoints project sent to CVAT, with a skeleton label ``body`` (head, tail) drawn on frame 1.

    Args:
        tmp_path: pytest temp dir.
        monkeypatch: pytest monkeypatch.

    Returns:
        The environment, the skeleton label id and the head and tail sublabel ids.
    """
    env = make_env(
        tmp_path,
        monkeypatch,
        Task.KEYPOINTS,
        labels={0: [Label("cat", bbox=px(20, 20, 100, 50), keypoints=[[0.1, 0.2, 2.0]])]},
    )
    first_push(env)
    sk = env.server._add_label(  # noqa: SLF001 - what a person does in CVAT
        env.pid,
        {
            "name": "body",
            "type": "skeleton",
            "sublabels": [{"name": "head", "type": "points"}, {"name": "tail"}],
        },
    )
    head, tail = (x["id"] for x in sk["sublabels"])
    env.server.add_shape(
        env.tid,
        {
            "type": "skeleton",
            "frame": 1,
            "label_id": sk["id"],
            "points": [],
            "elements": [
                {"type": "points", "label_id": head, "points": [40, 30]},
                {"type": "points", "label_id": tail, "points": [120, 60], "occluded": True},
            ],
        },
    )
    return env, sk["id"], head, tail


# -- tracks (video) -------------------------------------------------------------------------------------
@pytest.fixture
def video(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Env:
    """A video task (start 10, step 5, 6 frames, 2 jobs) with one tracked cat, linked by name."""
    names = [f"clip_frame_{10 + 5 * i:06d}.jpg" for i in range(6)]
    env = make_env(tmp_path, monkeypatch, count=6, names=names, job_size=3)
    srv = env.server
    info = srv.add_project(remote_name(env.project), ["cat", "dog"])
    env.rid = str(info["id"])
    env.tid = srv.add_task(
        info["id"], "clip", [("clip.mp4", W, H)], segment_size=3, video={"size": 6, "start": 10, "step": 5}
    )
    cat = env.label_id("cat")
    track = {
        "frame": 0,
        "label_id": cat,
        "group": 0,
        "source": "manual",
        "shapes": [
            {"type": "rectangle", "frame": 0, "points": [20, 20, 60, 60]},
            {"type": "rectangle", "frame": 3, "points": [80, 20, 120, 60]},
            {"type": "rectangle", "frame": 4, "points": [80, 20, 120, 60], "outside": True},
        ],
    }
    srv.put(env.tid, {"tracks": [track]})
    return env


def track_boxes(env: Env) -> dict[int, list[float]]:
    """Pixel boxes of the tracked labels per image index (from the project ground truth).

    Args:
        env: the video environment.

    Returns:
        ``{image index: relative bbox}`` for the images that have a label.
    """
    out: dict[int, list[float]] = {}
    for i in range(len(env.ids)):
        labels = local(env, i)
        if labels:
            out[i] = flat(labels[0].bbox)
    return out


# -- label attributes (#702) ----------------------------------------------------------------------------
ATTRIBUTES = [
    {"name": "color", "type": "choice", "options": ["red", "blue"], "default": "red", "classes": ["cat"]},
    {"name": "checked", "type": "bool"},
    {"name": "owner", "type": "text", "classes": ["dog"], "mutable": False},
    {"name": "size", "type": "number", "default": 1, "classes": ["cat"]},
]
CAT_BOX = (20, 20, 80, 60)
DOG_BOX = (100, 10, 140, 40)


def set_attributes(env: Env, specs: list[dict[str, Any]] | None = None) -> None:
    """Give the project its label attributes (the sync reads them from the store).

    Args:
        env: the environment.
        specs: the attributes (the ones above by default).
    """
    env.project = env.store.update(env.project.id, attributes=ATTRIBUTES if specs is None else specs)


def label_specs(env: Env, name: str) -> dict[str, dict[str, Any]]:
    """The attribute specs a CVAT label has, by name.

    Args:
        env: the environment.
        name: the label name.

    Returns:
        ``{attribute name: spec}``.
    """
    return {a["name"]: a for a in env.server.labels[env.label_id(name)]["attributes"]}


def values_of(env: Env, item: dict[str, Any], label_id: int | None = None) -> dict[str, str]:
    """The attribute values of a stored shape, tag, track or keyframe, by attribute name.

    Args:
        env: the environment.
        item: a CVAT object with ``attributes``.
        label_id: its label (a keyframe has none: the one of its track); default: ``item["label_id"]``.

    Returns:
        ``{attribute name: value text}``.
    """
    names = {a["id"]: a["name"] for a in env.server.labels[label_id or item["label_id"]]["attributes"]}
    return {names[a["spec_id"]]: a["value"] for a in item["attributes"]}


def cat_of(env: Env, index: int = 0) -> Label:
    """The cat of image ``index`` (project side).

    Args:
        env: the environment.
        index: image position.

    Returns:
        Its label.
    """
    return next(lb for lb in local(env, index) if lb.label == "cat")


def retag(env: Env, index: int, attributes: dict[str, Any]) -> None:
    """Give the label of image ``index`` (its geometry and track as they are) other attribute values.

    As an edit in the annotator (``provenance.settle_sources``), the box is no longer ``interpolated``.

    Args:
        env: the environment.
        index: image position.
        attributes: the new values.
    """
    set_local(env, index, [replace(lb, attributes=attributes, interpolated=None) for lb in local(env, index)])


@pytest.fixture
def attributed(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Env:
    """Two images: a blue cat (size 2.5) and a dog owned by ana; the project has attributes; sent to CVAT."""
    env = make_env(
        tmp_path,
        monkeypatch,
        labels={
            0: [Label("cat", bbox=px(*CAT_BOX), attributes={"color": "blue", "size": 2.5})],
            1: [Label("dog", bbox=px(*DOG_BOX), attributes={"owner": "ana"})],
        },
    )
    set_attributes(env)
    first_push(env)
    return env


# -- objects of several parts in tracks (#649) ---------------------------------------------------------------
PART_A = [20.0, 10.0, 60.0, 10.0, 40.0, 40.0]
PART_B = [120.0, 20.0, 180.0, 20.0, 150.0, 60.0]
PART_C = [80.0, 60.0, 110.0, 60.0, 95.0, 90.0]


def tracked_dog(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, parts: list[list[float]], group: int) -> Env:
    """A segmentation video task (6 frames) with one dog tracked on frames 0..3: one polygon track per part.

    Args:
        tmp_path: pytest temp dir.
        monkeypatch: pytest monkeypatch.
        parts: the pixel points of each part (one track each).
        group: the CVAT group of the tracks.

    Returns:
        The environment, linked by the first sync.
    """
    names = [f"clip_frame_{i:06d}.jpg" for i in range(6)]
    env = make_env(tmp_path, monkeypatch, Task.SEGMENTATION, count=6, names=names)
    srv = env.server
    info = srv.add_project(remote_name(env.project), ["cat", "dog"])
    env.rid = str(info["id"])
    env.tid = srv.add_task(info["id"], "clip", [("clip.mp4", W, H)], video={"size": 6, "start": 0, "step": 1})
    dog = env.label_id("dog")
    tracks = [
        {
            "frame": 0,
            "label_id": dog,
            "group": group,
            "source": "manual",
            "shapes": [
                {"type": "polygon", "frame": 0, "points": part},
                {"type": "polygon", "frame": 4, "points": part, "outside": True},
            ],
        }
        for part in parts
    ]
    srv.put(env.tid, {"tracks": tracks})
    sync(env)
    return env


@pytest.fixture
def parted(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Env:
    """A dog of two parts: two polygon tracks in group 3 (see :func:`tracked_dog`).

    Args:
        tmp_path: pytest temp dir.
        monkeypatch: pytest monkeypatch.

    Returns:
        The linked environment.
    """
    return tracked_dog(tmp_path, monkeypatch, [PART_A, PART_B], 3)


def rings_px(label: Label) -> list[list[float]]:
    """The rings of a label as flat pixel lists.

    Args:
        label: A polygon label.

    Returns:
        ``[x0, y0, x1, y1, ...]`` in pixels for each ring.
    """
    return [[v * (W if n % 2 == 0 else H) for n, v in enumerate(flat(ring))] for ring in label.polygons or []]
