"""Projects and plans the tests of the data split build (a project with given images, labels and videos)."""

import math
import random
from collections import Counter

from activelabel.datasets.groups import Group
from activelabel.datasets.options import parse_options
from activelabel.datasets.splitter import plan_split
from activelabel.images.manifest import ImageRecord, Manifest
from activelabel.images.similarity_index import SimilarityStore
from activelabel.labels.model import AnnotationSet, Label, save_annotations
from activelabel.labels.tasks import Task
from activelabel.labels.tasks import Task as _Task
from activelabel.workspace.projects import ProjectStore
from activelabel.workspace.tasks_store import TaskStore


def build(tmp_path, spec, task="detection", videos=None, tasks=None, fps=None, names=None):
    """A project whose images are ``spec``: ``{image id: [class names]}`` (empty = marked
    as having no objects, the background; ``None`` = never annotated).

    ``videos`` maps image ids to a video id (frames are numbered in spec order; with ``fps`` they get
    a time too); ``names`` gives some images another original name than ``<id>.png``.
    """
    names = names or {}
    store = ProjectStore(tmp_path / "projects")
    project = store.create("P", "", task, ["a", "b", "c", "rare"])
    pdir = store.dir(project.id)
    videos = videos or {}
    records = []
    counters: dict[str, int] = {}
    for i in spec:
        video = videos.get(i, "")
        if video:
            counters[video] = counters.get(video, -1) + 1
        frame = counters.get(video) if video else None
        time = frame / fps if fps and frame is not None else None
        records.append(
            ImageRecord(
                i,
                names.get(i, f"{i}.png"),
                f"images/{i}.png",
                8,
                8,
                1,
                "t",
                video=video,
                frame=frame,
                time=time,
            )
        )
    for chunk in tasks or [list(spec)]:  # tasks first: unplaced images would become an extra task
        TaskStore(pdir).create(images=chunk)
    Manifest(pdir).add(records)
    kind = Task(task)
    images = {
        i: [Label(c) if kind == Task.CLASSIFICATION else Label(c, bbox=[0, 0, 0.5, 0.5]) for c in cs]
        for i, cs in spec.items()
        if cs is not None
    }
    save_annotations(pdir, AnnotationSet(kind, project.classes, images, {}))
    return pdir, project


def balanced(n=100):
    """Up to 100 images, one class each: a (50), b (30), c (10), rare (10)."""
    classes = ["a"] * 50 + ["b"] * 30 + ["c"] * 10 + ["rare"] * 10
    return {f"i{k:03d}": [c] for k, c in enumerate(classes[:n])}


def plan(pdir, project, **options):
    return plan_split(pdir, project, parse_options(options, [t.id for t in TaskStore(pdir).load()]))


def part_of(p):
    return {i: name for name, ids in p.parts.items() for i in ids}


def video_case(tmp_path, frames=50, fps=2, **extra):
    """One video of ``frames`` frames plus two single images: the case that used to give 98/2/0."""
    spec = {f"f{k:02d}": ["a"] for k in range(frames)} | {"x1": ["a"], "x2": ["b"]}
    videos = {f"f{k:02d}": "v1" for k in range(frames)}
    return build(tmp_path, spec, videos=videos, fps=fps, **extra)


def segments_of(p, part):
    (video,) = p.videos
    return [s for s in video["segments"] if s["part"] == part]


def build_with(tmp_path, task, labels_by_image):
    """A project of ``task`` whose images carry exactly these ``Label`` lists."""

    pdir, project = build(tmp_path, {i: ["a"] for i in labels_by_image}, task=task)
    images = {i: v for i, v in labels_by_image.items() if v}
    save_annotations(pdir, AnnotationSet(_Task(task), project.classes, images, {}))
    return pdir, project


def codes(p):
    return {w["code"]: w for w in p.warnings}


SHARES = {"train": 0.7, "val": 0.2, "test": 0.1}


KINDS = ("imbalanced", "longtail", "multilabel", "videos")


def zipf_counts(rng: random.Random, classes: int, images: int) -> list[int]:
    """Images per class following a Zipf-like law (at least 1 each).

    Args:
        rng: random generator.
        classes: number of classes.
        images: about how many images in total.

    Returns:
        The count of each class, most frequent first.
    """
    weights = [1 / (rank + 1) ** rng.uniform(0.8, 2.0) for rank in range(classes)]
    return [max(1, round(images * w / sum(weights))) for w in weights]


def synthetic(
    kind: str, rng: random.Random
) -> tuple[list[str], dict[str, set[str]], dict[str, str], dict[str, str]]:
    """A random dataset of one of ``KINDS``.

    ``imbalanced``/``longtail``: one class per image with Zipf counts (long tail: three classes of 1-6
    images); ``multilabel``: 1-4 classes per image; ``videos``: 10-60 videos of 1-40 frames (a main class,
    sometimes a second one) plus single images linked in near-duplicate pairs.

    Args:
        kind: one of ``KINDS``.
        rng: random generator.

    Returns:
        Image ids, classes of each image, video of each frame, near-duplicate links (``dup -> kept``).
    """
    names = [f"c{j}" for j in range(rng.randint(3, 25))]
    images: list[str] = []
    classes_of: dict[str, set[str]] = {}
    videos: dict[str, str] = {}
    duplicate_of: dict[str, str] = {}
    if kind in ("imbalanced", "longtail"):
        counts = zipf_counts(rng, len(names), rng.randint(80, 600))
        if kind == "longtail":
            counts[-3:] = [rng.randint(1, 6) for _ in range(3)]
        for name, count in zip(names, counts, strict=True):
            for _ in range(count):
                images.append(f"i{len(images)}")
                classes_of[images[-1]] = {name}
    elif kind == "multilabel":
        weights = [1 / (rank + 1) ** 1.2 for rank in range(len(names))]
        for _ in range(rng.randint(100, 600)):
            images.append(f"i{len(images)}")
            classes_of[images[-1]] = set(
                rng.choices(names, weights=weights, k=rng.choice([1, 1, 2, 2, 3, 4]))
            )
    else:
        for v in range(rng.randint(10, 60)):
            main = rng.choices(names, weights=[1 / (rank + 1) for rank in range(len(names))])[0]
            for f in range(rng.randint(1, 40)):
                images.append(f"v{v}f{f}")
                videos[images[-1]] = f"v{v}"
                classes_of[images[-1]] = {main} | ({rng.choice(names)} if rng.random() < 0.3 else set())
        singles = [f"s{k}" for k in range(rng.randint(20, 100))]
        for image_id in singles:
            images.append(image_id)
            classes_of[image_id] = {rng.choice(names)}
        for _ in range(len(singles) // 10):
            dup, kept = rng.sample(singles, 2)
            duplicate_of[dup] = kept
    return images, classes_of, videos, duplicate_of


def class_counts(groups: list[Group]) -> Counter[str]:
    """Images per class over some groups.

    Args:
        groups: the groups.

    Returns:
        Class -> images that have it.
    """
    total: Counter[str] = Counter()
    for g in groups:
        total.update(g.classes)
    return total


def kl_divergence(part: Counter[str], whole: Counter[str]) -> float:
    """KL divergence (nats) of the class distribution of a part from the global one.

    Args:
        part: class counts of the part.
        whole: class counts of every image.

    Returns:
        ``sum p log(p / q)`` over the classes of the part (0 for identical distributions).
    """
    n_part, n_whole = sum(part.values()), sum(whole.values())
    return sum((k / n_part) * math.log((k / n_part) / (whole[c] / n_whole)) for c, k in part.items() if k)


def random_assign(groups: list[Group], seed: int) -> dict[str, list[Group]]:
    """Baseline: every group to a part drawn with the requested probabilities.

    Args:
        groups: the groups.
        seed: seed of the draw.

    Returns:
        Part -> its groups.
    """
    rng = random.Random(seed)
    out: dict[str, list[Group]] = {p: [] for p in SHARES}
    for g in groups:
        out[rng.choices(list(SHARES), weights=list(SHARES.values()))[0]].append(g)
    return out


FPS = 5


HOLDOUT = ("train", "val", "test")


def timeline_videos(rng: random.Random, count: int) -> tuple[dict[str, list[str]], dict[str, str]]:
    """Videos whose classes change over time: ``a``, then ``b``, then ``rare`` at the end (some ``c``).

    Args:
        rng: random generator.
        count: number of videos.

    Returns:
        ``spec`` (image id -> classes) and ``videos`` (image id -> video id) for :func:`build`.
    """
    spec: dict[str, list[str]] = {}
    videos: dict[str, str] = {}
    for v in range(count):
        frames = rng.randint(100, 250)
        first = rng.randint(20, frames - 60)
        second = rng.randint(first + 20, frames - 20)
        for f in range(frames):
            image_id = f"v{v}f{f:03d}"
            spec[image_id] = [
                "c" if rng.random() < 0.2 else ("a" if f < first else "b" if f < second else "rare")
            ]
            videos[image_id] = f"v{v}"
    return spec, videos


def seconds_of(image_id: str) -> float:
    """Time of a frame named ``v<video>f<frame>`` (its number over ``FPS``).

    Args:
        image_id: the frame's id.

    Returns:
        The time in seconds.
    """
    return int(image_id.split("f")[1]) / FPS


def gap_violations(p, videos: dict[str, str]) -> int:
    """Pairs of frames of one cut video, in different parts, closer than that video's gap.

    Args:
        p: the plan.
        videos: image id -> video id.

    Returns:
        How many such pairs there are (0 when the safety gap holds).
    """
    where = part_of(p)
    gaps = {v["video"]: v["gap_seconds"] for v in p.videos if v["split"]}
    frames: dict[str, list[str]] = {}
    for i in where:
        if videos.get(i) in gaps:
            frames.setdefault(videos[i], []).append(i)
    return sum(
        1
        for video, ids in frames.items()
        for i in ids
        for j in ids
        if where[i] != where[j] and abs(seconds_of(i) - seconds_of(j)) <= gaps[video] + 1e-9
    )


# -- regression: stratified by bins of the values of the first target (#619) ---------------------------
def build_values(tmp_path, values, targets=("age", "height")):
    """A regression project whose images ``i000``... have ``values``: ``{image id: {target: value}}``."""
    store = ProjectStore(tmp_path / "projects")
    project = store.create("R", "", "regression", list(targets))
    pdir = store.dir(project.id)
    TaskStore(pdir).create(images=list(values))
    Manifest(pdir).add([ImageRecord(i, f"{i}.png", f"images/{i}.png", 8, 8, 1, "t") for i in values])
    images = {i: [Label(t, value=v) for t, v in found.items()] for i, found in values.items() if found}
    save_annotations(pdir, AnnotationSet(_Task.REGRESSION, list(targets), images, {}))
    return pdir, project


def save_map(pdir, groups):
    """A similarity map whose ``groups`` is ``{image id: group number}``."""
    SimilarityStore(pdir).update(
        points={"ids": list(groups), "xy": [[0, 0]] * len(groups), "group": list(groups.values())}
    )


def tasks_of(n_tasks, n=100):
    ids = list(balanced(n))
    return [ids[k::n_tasks] for k in range(n_tasks)]


def assert_whole(groups, where):
    for members in groups:
        assert len({where[i] for i in members}) == 1, members
