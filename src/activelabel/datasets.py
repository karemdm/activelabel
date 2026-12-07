"""Dataset versions: a frozen split of images and labels (see docs/DATASETS.md).

A version lives in ``<project>/datasets/v<N>.json`` and never changes once written. The split keeps
groups of related images (frames of one video, near duplicates) in one part and balances the classes
across parts with a seeded, deterministic iterative stratification. A regression project (#619) is balanced
by bins of the values of its first target instead (:func:`regression_strata`). On request, the images of one
task or of one group of the similarity map stay in one part too, or the groups of the map are balanced
across the parts like the classes; every split reports the near-identical images left in different parts
(:mod:`activelabel.curation.leaks`, #609).
"""

from __future__ import annotations

import hashlib
import json
import math
import random
import threading
from bisect import bisect_left, bisect_right
from collections import Counter
from collections.abc import Iterable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from activelabel.core.errors import CodedError
from activelabel.curation.issues import curation_path, load_duplicate_of
from activelabel.curation.leaks import find_leaks
from activelabel.curation.similarity import SimilarityStore
from activelabel.images.manifest import ACTIVE, Manifest
from activelabel.images.video import VideoStore
from activelabel.labels import (
    BOX_INVALID,
    KEYPOINTS_COUNT_MISMATCH,
    MULTIPLE_CLASSES,
    NO_GEOMETRY,
    POLYGON_TOO_FEW_POINTS,
    Label,
    annotations_path,
    geometry_problem,
    is_preannotation,
    load_annotations,
    validate_labels,
)
from activelabel.projects import Project
from activelabel.storage import now, read_json, write_json
from activelabel.tasks import Task
from activelabel.tasks_store import TaskStore

PARTS = ("train", "val", "test")
DEFAULT_SPLIT = {"train": 70, "val": 20, "test": 10}
MIN_IMAGES = 5  # a part with fewer images gets a warning
DRIFT = 5.0  # percentage points between requested and real share that trigger a warning
MAX_NOTE = 1000
VIDEO_MODES = ("auto", "whole")
#: What else keeps images together (#609): nothing more than videos and near duplicates, the images of one
#: task, or the images of one group of the similarity map.
GROUP_MODES = ("none", "task", "cluster")
MAX_GAP = 3600.0  # seconds
MAX_SEED = 2**32 - 1  # what numpy's generators accept
SEGMENTS_PER_VIDEO = 10  # a split video gives at least about this many segments...
MAX_SEGMENTS_PER_VIDEO = 20  # ...more when its classes need them (see _pieces), up to this...
SEGMENT_MIN_FRAMES = 2  # ...of at least this many frames...
SEGMENT_MAX_FRAMES = 30  # ...and at most this many (long videos give more segments)
MIN_SPLIT_FRAMES = 4  # a video with fewer frames always stays whole
MAX_KFOLD_TEST = 90  # with K-fold, at least 10 % of the images stay for the folds
VALUE_BINS = 5  # regression: the values of the first target are split into this many quantile bins...
VALUES_PER_BIN = 10  # ...at most: a bin has at least this many values (a few images make fewer bins)

_STALE_CACHE: dict[tuple[Path, int], tuple[tuple[int, ...], dict[str, int]]] = {}
FRESH = {"changed_images": 0, "added": 0, "removed": 0, "excluded": 0, "restored": 0}
_LOCKS: dict[Path, threading.RLock] = {}
_LOCKS_GUARD = threading.Lock()


def _lock_for(path: Path) -> threading.RLock:
    """One lock per folder, shared by every store object of the same project.

    Args:
        path: the folder to lock (resolved, so every spelling of it shares one lock).

    Returns:
        The re-entrant lock of that folder.
    """
    with _LOCKS_GUARD:
        return _LOCKS.setdefault(path.resolve(), threading.RLock())


class DatasetNotFound(KeyError):
    """No dataset version with this number."""


@dataclass
class DatasetOptions:
    """What the person chose for a version.

    Attributes:
        tasks: ids of the tasks that go in (empty = every task).
        split: percentages ``{"train", "val", "test"}`` (whole numbers, sum 100).
        kfold: None, or K (2..10): K folds of the non-test part (``val`` is then ignored).
        background: include active images without annotations (never for classification).
        seed: seed of the random generator.
        videos: "auto" (a video that is too big to reach the requested proportions is cut into
            segments spread over the parts) or "whole" (a video always stays in one part).
        gap_seconds: least safety gap of a cut video: frames of a train part closer than this to a
            val/test segment of the same video (and val frames that close to a test segment) are left
            out of the version; the gap grows to one frame interval and to the time span of the video's
            near duplicates, up to a tenth of the video (0 = keep every frame).
        group_by: "none", "task" (the images of one task stay in one part) or "cluster" (the images of one
            group of the similarity map stay in one part; a video goes with the group of most of its
            frames). With a group mode videos are never cut.
        balance_map: balance the groups of the similarity map across the parts, as the classes are.
    """

    tasks: list[int] = field(default_factory=list)
    split: dict[str, int] = field(default_factory=lambda: dict(DEFAULT_SPLIT))
    kfold: int | None = None
    background: bool = False
    seed: int = 42
    videos: str = "auto"
    gap_seconds: float = 0.5
    group_by: str = "none"
    balance_map: bool = False

    def as_dict(self) -> dict[str, Any]:
        """JSON-ready form.

        Returns:
            The options as a plain dict (the list and the dict are copies).
        """
        return {
            "tasks": list(self.tasks),
            "split": dict(self.split),
            "kfold": self.kfold,
            "background": self.background,
            "seed": self.seed,
            "videos": self.videos,
            "gap_seconds": self.gap_seconds,
            "group_by": self.group_by,
            "balance_map": self.balance_map,
        }


def _whole(value: Any, what: str) -> int:
    """Check that a value is a whole number (a ``bool`` is not one).

    Args:
        value: the value to check.
        what: how to call the value in the error message.

    Returns:
        ``value`` itself, as an ``int``.

    Raises:
        CodedError: ``value`` is not an ``int``.
    """
    if isinstance(value, bool) or not isinstance(value, int):
        raise CodedError("not_whole_number", f"{what} must be a whole number.", what=what)
    return value


def _parse_split(data: dict[str, Any], kfold: int | None) -> dict[str, int]:
    """Validate the percentages of the parts.

    Args:
        data: The options given by the person.
        kfold: The number of folds (or ``None``); with folds the percentages need not add up to 100.

    Returns:
        The percentage of each part (a part left out takes its default).

    Raises:
        CodedError: unknown part, not a whole number, outside 0..100, parts left out so that the total is
            not 100, or (without folds) a total that is not 100 or an empty train part.
    """
    given = data.get("split") or {}
    unknown = sorted(set(given) - set(PARTS))
    if unknown:
        raise CodedError("split_unknown_part", f"Unknown part in the split: {unknown[0]}.", part=unknown[0])
    merged = {**DEFAULT_SPLIT, **given}
    split = {k: _whole(merged[k], f"The {k} percentage") for k in PARTS}
    if any(v < 0 or v > 100 for v in split.values()):
        raise CodedError("split_percentage_range", "Percentages must be between 0 and 100.")
    if kfold is not None:
        if split["test"] > MAX_KFOLD_TEST:  # the same limit as the interface (#636)
            raise CodedError(
                "kfold_test_too_big",
                f"With K-fold the test part can take at most {MAX_KFOLD_TEST} %.",
                max=MAX_KFOLD_TEST,
            )
        return split
    if sum(split.values()) != 100:
        left_out = [k for k in PARTS if k not in given]
        if given and left_out:
            raise CodedError(
                "split_incomplete",
                f"Give the percentage of every part (missing: {', '.join(left_out)}).",
                parts=left_out,
            )
        raise CodedError("split_sum", "The percentages must add up to 100.")
    if split["train"] <= 0:
        raise CodedError("split_train_empty", "The training part needs more than 0%.")
    return split


def _parse_kfold(data: dict[str, Any]) -> int | None:
    """Validate the number of folds.

    Args:
        data: The options given by the person.

    Returns:
        The number of folds, or ``None`` for a plain split.

    Raises:
        CodedError: not a whole number or outside 2..10.
    """
    kfold = data.get("kfold")
    if kfold is None:
        return None
    kfold = _whole(kfold, "K")
    if not 2 <= kfold <= 10:
        raise CodedError("kfold_range", "K-fold needs between 2 and 10 folds.")
    return kfold


def _parse_seed(data: dict[str, Any]) -> int:
    """Validate the seed of the random generator.

    Args:
        data: The options given by the person.

    Returns:
        The seed.

    Raises:
        CodedError: not a whole number or outside ``0..MAX_SEED``.
    """
    seed = _whole(data.get("seed", 42), "The seed")
    if not 0 <= seed <= MAX_SEED:
        raise CodedError("seed_range", f"The seed must be between 0 and {MAX_SEED}.", max=MAX_SEED)
    return seed


def _parse_gap(data: dict[str, Any]) -> float:
    """Validate the safety gap around the val/test segments of a video.

    Args:
        data: The options given by the person.

    Returns:
        The gap in seconds.

    Raises:
        CodedError: not a finite number or outside ``0..MAX_GAP``.
    """
    gap = data.get("gap_seconds", 0.5)
    if isinstance(gap, bool) or not isinstance(gap, (int, float)) or not math.isfinite(gap):
        raise CodedError("gap_not_number", "The safety gap must be a number of seconds.")
    if not 0 <= gap <= MAX_GAP:
        raise CodedError(
            "gap_range", f"The safety gap must be between 0 and {MAX_GAP:g} seconds.", max=MAX_GAP
        )
    return float(gap)


def _parse_tasks(data: dict[str, Any], existing_tasks: list[int]) -> list[int]:
    """Validate the chosen tasks.

    Args:
        data: The options given by the person.
        existing_tasks: Ids of the tasks the project has.

    Returns:
        The task ids without repeats, in the order given.

    Raises:
        CodedError: not a list, an id that is not a whole number, or a task that does not exist.
    """
    tasks = data.get("tasks") or []
    if not isinstance(tasks, list):
        raise CodedError("tasks_not_list", "Tasks must be a list of task ids.")
    tasks = [_whole(t, "A task id") for t in tasks]
    missing = [t for t in tasks if t not in existing_tasks]
    if missing:
        raise CodedError("task_not_found", f"Task {missing[0]} does not exist.", task=missing[0])
    return list(dict.fromkeys(tasks))


def _parse_grouping(data: dict[str, Any]) -> tuple[str, bool]:
    """Validate what keeps images together and whether the groups of the map are balanced.

    Args:
        data: The options given by the person.

    Returns:
        ``(group_by, balance_map)``.

    Raises:
        CodedError: an unknown group mode, ``balance_map`` not a boolean, or both the map groups kept
            together and balanced across the parts (they contradict each other).
    """
    group_by = data.get("group_by", "none")
    if group_by not in GROUP_MODES:
        raise CodedError("group_by_mode", 'Group by must be "none", "task" or "cluster".')
    balance_map = data.get("balance_map", False)
    if not isinstance(balance_map, bool):
        raise CodedError("balance_map_not_bool", "Balance the map groups must be true or false.")
    if balance_map and group_by == "cluster":
        raise CodedError(
            "balance_map_with_cluster",
            "The groups of the map cannot stay in one part and be spread over the parts at once.",
        )
    return group_by, balance_map


def parse_options(data: dict[str, Any] | None, existing_tasks: list[int]) -> DatasetOptions:
    """Validate the options given by a person (missing ones take the defaults).

    Args:
        data: The options as sent (``split``, ``kfold``, ``seed``, ``background``, ``videos``,
            ``gap_seconds``, ``tasks``, ``group_by``, ``balance_map``), or ``None``.
        existing_tasks: Ids of the tasks the project has.

    Returns:
        The validated options.

    Raises:
        CodedError: any option invalid (see the ``_parse_*`` helpers), ``background`` not a boolean or
            an unknown ``videos`` mode.
    """
    data = data or {}
    kfold = _parse_kfold(data)
    split = _parse_split(data, kfold)
    seed = _parse_seed(data)
    background = data.get("background", False)
    if not isinstance(background, bool):
        raise CodedError("background_not_bool", "Background must be true or false.")
    videos = data.get("videos", "auto")
    if videos not in VIDEO_MODES:
        raise CodedError("videos_mode", 'Videos must be "auto" or "whole".')
    gap = _parse_gap(data)
    tasks = _parse_tasks(data, existing_tasks)
    group_by, balance_map = _parse_grouping(data)
    return DatasetOptions(tasks, split, kfold, background, seed, videos, gap, group_by, balance_map)


@dataclass
class Group:
    """Images that must stay together, with the classes they hold.

    A group with ``video`` set is one *segment* (contiguous frames, number ``index``) of a split video.
    """

    images: list[str]
    classes: Counter[str] = field(default_factory=Counter)  # class -> images of the group that have it
    video: str = ""
    index: int = -1


class _DisjointSets:
    """Union-find over strings: items join the structure when first seen."""

    def __init__(self) -> None:
        """Start with no items."""
        self._parent: dict[str, str] = {}

    def find(self, item: str) -> str:
        """The representative of the set that holds ``item`` (a new item is a set of its own).

        Args:
            item: the item to look up.

        Returns:
            The item that stands for its set (the path walked is compressed).
        """
        parent = self._parent
        parent.setdefault(item, item)
        while parent[item] != item:
            parent[item] = parent[parent[item]]
            item = parent[item]
        return item

    def union(self, a: str, b: str) -> None:
        """Merge the sets of ``a`` and ``b``.

        Args:
            a: an item of the first set.
            b: an item of the second set.
        """
        ra, rb = self.find(a), self.find(b)
        if ra != rb:
            self._parent[rb] = ra


def build_groups(
    candidates: list[str],
    videos: dict[str, str],
    duplicate_of: dict[str, str],
    classes_of: dict[str, set[str]],
    segment_of: dict[str, tuple[str, int]] | None = None,
    bonds: Iterable[tuple[str, str]] = (),
) -> list[Group]:
    """Groups of candidate images: same video, same bond, or linked (transitively) as near duplicates.

    ``videos`` maps image ids (candidates or not) to their video. ``segment_of`` maps the images of
    videos being split to ``(video, segment number)``: those join their segment instead of the whole
    video, and near-duplicate links between two frames of the same split video are ignored.

    Args:
        candidates: ids of the images to split, in order (the groups keep this order).
        videos: image id -> video id (images that come from no video are absent or empty).
        duplicate_of: duplicate image id -> id of the image it repeats.
        classes_of: image id -> classes of its labels.
        segment_of: image id -> ``(video, segment number)`` for the videos being split.
        bonds: ``(image id, key)`` pairs: images with the same key stay together (one task, one group of the
            similarity map; #609).

    Returns:
        The groups, each with its images (in candidate order) and the count of images per class.
        A group that is exactly one segment of a split video has ``video`` and ``index`` set.
    """
    segment_of = segment_of or {}
    split_videos = {v for v, _ in segment_of.values()}
    sets = _DisjointSets()
    for image_id in candidates:
        sets.find(image_id)
        if image_id in segment_of:
            video, number = segment_of[image_id]
            sets.union(image_id, f"segment:{video}#{number}")
        elif videos.get(image_id):
            sets.union(image_id, "video:" + videos[image_id])
    for image_id, key in bonds:
        sets.union(image_id, "bond:" + key)
    for dup, kept in duplicate_of.items():
        if videos.get(dup) in split_videos and videos.get(dup) == videos.get(kept):
            continue  # neighbouring frames are similar by nature: the safety gap handles the borders
        sets.union(dup, kept)  # through images that are not candidates too: they still link the others
    roots: dict[str, Group] = {}
    for image_id in candidates:  # keeps candidate order
        group = roots.setdefault(sets.find(image_id), Group([]))
        group.images.append(image_id)
        group.classes.update(classes_of.get(image_id, ()))
    for group in roots.values():
        keys = {segment_of.get(i) for i in group.images}
        only = next(iter(keys))
        if len(keys) == 1 and only is not None:  # a pure segment (not glued to other images)
            group.video, group.index = only
    return list(roots.values())


class _Placement:
    """The state of one ``assign`` call: what every part has got so far, and how to choose the next part."""

    def __init__(
        self, groups: list[Group], fractions: dict[str, float], rng: random.Random, rest: str | None
    ) -> None:
        """Compute the class totals and the image targets of every part.

        Args:
            groups: every group that will be placed.
            fractions: part name -> share of the images it should get (0..1).
            rng: random generator that breaks ties.
            rest: the part that keeps the segments of a video not given to the others (None = none).
        """
        self.parts = list(fractions)
        self.fractions = fractions
        self.rng = rng
        self.rest = rest
        self.out: dict[str, list[Group]] = {p: [] for p in self.parts}
        total_images = sum(len(g.images) for g in groups)
        self.totals: Counter[str] = Counter()
        for g in groups:
            self.totals.update(g.classes)
        self.want_images = {p: total_images * fractions[p] for p in self.parts}
        self.got_images = dict.fromkeys(self.parts, 0)
        self.got: dict[str, Counter[str]] = {p: Counter() for p in self.parts}

    def score(self, p: str, names: list[str]) -> tuple[int, float, float, float]:
        """How much part ``p`` needs a group: presence of its rarest class, then the deficits.

        A part that has none of the group's rarest class comes first, so a rare class reaches every part
        when it has as many groups as there are parts (its share may then differ from the requested one).

        Args:
            p: the part to score.
            names: the classes of the group, rarest first.

        Returns:
            1 when the part lacks the rarest class (else 0), then three deficits (rounded, higher = further
            below target): the rarest class, the sum of the other classes, and the images.
        """
        deficits = [self.totals[c] * self.fractions[p] - self.got[p][c] for c in names]
        return (
            int(bool(names) and self.got[p][names[0]] == 0),
            round(deficits[0], 6) if deficits else 0.0,
            round(sum(deficits[1:]), 6),
            round(self.want_images[p] - self.got_images[p], 6),
        )

    def pick(self, g: Group, candidates: list[str]) -> str:
        """The candidate part furthest below its targets for ``g`` (ties broken with the random generator).

        Args:
            g: the group to place.
            candidates: the parts it may go to.

        Returns:
            The chosen part.
        """
        names = sorted(g.classes, key=lambda c: (self.totals[c], c))
        best = max(self.score(p, names) for p in candidates)
        return self.rng.choice([p for p in candidates if self.score(p, names) == best])

    def put(self, g: Group, p: str) -> None:
        """Give group ``g`` to part ``p``.

        Args:
            g: the group to place.
            p: the part that gets it.
        """
        self.out[p].append(g)
        self.got_images[p] += len(g.images)
        self.got[p].update(g.classes)

    def place_video(self, segs: list[Group]) -> None:
        """Share the segments of one video (in time order) among the parts.

        With a ``rest`` part, every other part gets its share of the segments (at most what it still
        needs, at least one when it has nothing yet), placed by :meth:`place_spread`; without one
        (K-fold), every segment goes to a part in time order, neighbours to different parts.

        Args:
            segs: the segments of the video, sorted by ``index``.
        """
        rest, parts, want_images, got_images = self.rest, self.parts, self.want_images, self.got_images
        m = len(segs)
        movable = [p for p in parts if p != rest]
        if not movable:
            for g in segs:
                self.put(g, parts[0])
            return
        need = {p: max(0.0, want_images[p] - got_images[p]) for p in movable}
        if rest is None:  # every segment goes to some part
            weights = need if sum(need.values()) > 0 else dict.fromkeys(movable, 1.0)
            raw = {p: m * weights[p] / sum(weights.values()) for p in movable}
            quota = {p: int(raw[p]) for p in movable}
            by_remainder = sorted(movable, key=lambda p: (quota[p] - raw[p], movable.index(p)))
            for p in by_remainder[: m - sum(quota.values())]:
                quota[p] += 1
            chosen = list(range(m))
        else:
            length = sum(len(g.images) for g in segs) / m
            # what the part still needs, but no more than its share of this video: every cut video
            # gives train its share too (a class living in one video reaches every part)
            quota = {
                p: min(int(need[p] / length + 0.5), max(1, round(self.fractions[p] * m))) for p in movable
            }
            for p in movable:  # a requested part is never left empty when it can have a segment
                if quota[p] == 0 and need[p] > 0 and got_images[p] == 0:
                    quota[p] = 1
            while sum(quota.values()) > m - 1:  # the rest keeps at least one segment
                quota[max(movable, key=lambda p: (quota[p], movable.index(p)))] -= 1
            self.place_spread(segs, quota, rest)
            return
        remaining = dict(quota)
        last: tuple[int, str] | None = None
        taken: set[int] = set()
        for pos in chosen:
            candidates = [p for p in movable if remaining[p] > 0]
            if not candidates:
                break
            if last and segs[pos].index - last[0] == 1 and len(candidates) > 1:
                candidates = [p for p in candidates if p != last[1]] or candidates
            p = self.pick(segs[pos], candidates)
            remaining[p] -= 1
            self.put(segs[pos], p)
            taken.add(pos)
            last = (segs[pos].index, p)
        for pos, g in enumerate(segs):
            if pos not in taken:
                self.put(g, movable[0])

    def lacking(self, g: Group, candidates: list[str]) -> int:
        """How many classes of ``g`` some candidate part does not have yet.

        Args:
            g: a segment.
            candidates: the parts that still take segments of the video.

        Returns:
            The number of the group's classes missing from at least one candidate part.
        """
        return sum(1 for c in g.classes if any(self.got[p][c] == 0 for p in candidates))

    def last_for(self, segs: list[Group], pos: int, taken: dict[int, str], rest: str) -> int:
        """How many classes ``rest`` would never get from this video if segment ``pos`` were taken.

        Args:
            segs: the segments of the video.
            pos: the segment considered.
            taken: positions already given to other parts.
            rest: the part that keeps the segments not taken (train).

        Returns:
            The classes of the segment that ``rest`` lacks and no other free segment of the video holds.
        """
        others = [g for q, g in enumerate(segs) if q != pos and q not in taken]
        return sum(
            1 for c in segs[pos].classes if self.got[rest][c] == 0 and not any(c in g.classes for g in others)
        )

    def place_spread(self, segs: list[Group], quota: dict[str, int], rest: str) -> None:
        """Give ``quota[p]`` segments of a cut video to each part ``p``, spread in time; the rest to ``rest``.

        Slot ``k`` of the ``n`` wanted aims at position ``(k + 0.5) * m / n`` (beginning, middle and end,
        never one contiguous end). A segment that holds the last frames of a class ``rest`` lacks is
        avoided (training keeps every class); then a segment holding a class that a part still lacks is
        preferred over the aimed position (classes that live only in one stretch of the video still
        reach every part); then a segment not next to one already taken; then the closest to the aim.
        The part of each chosen segment follows the class stratification (:meth:`pick`), avoiding the
        parts of its neighbours.

        Args:
            segs: the segments of the video, sorted by ``index``.
            quota: part -> number of segments it gets (parts other than ``rest``).
            rest: the part that takes the segments nobody else needs.
        """
        m, total = len(segs), sum(quota.values())
        remaining = dict(quota)
        taken: dict[int, str] = {}
        for k in range(total):
            candidates = [p for p in quota if remaining[p] > 0]
            aim = (k + 0.5) * m / total
            free = [pos for pos in range(m) if pos not in taken]
            pos = max(
                free,
                key=lambda q: (
                    -self.last_for(segs, q, taken, rest),
                    self.lacking(segs[q], candidates),
                    q - 1 not in taken and q + 1 not in taken,
                    -abs(q + 0.5 - aim),
                    -q,
                ),
            )
            near = {taken[q] for q in (pos - 1, pos + 1) if q in taken}
            p = self.pick(segs[pos], [p for p in candidates if p not in near] or candidates)
            remaining[p] -= 1
            self.put(segs[pos], p)
            taken[pos] = p
        self.top_up(segs, taken, list(quota), rest)
        for pos, g in enumerate(segs):
            if pos not in taken:
                self.put(g, rest)

    def top_up(self, segs: list[Group], taken: dict[int, str], movable: list[str], rest: str) -> None:
        """Give a part one more segment for each class of the video it still lacks (beyond its quota).

        Only classes held by at least as many segments as there are parts, and never a segment with the
        last frames of a class ``rest`` lacks; ``rest`` keeps at least one segment. The part's share
        of the video grows a little in exchange for holding every class (as for rare classes, #347).

        Args:
            segs: the segments of the video, sorted by ``index``.
            taken: position -> part of the segments given so far (updated).
            movable: the parts other than ``rest``.
            rest: the part that keeps the segments not taken.
        """
        held = Counter(c for g in segs for c in g.classes)
        for p in movable:
            for c in sorted(held, key=lambda name: (held[name], name)):
                if held[c] < len(self.parts) or self.got[p][c]:
                    continue
                free = [
                    q
                    for q in range(len(segs))
                    if q not in taken and c in segs[q].classes and not self.last_for(segs, q, taken, rest)
                ]
                if not free or len(segs) - len(taken) <= 1:
                    continue
                pos = max(free, key=lambda q: (q - 1 not in taken and q + 1 not in taken, -q))
                self.put(segs[pos], p)
                taken[pos] = p


def assign(
    groups: list[Group], fractions: dict[str, float], rng: random.Random, rest: str | None = None
) -> dict[str, list[Group]]:
    """Give each group to a part: iterative stratification, rarest classes first.

    A group goes to the part furthest below its target for the group's rarest class, then below its
    targets for the group's other classes, then below its image target; remaining ties are broken
    with ``rng``. Groups without classes (background) come last and are spread by image count.

    Segments of split videos (groups with ``video``) are placed first, video by video: each part
    other than ``rest`` gets its share of the video's segments (no more than it still needs, plus one
    per class it would otherwise lack), spread over the video's timeline and never adjacent when
    avoidable, never taking the last frames of a class ``rest`` lacks (see ``_Placement.place_spread``);
    the other segments go to ``rest``. With ``rest=None`` (K-fold) every segment is shared among the parts the
    same way, neighbours going to different parts. Which part gets which chosen segment follows the
    class stratification.

    Args:
        groups: the groups to place.
        fractions: part name -> share of the images it should get (0..1).
        rng: random generator for shuffling and for breaking ties.
        rest: the part that takes the segments of a split video that the others do not need (None, as
            in K-fold, shares every segment among the parts).

    Returns:
        Part name -> the groups it got (every part of ``fractions`` is a key).
    """
    parts = list(fractions)
    by_video: dict[str, list[Group]] = {}
    regular: list[Group] = []
    for g in groups:
        if g.video:
            by_video.setdefault(g.video, []).append(g)
        else:
            regular.append(g)
    for video in [v for v, segs in by_video.items() if len(segs) < 2]:
        regular += by_video.pop(video)
    placement = _Placement(groups, fractions, rng, rest)
    for segs in sorted(by_video.values(), key=lambda s: (-sum(len(g.images) for g in s), s[0].video)):
        placement.place_video(sorted(segs, key=lambda g: g.index))

    order = list(regular)
    rng.shuffle(order)
    inf = float("inf")
    totals = placement.totals
    order.sort(key=lambda g: (min((totals[c] for c in g.classes), default=inf), -len(g.images)))
    for g in order:
        placement.put(g, placement.pick(g, parts))
    return placement.out


def fingerprint(
    parts: dict[str, list[str]], folds: list[list[str]] | None, labels: dict[str, list[dict[str, Any]]]
) -> str:
    """SHA-256 of a canonical JSON of the parts, folds and labels.

    Args:
        parts: part name -> image ids.
        folds: image ids of each fold, or None without K-fold.
        labels: image id -> its labels as dicts.

    Returns:
        The hash as 64 hex digits.
    """
    canonical = json.dumps(
        {"parts": parts, "folds": folds, "labels": labels}, sort_keys=True, separators=(",", ":")
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


@dataclass
class Plan:
    """The outcome of a split, before it is saved."""

    options: DatasetOptions
    type: str
    classes: list[str]
    parts: dict[str, list[str]]
    folds: list[list[str]] | None
    labels: dict[str, list[dict[str, Any]]]
    stats: dict[str, Any]
    warnings: list[dict[str, Any]]
    duplicates_analysed: bool
    videos: list[dict[str, Any]] = field(default_factory=list)
    groups: int = 0
    foldable: int = 0
    leaks: dict[str, Any] = field(default_factory=dict)
    map_groups: int = 0
    keypoints: dict[str, Any] | None = None
    attributes: list[dict[str, Any]] = field(default_factory=list)

    def empty_parts(self) -> list[str]:
        """Parts that were asked to have images (a share above 0) and have none (``fold`` for a fold).

        Returns:
            The names of those parts.
        """
        if self.folds is not None:
            empty = ["fold"] * any(not f for f in self.folds)
            return (["test"] if self.options.split["test"] > 0 and not self.parts["test"] else []) + empty
        return [p for p in PARTS if self.options.split[p] > 0 and not self.parts[p]]

    def max_kfold(self) -> int:
        """Largest K the images allow (at most 10): the groups left for the folds once the test part is taken.

        Below 2 K-fold is not possible.

        Returns:
            The number of folds the groups allow, at most 10.
        """
        return min(10, self.foldable)

    def sizes(self) -> dict[str, Any]:
        """Images per part (``{test, folds: [...]}`` with K-fold).

        Returns:
            The number of images of each part (or of the test part and of every fold).
        """
        if self.folds is not None:
            return {"test": len(self.parts["test"]), "folds": [len(f) for f in self.folds]}
        return {p: len(self.parts[p]) for p in PARTS}

    def fingerprint(self) -> str:
        """SHA-256 of the parts (or folds) and the labels.

        Returns:
            The hash as 64 hex digits.
        """
        return fingerprint(self.parts, self.folds, self.labels)

    def preview(self) -> dict[str, Any]:
        """What the interface shows before saving.

        Returns:
            A JSON-ready dict with the type, options, sizes, stats, warnings, videos, empty parts,
            number of groups, the largest K-fold, the leak report (#609) and the number of groups of the
            similarity map (0 without a map).
        """
        return {
            "type": self.type,
            "options": self.options.as_dict(),
            "sizes": self.sizes(),
            "stats": self.stats,
            "warnings": self.warnings,
            "duplicates_analysed": self.duplicates_analysed,
            "videos": self.videos,
            "empty_parts": self.empty_parts(),
            "groups": self.groups,
            "max_kfold": self.max_kfold(),
            "leaks": self.leaks,
            "map_groups": self.map_groups,
        }


def _part_stats(ids: list[str], labels: dict[str, list[Label]]) -> dict[str, Any]:
    """Counts of one part: images, images without labels and objects per class.

    Args:
        ids: image ids of the part.
        labels: image id -> its usable labels.

    Returns:
        ``{"images": n, "background": n, "objects": {class: n}}`` with the classes sorted.
    """
    objects: Counter[str] = Counter()
    background = 0
    for image_id in ids:
        found = labels.get(image_id) or []
        background += not found
        objects.update(lb.label for lb in found)
    return {"images": len(ids), "background": background, "objects": dict(sorted(objects.items()))}


def _slot_warnings(
    key: dict[str, Any],
    ids: list[str],
    fraction: float,
    total: int,
    biggest: tuple[int, str],
    classes: list[str],
    labels: dict[str, list[Label]],
    available: Counter[str],
    wanted: int,
) -> list[dict[str, Any]]:
    """Warnings of one part: a part with a share above 0 is expected to have images and every class.

    A ``class_missing`` warning says how many images of the whole split have the class (``available``)
    and whether it could have been in every part (``avoidable``: at least one image per wanted part).

    Args:
        key: Where the part is (``{part}`` or ``{part: "fold", fold}``), copied into each warning.
        ids: The image ids of the part.
        fraction: The share asked for this part (0 to 1).
        total: Images in the whole split.
        biggest: Size and cause of the largest group of images that must stay together.
        classes: The classes found in the split.
        labels: The usable labels per image id.
        available: Images of the whole split that have each class.
        wanted: Number of parts asked to have images.

    Returns:
        The warnings of the part.
    """
    if fraction <= 0 or not total:
        return []
    out: list[dict[str, Any]] = []
    present = {lb.label for i in ids for lb in labels.get(i) or []}
    out += [
        {
            "code": "class_missing",
            **key,
            "class": c,
            "available": available[c],
            "avoidable": available[c] >= wanted,
        }
        for c in classes
        if c not in present
    ]
    if len(ids) < MIN_IMAGES:
        out.append({"code": "few_images", **key, "images": len(ids)})
    target = total * fraction
    real = 100.0 * len(ids) / total
    drifted = abs(real - 100.0 * fraction) > DRIFT
    size, cause = biggest
    if size > max(1, target) and drifted:  # a big group only matters when it moved the proportions
        out.append(
            {"code": "group_too_big", **key, "images": size, "target": round(target, 1), "cause": cause}
        )
    if drifted:
        out.append(
            {"code": "ratio_drift", **key, "expected": round(100.0 * fraction, 1), "actual": round(real, 1)}
        )
    return out


def _flatten(groups: list[Group], position: dict[str, int]) -> list[str]:
    """Image ids of some groups, in candidate order.

    Args:
        groups: the groups to flatten.
        position: image id -> its place in the candidate order.

    Returns:
        The ids of all the groups, sorted by ``position``.
    """
    return sorted((i for g in groups for i in g.images), key=position.__getitem__)


def _pieces(classes: int, smallest: float) -> int:
    """How many segments a cut video aims at: enough for the smallest part to get one per class.

    A part with share ``s`` gets about ``s`` of the segments; to hold ``classes`` classes that live in
    different stretches of the video it needs ``classes`` segments, so ``classes / s`` in all (at least
    ``SEGMENTS_PER_VIDEO``, at most ``MAX_SEGMENTS_PER_VIDEO``).

    Args:
        classes: number of classes in the frames of the video.
        smallest: the smallest requested share of a part (0..1).

    Returns:
        The number of segments to aim at.
    """
    wanted = math.ceil(classes / smallest) if smallest > 0 else SEGMENTS_PER_VIDEO
    return min(MAX_SEGMENTS_PER_VIDEO, max(SEGMENTS_PER_VIDEO, wanted))


def _chunks(frames: int, pieces: int = SEGMENTS_PER_VIDEO) -> list[tuple[int, int]]:
    """Bounds ``(start, stop)`` of the contiguous segments of a video with ``frames`` frames.

    Length = ``frames / pieces`` rounded up, at least 2 and at most 30 frames (so a video gives about
    ``pieces`` segments, more when it is long); a last piece of 1 frame joins the previous segment.

    Args:
        frames: number of frames of the video.
        pieces: how many segments to aim at (see :func:`_pieces`).

    Returns:
        The ``(start, stop)`` frame positions of each segment (``stop`` excluded), in order.
    """
    length = min(SEGMENT_MAX_FRAMES, max(SEGMENT_MIN_FRAMES, -(-frames // pieces)))
    out = [(a, min(frames, a + length)) for a in range(0, frames, length)]
    if len(out) > 1 and out[-1][1] - out[-1][0] < SEGMENT_MIN_FRAMES:
        out[-2:] = [(out[-2][0], frames)]
    return out


def _video_meta(project_dir: Path, tasks: list[Any]) -> tuple[dict[str, str], dict[str, float]]:
    """Names and frame rates of the project's videos (``{id: name}``, ``{id: fps}``).

    Args:
        project_dir: folder of the project.
        tasks: its tasks; a video missing from the store takes its frame rate from the task that
            has it as ``source``.

    Returns:
        The names and the frame rates, by video id.
    """
    names: dict[str, str] = {}
    fps: dict[str, float] = {}
    try:
        for info in VideoStore(project_dir).list():
            names[info.id] = info.name
            fps[info.id] = info.fps
    except Exception:  # noqa: BLE001 - no video store: names stay empty, fps comes from the tasks
        pass
    for task in tasks:
        source = task.source or {}
        video = str(source.get("video", ""))
        if video and source.get("fps") and video not in fps:
            fps[video] = float(source["fps"])
    return names, fps


def _gap_ids(
    frames_of: dict[str, list[str]],
    times: dict[str, float | None],
    protected: set[str],
    droppable: set[str],
    seconds: dict[str, float],
) -> dict[str, set[str]]:
    """Per video, the droppable frames within its gap of a protected frame (needs every frame's time).

    Args:
        frames_of: video id -> its candidate frames.
        times: image id -> time in its video in seconds (None = unknown).
        protected: frames that keep their neighbourhood (val/test).
        droppable: frames that may be left out (train or the folds).
        seconds: video id -> its safety gap in seconds (absent, 0 or less = no frame is dropped).

    Returns:
        Video id -> the frames to leave out; videos with none, or with a frame of unknown time, are absent.
    """
    out: dict[str, set[str]] = {}
    for video, ids in frames_of.items():
        if seconds.get(video, 0.0) <= 0:
            continue
        at: dict[str, float] = {}
        for i in ids:
            t = times.get(i)
            if t is None:
                break
            at[i] = t
        if len(at) < len(ids):
            continue  # no time for some frame: nothing to measure the gap with
        near = sorted(at[i] for i in ids if i in protected)
        drop: set[str] = set()
        for i in ids if near else ():
            if i not in droppable:
                continue
            k = bisect_left(near, at[i])
            closest = min(abs(at[i] - near[j]) for j in (k - 1, k) if 0 <= j < len(near))
            if closest <= seconds[video] + 1e-9:
                drop.add(i)
        if drop:
            out[video] = drop
    return out


def _video_gaps(
    frames_of: dict[str, list[str]],
    times: dict[str, float | None],
    duplicate_of: dict[str, str],
    seconds: float,
) -> dict[str, float]:
    """The safety gap of each cut video, in seconds: never less than the requested one.

    The gap grows to one frame interval (the median time between consecutive frames: a sparse video
    still loses its direct neighbours) and to the longest time between two frames of the video that the
    curation found to be near duplicates (scenes that barely change are guarded as far as they look the
    same), but no more than a tenth of the video's duration, so every part keeps most of its frames.
    ``seconds`` of 0 turns the gap off.

    Args:
        frames_of: video id -> its candidate frames, in time order.
        times: image id -> time in its video in seconds (None = unknown).
        duplicate_of: near-duplicate links (``duplicate -> kept``) of the curation.
        seconds: the requested gap.

    Returns:
        Video id -> its gap (0 for a video with a frame of unknown time: no frame is dropped there).
    """
    out: dict[str, float] = {}
    for video, ids in frames_of.items():
        at = [times.get(i) for i in ids]
        if seconds <= 0 or any(t is None for t in at):
            out[video] = 0.0 if seconds > 0 else seconds  # no time for a frame: no gap is applied
            continue
        known = [float(t) for t in at if t is not None]
        steps = sorted(b - a for a, b in zip(known, known[1:], strict=False) if b > a)
        step = steps[len(steps) // 2] if steps else 0.0
        members = set(ids)
        spans = [
            abs(float(times[a] or 0.0) - float(times[b] or 0.0))
            for a, b in duplicate_of.items()
            if a in members and b in members
        ]
        cap = (known[-1] - known[0]) / SEGMENTS_PER_VIDEO if len(known) > 1 else 0.0
        out[video] = max(seconds, min(max([step, *spans]), max(cap, seconds)))
    return out


def _missing_pairs(
    slots: list[tuple[dict[str, Any], list[str], float]], classes_of: dict[str, set[str]]
) -> int:
    """How many (part, class) pairs are empty: a part with a share above 0 that lacks a class of the split.

    Args:
        slots: ``(part key, image ids, requested share)`` of every part.
        classes_of: image id -> its classes.

    Returns:
        The number of classes missing, summed over the parts.
    """
    every = {c for found in classes_of.values() for c in found}
    return sum(
        len(every - {c for i in ids for c in classes_of.get(i, ())}) for _, ids, share in slots if share > 0
    )


def _segments(
    video: str, ids: list[str], segment_of: dict[str, tuple[str, int]], where: dict[str, dict[str, Any]]
) -> list[tuple[list[str], dict[str, Any]]]:
    """Segments of a cut video as ``(frames in time order, part key)``; every frame of one is in one part.

    Args:
        video: id of the video.
        ids: its candidate frames, in time order.
        segment_of: image id -> ``(video, segment number)``.
        where: image id -> key of the part it is in (``{"part": ...}``, plus ``fold`` for a fold).

    Returns:
        One entry per segment, in segment order, with the part of its first frame.
    """
    found: dict[int, list[str]] = {}
    for i in ids:
        if i in segment_of and segment_of[i][0] == video:
            found.setdefault(segment_of[i][1], []).append(i)
    return [(images, where[images[0]]) for _, images in sorted(found.items())]


def _too_few(slots: list[tuple[dict[str, Any], list[str], float]], total: int) -> bool:
    """True when a requested part is empty or has less than half of its share.

    Args:
        slots: ``(part key, image ids, requested share)`` of every part.
        total: number of images split.

    Returns:
        Whether some part with a share above 0 is too small.
    """
    return any(share > 0 and len(ids) / total < share / 2 for _, ids, share in slots)


def _quality(attempt: _Attempt, classes_of: dict[str, set[str]], total: int) -> tuple[bool, int]:
    """How bad a way of splitting is (lower is better): a part too small, then (part, class) pairs missing.

    Args:
        attempt: the way of splitting.
        classes_of: image id -> its classes.
        total: number of images split.

    Returns:
        ``(some requested part is too small, missing (part, class) pairs)``.
    """
    return _too_few(attempt.slots, total), _missing_pairs(attempt.slots, classes_of)


@dataclass
class _Attempt:
    """One way of splitting (videos whole, or some of them cut into segments)."""

    parts: dict[str, list[str]]
    folds: list[list[str]] | None
    slots: list[tuple[dict[str, Any], list[str], float]]
    biggest: tuple[int, str]
    groups: int
    foldable: int
    split: set[str]
    segment_of: dict[str, tuple[str, int]]


def common_count(sizes: Iterable[int]) -> int | None:
    """The most frequent of the numbers of points of pose labels (None when there are none).

    Args:
        sizes: the number of points of each pose label (0 = no points, not counted).

    Returns:
        The most frequent non-zero number, or None when there is none.
    """
    found = Counter(n for n in sizes if n)
    return found.most_common(1)[0][0] if found else None


def value_bins(values: dict[str, float], count: int = VALUE_BINS) -> dict[str, int]:
    """The quantile bin of each value: ``count`` bins with about as many values each.

    There are fewer bins when there are fewer distinct values, or fewer than :data:`VALUES_PER_BIN` values per
    bin (each bin is spread over the parts like a class, so tiny bins would pull the proportions away from the
    ones asked for); equal values always share a bin.

    Args:
        values: image id -> value.
        count: how many bins at most.

    Returns:
        image id -> bin number, from 0 (smallest values).
    """
    ordered = sorted(values.values())
    bins = min(count, len(set(ordered)), len(ordered) // VALUES_PER_BIN)
    if bins <= 1:
        return dict.fromkeys(values, 0)
    edges = [ordered[len(ordered) * k // bins] for k in range(1, bins)]
    return {image_id: bisect_right(edges, value) for image_id, value in values.items()}


def regression_strata(
    labels: dict[str, list[Label]], targets: list[str]
) -> tuple[dict[str, set[str]], list[dict[str, Any]]]:
    """What the split balances in a regression project: the bin of the value of the first target.

    The first target of the project with values is cut into up to :data:`VALUE_BINS` quantile bins
    (:func:`value_bins`); each image gets the stratum ``"<target> #<bin>"``, so every part receives low,
    middle and high values like the classes of the other types. An image without a value of that target
    has no stratum. A target whose values are all the same is reported (``target_constant``): a model
    cannot learn anything from it.

    Args:
        labels: image id -> its usable labels (one value per target).
        targets: the targets of the project, in order (values of other targets come after them).

    Returns:
        image id -> its strata, and the warnings.
    """
    per_target: dict[str, dict[str, float]] = {}
    for image_id, items in labels.items():
        for lb in items:
            if lb.value is not None:
                per_target.setdefault(lb.label, {})[image_id] = float(lb.value)
    order = [t for t in targets if t in per_target] + [t for t in per_target if t not in targets]
    warnings = [
        {"code": "target_constant", "target": t, "value": next(iter(per_target[t].values()))}
        for t in order
        if len(set(per_target[t].values())) == 1
    ]
    strata: dict[str, set[str]] = {i: set() for i in labels}
    if order:
        first = order[0]
        for image_id, number in value_bins(per_target[first]).items():
            strata[image_id] = {f"{first} #{number}"}
    return strata, warnings


def usable_labels(
    task: Task, labels: dict[str, list[Label]], keypoints: int | None = None
) -> tuple[dict[str, list[Label]], dict[str, Any]]:
    """Keep the labels a task can train on (see :func:`activelabel.labels.geometry_problem`).

    Labels without the shape the task needs, with a polygon of fewer than 3 points, with an invalid
    box or (pose) with another number of points than most are dropped; a classification image keeps
    only its first label (the class training uses), a regression image the first value of each target.
    Images left without labels are not in the result.

    Args:
        task: the kind of task (project type) that sets the shape a label needs.
        labels: image id -> its labels.
        keypoints: points a pose must have (the project's named points, #992); None takes the most common
            count among the labels.

    Returns:
        The usable labels per image and ``{"unusable": labels dropped, "keypoints": expected number of
        points or None, "warnings": [...]}`` with one warning per problem
        (``labels_without_geometry``, ``keypoints_count_mismatch``, ``multiple_classes``) giving ``count`` and
        up to 5 ``examples`` (image ids).
    """
    expected = keypoints or (
        common_count(len(lb.keypoints or []) for items in labels.values() for lb in items)
        if task is Task.KEYPOINTS
        else None
    )
    check = validate_labels(task, labels, None, expected)
    kept: dict[str, list[Label]] = {}
    for image_id, items in labels.items():
        good = [lb for lb in items if geometry_problem(task, lb, expected) is None]
        if task is Task.CLASSIFICATION:
            good = good[:1]
        if task is Task.REGRESSION:
            good = [lb for n, lb in enumerate(good) if all(o.label != lb.label for o in good[:n])]
        if good:
            kept[image_id] = good
    shape = (NO_GEOMETRY, BOX_INVALID, POLYGON_TOO_FEW_POINTS)
    warnings: list[dict[str, Any]] = []
    missing = sum(check.counts[p] for p in shape)
    if missing:
        examples = [i for p in shape for i in check.examples.get(p, [])][:5]
        warnings.append({"code": "labels_without_geometry", "count": missing, "examples": examples})
    if check.counts[KEYPOINTS_COUNT_MISMATCH]:
        warnings.append(
            {
                "code": "keypoints_count_mismatch",
                "count": check.counts[KEYPOINTS_COUNT_MISMATCH],
                "examples": check.examples.get(KEYPOINTS_COUNT_MISMATCH, []),
                "expected": expected,
            }
        )
    if check.counts[MULTIPLE_CLASSES]:
        warnings.append(
            {
                "code": "multiple_classes",
                "count": check.counts[MULTIPLE_CLASSES],
                "examples": check.examples.get(MULTIPLE_CLASSES, []),
            }
        )
    unusable = missing + check.counts[KEYPOINTS_COUNT_MISMATCH]
    return kept, {"unusable": unusable, "keypoints": expected, "warnings": warnings}


@dataclass
class _Splitter:
    """What every attempt of ``plan_split`` shares: the candidates, their groups' inputs and the targets."""

    options: DatasetOptions
    candidates: list[str]
    position: dict[str, int]
    classes_of: dict[str, set[str]]
    video_of: dict[str, str]
    duplicate_of: dict[str, str]
    frames_of: dict[str, list[str]]
    shares: dict[str, float]
    test_share: float
    bonds: list[tuple[str, str]] = field(default_factory=list)

    def smallest(self) -> float:
        """The smallest share a part asks for (a fold's with K-fold).

        Returns:
            The share, 0..1.
        """
        if self.options.kfold is None:
            return min(self.shares.values())
        fold = (1 - self.test_share) / self.options.kfold
        return min(fold, self.test_share) if self.test_share > 0 else fold

    def attempt(self, split_ids: set[str]) -> _Attempt:
        """Split with the videos in ``split_ids`` cut into segments (the others stay whole).

        Args:
            split_ids: ids of the videos to cut into segments.

        Returns:
            The parts, folds and numbers of this way of splitting.

        Raises:
            CodedError: K-fold has fewer groups than folds, or (grouping by task or map group) fewer
                groups than the parts asked for.
        """
        options, candidates, shares, test_share = self.options, self.candidates, self.shares, self.test_share
        position, frames_of = self.position, self.frames_of
        segment_of: dict[str, tuple[str, int]] = {}
        for video in sorted(split_ids):
            pieces = _pieces(len({c for i in frames_of[video] for c in self.classes_of[i]}), self.smallest())
            for number, (a, b) in enumerate(_chunks(len(frames_of[video]), pieces)):
                for i in frames_of[video][a:b]:
                    segment_of[i] = (video, number)
        groups = build_groups(
            candidates, self.video_of, self.duplicate_of, self.classes_of, segment_of, self.bonds
        )
        if options.group_by != "none" and options.kfold is None and len(groups) < len(shares):
            raise CodedError(
                "split_too_few_groups",
                f"There are only {len(groups)} groups of images for {len(shares)} parts: group differently "
                "or ask for fewer parts.",
                groups=len(groups),
                parts=len(shares),
            )
        rng = random.Random(options.seed)
        folds: list[list[str]] | None = None
        foldable = len(groups)
        slots: list[tuple[dict[str, Any], list[str], float]]
        if options.kfold is None:
            placed = assign(groups, shares, rng, rest="train")
            if test_share > 0:  # the groups K-fold would have left for its folds
                foldable = len(
                    assign(
                        groups,
                        {"pool": 1 - test_share, "test": test_share},
                        random.Random(options.seed),
                        rest="pool",
                    )["pool"]
                )
            parts = {p: _flatten(placed.get(p, []), position) for p in PARTS}
            slots = [({"part": p}, parts[p], options.split[p] / 100) for p in PARTS]
        else:
            pool = groups
            test_groups: list[Group] = []
            if test_share > 0:
                placed = assign(groups, {"pool": 1 - test_share, "test": test_share}, rng, rest="pool")
                pool, test_groups = placed["pool"], placed["test"]
            foldable = len(pool)
            if len(pool) < options.kfold:
                raise CodedError(
                    "kfold_too_few_groups",
                    f"There are only {len(pool)} groups of images for {options.kfold} folds.",
                    groups=len(pool),
                    folds=options.kfold,
                )
            k_share = (1 - test_share) / options.kfold
            by_fold = assign(pool, {str(n): 1 / options.kfold for n in range(options.kfold)}, rng)
            folds = [_flatten(by_fold[str(n)], position) for n in range(options.kfold)]
            parts = {"test": _flatten(test_groups, position)}
            slots = [({"part": "test"}, parts["test"], test_share)]
            slots += [({"part": "fold", "fold": n}, folds[n], k_share) for n in range(options.kfold)]
        largest = max(groups, key=lambda g: len(g.images))
        cause = "video" if any(self.video_of.get(i) for i in largest.images) else "duplicates"
        if options.group_by != "none":
            cause = options.group_by
        return _Attempt(
            parts,
            folds,
            slots,
            (len(largest.images), cause),
            len(groups),
            foldable,
            set(split_ids),
            segment_of,
        )


def _seconds(record: Any, fps: dict[str, float]) -> float | None:
    """The time of an image in its video (seconds), or None when it cannot be known.

    Args:
        record: the image's manifest record (``time``, ``frame`` and ``video`` are used).
        fps: video id -> frames per second.

    Returns:
        Its ``time``, else its frame divided by the video's frame rate, else None.
    """
    if record.time is not None:
        return float(record.time)
    if record.frame is not None and fps.get(record.video):
        return record.frame / fps[record.video]
    return None


def _frame_no(record: Any, position: int) -> int:
    """The frame number of an image: the one in the manifest, or its position in the video's order.

    Args:
        record: the image's manifest record.
        position: its position among the frames of its video.

    Returns:
        The frame number.
    """
    return position if record.frame is None else record.frame


def map_groups(project_dir: Path) -> dict[str, int]:
    """The group of each image on the similarity map (images of no group, HDBSCAN noise, are left out).

    Args:
        project_dir: Folder of the project.

    Returns:
        Image id -> its group number (empty without a map).
    """
    points = SimilarityStore(project_dir).read().get("points") or {}
    ids, groups = points.get("ids") or [], points.get("group") or []
    return {str(i): int(g) for i, g in zip(ids, groups, strict=False) if int(g) >= 0}


def group_bonds(
    group_by: str,
    tasks: list[Any],
    candidates: list[str],
    video_of: dict[str, str],
    groups: dict[str, int],
) -> list[tuple[str, str]]:
    """What keeps the candidates together besides videos and near duplicates (see :func:`build_groups`).

    With ``task``, the candidates of one task share a key (an image in two tasks joins them). With
    ``cluster``, the candidates of one group of the similarity map share a key; the frames of a video all
    take the group of most of its frames (the smaller group number on a tie), so a video does not glue
    groups together; an image off the map (or of no group) gets no key.

    Args:
        group_by: ``none``, ``task`` or ``cluster``.
        tasks: The tasks of the split (``id`` and ``images``).
        candidates: The images being split.
        video_of: Image id -> its video (empty for an image of no video).
        groups: Image id -> its group on the map (see :func:`map_groups`).

    Returns:
        ``(image id, key)`` pairs.
    """
    chosen = set(candidates)
    if group_by == "task":
        return [(i, f"task:{t.id}") for t in tasks for i in t.images if i in chosen]
    if group_by != "cluster":
        return []
    votes: dict[str, Counter[int]] = {}
    for i in candidates:
        if video_of.get(i) and i in groups:
            votes.setdefault(video_of[i], Counter())[groups[i]] += 1
    majority = {v: min(c.items(), key=lambda kv: (-kv[1], kv[0]))[0] for v, c in votes.items()}
    out: list[tuple[str, str]] = []
    for i in candidates:
        group = majority.get(video_of[i]) if video_of.get(i) else groups.get(i)
        if group is not None:
            out.append((i, f"cluster:{group}"))
    return out


def plan_split(project_dir: Path, project: Project, options: DatasetOptions) -> Plan:
    """Compute a split (nothing is saved).

    Args:
        project_dir: folder of the project.
        project: the project (its type and classes).
        options: the validated options of the version.

    Returns:
        The plan: parts, folds, labels, statistics and warnings.

    Raises:
        CodedError: no image to split (``all_images_excluded`` when the project has images but all of them
            are excluded, ``nothing_to_split`` otherwise), fewer image groups than K-fold (or, grouping, the
            parts) need, or the groups of the similarity map asked for without a map.
        ValueError: a split attempt failed (K-fold with too few groups surfaces this way, as a
            ``CodedError``) and no other way of splitting is left to try.
    """
    tasks = TaskStore(project_dir).load()
    wanted = set(options.tasks) if options.tasks else {t.id for t in tasks}
    manifest = Manifest(project_dir).load()
    annotations = load_annotations(project_dir)
    people = {
        k: [lb for lb in v if not is_preannotation(lb)]
        for k, v in (annotations.images if annotations else {}).items()
    }
    labelled_only = project.task in (Task.CLASSIFICATION, Task.REGRESSION)  # no background images
    chosen: list[str] = list(
        dict.fromkeys(
            i
            for task in tasks
            if task.id in wanted
            for i in task.images
            if i in manifest and manifest[i].status == ACTIVE
        )
    )
    labels, problems = usable_labels(
        project.task, {i: people[i] for i in chosen if people.get(i)}, project.keypoint_count()
    )
    candidates = [i for i in chosen if labels.get(i) or (options.background and not people.get(i))]
    if labelled_only:
        candidates = [i for i in candidates if labels.get(i)]
    if not candidates:
        if problems["unusable"]:
            raise CodedError(
                "no_usable_labels",
                f"None of the labels has the shape a {project.task.value} project needs.",
                task=project.task.value,
            )
        excluded = sum(1 for record in manifest.values() if record.status != ACTIVE)
        if excluded and excluded == len(manifest):
            raise CodedError(
                "all_images_excluded",
                "Every image of the project is excluded: restore some first (step 3, Excluded tab).",
                count=excluded,
            )
        raise CodedError(
            "nothing_to_split", "There are no images to split: choose tasks with annotated images."
        )
    total = len(candidates)
    position = {i: n for n, i in enumerate(candidates)}
    classes_of = {i: {lb.label for lb in labels.get(i, [])} for i in candidates}
    strata = classes_of  # what the split balances: the classes, or bins of values (regression)
    value_warnings: list[dict[str, Any]] = []
    if project.task is Task.REGRESSION:
        strata, value_warnings = regression_strata(
            {i: labels.get(i, []) for i in candidates}, project.classes
        )
    video_of = {i: manifest[i].video for i in manifest}
    duplicate_of = load_duplicate_of(project_dir)
    on_map = map_groups(project_dir)
    uses_map = options.group_by == "cluster" or options.balance_map
    if uses_map and not on_map:
        raise CodedError(
            "split_no_map", "The groups of the similarity map are needed: compute the map in Curation first."
        )
    balance = strata
    if options.balance_map:  # every group of the map spread over the parts like a class (#609)
        balance = {i: strata[i] | ({f"map #{on_map[i]}"} if i in on_map else set()) for i in candidates}
    bonds = group_bonds(options.group_by, [t for t in tasks if t.id in wanted], candidates, video_of, on_map)
    names, fps = _video_meta(project_dir, tasks)
    inf = float("inf")
    frames_of: dict[str, list[str]] = {}
    for i in candidates:
        if manifest[i].video:
            frames_of.setdefault(manifest[i].video, []).append(i)
    for ids in frames_of.values():  # frame order = time order
        ids.sort(
            key=lambda i: (
                inf if manifest[i].frame is None else manifest[i].frame,
                inf if manifest[i].time is None else manifest[i].time,
                position[i],
            )
        )

    test_share = options.split["test"] / 100
    shares = {p: options.split[p] / 100 for p in PARTS if options.split[p] > 0}
    if options.kfold is None:
        targets = [total * s for p, s in shares.items() if p != "train"]
    else:
        targets = ([total * test_share] if test_share > 0 else []) + [
            total * (1 - test_share) / options.kfold
        ]

    big: set[str] = set()
    grouped = options.group_by != "none"  # a task or a map group holds whole videos: none is cut
    if options.videos == "auto" and targets and not grouped:
        big = {v for v, ids in frames_of.items() if len(ids) >= MIN_SPLIT_FRAMES and len(ids) > min(targets)}
    splitter = _Splitter(
        options, candidates, position, balance, video_of, duplicate_of, frames_of, shares, test_share, bonds
    )
    final: _Attempt | None
    try:
        final = splitter.attempt(set())
    except ValueError:
        if not big:
            raise
        final = None
    if (
        options.videos == "auto" and not grouped and final is not None
    ):  # videos with a class a part lacks: cut
        every = {c for s in strata.values() for c in s}
        lacking = {
            c
            for _, ids, share in final.slots
            if share > 0
            for c in every - {c for i in ids for c in strata.get(i, ())}
        }
        big |= {
            v
            for v, ids in frames_of.items()
            if len(ids) >= MIN_SPLIT_FRAMES and any(strata[i] & lacking for i in ids)
        }
    if big and (final is None or _quality(final, strata, total) > (False, 0)):
        try:
            trial = splitter.attempt(big)
        except ValueError:
            if final is None:
                raise
        else:
            if final is None or _quality(trial, strata, total) < _quality(final, strata, total):
                final = trial
    assert final is not None
    split = final.split

    # frames right next to a segment of a more protected part are left out: train (or the folds) near
    # val/test, and val near test
    if final.folds is None:
        guards = [
            (set(final.parts["val"]) | set(final.parts["test"]), set(final.parts["train"])),
            (set(final.parts["test"]), set(final.parts["val"])),
        ]
    else:
        guards = [(set(final.parts["test"]), {i for f in final.folds for i in f})]
    cut_frames = {v: frames_of[v] for v in split}
    times = {i: _seconds(manifest[i], fps) for i in candidates if manifest[i].video in split}
    gaps = _video_gaps(cut_frames, times, duplicate_of, options.gap_seconds)
    gap: dict[str, set[str]] = {}
    for kept, losing in guards:
        for video, near in _gap_ids(cut_frames, times, kept, losing, gaps).items():
            gap.setdefault(video, set()).update(near)
    dropped = set().union(*gap.values())
    parts = {p: [i for i in ids if i not in dropped] for p, ids in final.parts.items()}
    folds = None if final.folds is None else [[i for i in f if i not in dropped] for f in final.folds]
    slots = [(key, [i for i in ids if i not in dropped], share) for key, ids, share in final.slots]

    found = sorted({c for s in classes_of.values() for c in s})
    ordered = [c for c in project.classes if c in found] + [c for c in found if c not in project.classes]
    warnings: list[dict[str, Any]] = list(problems["warnings"]) + value_warnings
    on_images = Counter(c for i in candidates for c in classes_of[i])
    parts_wanted = sum(share > 0 for _, _, share in slots)
    for key, ids, share in slots:
        warnings += _slot_warnings(
            key, ids, share, total - len(dropped), final.biggest, ordered, labels, on_images, parts_wanted
        )

    where = {i: key for key, ids, _ in final.slots for i in ids}  # every image's part (before the gap)
    videos: list[dict[str, Any]] = []
    for video, ids in frames_of.items():
        index = {i: n for n, i in enumerate(ids)}

        segs = _segments(video, ids, final.segment_of, where)
        parts_used = {tuple(key.items()) for _, key in segs}
        cut = video in split and len(parts_used) >= 2
        entry = {
            "video": video,
            "name": names.get(video, video),
            "frames": len(ids),
            "split": cut,
            "segments": [
                {
                    **key,
                    "first_frame": _frame_no(manifest[images[0]], index[images[0]]),
                    "last_frame": _frame_no(manifest[images[-1]], index[images[-1]]),
                }
                for images, key in segs
            ]
            if cut
            else [],
            "gap": len(gap.get(video, ())),
            "gap_seconds": round(gaps.get(video, 0.0), 3) if cut else 0.0,
        }
        videos.append(entry)
        if cut:
            spread = [p for p in ("val", "test", "fold") if any(key["part"] == p for _, key in segs)]
            warnings.append(
                {
                    "code": "video_split",
                    "video": video,
                    "name": entry["name"],
                    "segments": len(segs),
                    "parts": spread,
                    "gap": entry["gap"],
                }
            )

    shared = [v["video"] for v in videos if v["split"]]
    if shared:  # the same scene on both sides: the scores measure seen videos, not new ones
        warnings.append({"code": "video_parts_shared", "videos": len(shared)})
    analysed = read_json(curation_path(project_dir), {}).get("duplicate_of") is not None
    if not analysed:
        warnings.append({"code": "no_curation"})
    off_map = sum(1 for i in candidates if i not in on_map)
    if uses_map and off_map:  # images added after the map, or of no group: they follow no map group
        warnings.append({"code": "map_incomplete", "images": off_map})
    part_of = {i: p for p, ids in parts.items() for i in ids}
    part_of.update({i: f"fold{n}" for n, f in enumerate(folds or []) for i in f})
    order = list(PARTS) if folds is None else ["test", *[f"fold{n}" for n in range(len(folds))]]
    leaks = find_leaks(project_dir, manifest, part_of, order)
    if leaks["pairs"]:  # near-identical images on both sides: the scores are optimistic
        warnings.append({"code": "split_leaks", "pairs": leaks["pairs"], "images": leaks["images"]})
    unused = [c for c in project.classes if c not in found]
    if unused:  # a class of the project that no image of the split has: the model cannot learn it (#636)
        warnings.append({"code": "classes_unused", "classes": unused})
    if folds is None:
        stats: dict[str, Any] = {p: _part_stats(parts[p], labels) for p in PARTS}
    else:
        stats = {"test": _part_stats(parts["test"], labels), "folds": [_part_stats(f, labels) for f in folds]}
    if any(v["split"] for v in videos):
        stats["gap"] = len(dropped)
    used = {i for ids in parts.values() for i in ids} | {i for f in folds or [] for i in f}
    return Plan(
        options=options,
        type=project.task.value,
        classes=list(project.classes) + [c for c in found if c not in project.classes],
        parts=parts,
        folds=folds,
        labels={i: [lb.as_dict() for lb in labels[i]] for i in candidates if i in used and labels.get(i)},
        stats=stats,
        warnings=warnings,
        duplicates_analysed=analysed,
        videos=videos,
        groups=final.groups,
        foldable=final.foldable,
        leaks=leaks,
        map_groups=len(set(on_map.values())),
        keypoints=project.keypoint_schema() if project.task is Task.KEYPOINTS else None,
        attributes=[dict(a) for a in project.attributes],
    )


def _label_hash(items: list[dict[str, Any]] | None) -> str:
    """Hash of the labels of one image.

    Args:
        items: The labels of the image as dicts, or None.

    Returns:
        The hex SHA-256 of the labels, or an empty string for an image without labels.
    """
    if not items:
        return ""
    return hashlib.sha256(
        json.dumps(items, sort_keys=True, separators=(",", ":")).encode("utf-8")
    ).hexdigest()


def stale_counts(
    data: dict[str, Any], people: dict[str, list[Label]], status: dict[str, str] | None = None
) -> dict[str, int]:
    """How the images and current labels of a version differ from what it froze.

    The labels compared are the usable ones (the same rule the split uses), per image, by hash. With
    ``status``, the images left out or put back since the version was made count too.

    Args:
        data: The stored version, with its label copy (and ``excluded_at_creation`` when it has one).
        people: The current human labels per image id.
        status: ``active`` / ``excluded`` per image id of the project now; None to compare labels only.

    Returns:
        ``{changed_images, added, removed, excluded, restored}``: images whose labels changed, that had no
        labels in the version and have some now, that had labels and have none now; images of the version
        that are excluded now, and images that were excluded when the version was made and are active now.
        Images that left the project are not counted here: they make the version ``incomplete``.
    """
    folds = data.get("folds")
    ids = {i for v in data["parts"].values() for i in v} | {i for f in folds or [] for i in f}
    counts = dict(FRESH)
    if status is not None:
        gone_or_out = {i for i in ids if status.get(i) != ACTIVE}
        counts["excluded"] = sum(1 for i in gone_or_out if i in status)
        counts["restored"] = sum(1 for i in data.get("excluded_at_creation") or [] if status.get(i) == ACTIVE)
        ids -= gone_or_out
    points = len((data.get("keypoints") or {}).get("names") or []) or None  # the split's rule (#992)
    current, _ = usable_labels(Task(data["type"]), {i: people[i] for i in ids if people.get(i)}, points)
    frozen = data.get("labels") or {}
    for image_id in ids:
        before = _label_hash(frozen.get(image_id))
        after = _label_hash([lb.as_dict() for lb in current.get(image_id, [])])
        if before == after:
            continue
        counts["added" if not before else "removed" if not after else "changed_images"] += 1
    return counts


def _summary(data: dict[str, Any], manifest_ids: set[str], stale: dict[str, int]) -> dict[str, Any]:
    """Summary of a stored version (without parts and labels).

    Args:
        data: the stored file of the version.
        manifest_ids: ids of the images the project has now.
        stale: the version's ``stale`` counts (see ``stale_counts``).

    Returns:
        The summary; ``incomplete`` is true when some image of the version is no longer in the project;
        ``leaks`` is the leak report frozen with the version (None for a version made before #609).
    """
    folds = data.get("folds")
    if folds is not None:
        sizes: dict[str, Any] = {"test": len(data["parts"].get("test", [])), "folds": [len(f) for f in folds]}
    else:
        sizes = {p: len(data["parts"].get(p, [])) for p in PARTS}
    ids = {i for v in data["parts"].values() for i in v} | {i for f in folds or [] for i in f}
    return {
        "version": data["version"],
        "created": data["created"],
        "note": data.get("note", ""),
        "type": data["type"],
        "classes": data["classes"],
        "options": data["options"],
        "sizes": sizes,
        "stats": data["stats"],
        "warnings": data["warnings"],
        "videos": data.get("videos", []),
        "leaks": data.get("leaks"),
        "incomplete": bool(ids - manifest_ids),
        "stale": stale,
    }


class DatasetStore:
    """Dataset versions of one project, saved in ``<project>/datasets/v<N>.json``."""

    def __init__(self, project_dir: Path) -> None:
        """Point the store at ``<project_dir>/datasets``.

        Args:
            project_dir: folder of the project.
        """
        self.project_dir = project_dir
        self.dir = project_dir / "datasets"
        self._lock = _lock_for(self.dir)

    def _file(self, number: int) -> Path:
        """File of a version.

        Args:
            number: the version number.

        Returns:
            Its path (it may not exist).
        """
        return self.dir / f"v{number}.json"

    def _numbers(self) -> list[int]:
        """Numbers of the versions on disk.

        Returns:
            The numbers in ascending order.
        """
        if not self.dir.exists():
            return []
        return sorted(int(p.stem[1:]) for p in self.dir.glob("v*.json") if p.stem[1:].isdigit())

    def _manifest_ids(self) -> set[str]:
        """Ids of the images the project has now.

        Returns:
            The ids in the manifest (excluded images included).
        """
        return set(Manifest(self.project_dir).load())

    def create(self, plan: Plan, note: str = "") -> dict[str, Any]:
        """Save a plan as the next version (a number is never reused).

        Args:
            plan: the plan to save.
            note: free text for the version (stripped).

        Returns:
            The summary of the new version.

        Raises:
            CodedError: note too long.
        """
        note = note.strip()
        if len(note) > MAX_NOTE:
            raise CodedError(
                "note_too_long", f"The note is too long (max {MAX_NOTE} characters).", max=MAX_NOTE
            )
        with self._lock:
            counter_file = self.dir / "counter.json"
            counter = int((read_json(counter_file, {}) or {}).get("next", 1))
            number = max([counter, *[n + 1 for n in self._numbers()]])
            data = {
                "version": number,
                "created": now(),
                "note": note,
                "type": plan.type,
                "classes": plan.classes,
                "keypoints": plan.keypoints,
                "attributes": plan.attributes,
                "options": plan.options.as_dict(),
                "parts": plan.parts,
                "folds": plan.folds,
                "labels": plan.labels,
                "stats": plan.stats,
                "warnings": plan.warnings,
                "videos": plan.videos,
                "leaks": plan.leaks,
                "fingerprint": plan.fingerprint(),
                "excluded_at_creation": sorted(
                    i for i, r in Manifest(self.project_dir).load().items() if r.status != ACTIVE
                ),
            }
            write_json(self._file(number), data)
            write_json(counter_file, {"next": number + 1})
        return _summary(data, self._manifest_ids(), dict(FRESH))

    def versions(self) -> list[dict[str, Any]]:
        """Summaries of every version, newest first.

        Returns:
            One summary per readable version file.
        """
        ids = self._manifest_ids()
        out = []
        for n in reversed(self._numbers()):
            data = read_json(self._file(n))
            if data:
                out.append(_summary(data, ids, self._stale(n, data)))
        return out

    def _stale(self, number: int, data: dict[str, Any]) -> dict[str, int]:
        """The ``stale`` counts of a version, recomputed only when ``annotations.json`` or the images changed.

        Args:
            number: the version number.
            data: the stored file of the version.

        Returns:
            ``{changed_images, added, removed, excluded, restored}`` (see ``stale_counts``).
        """
        manifest = Manifest(self.project_dir)
        stamp: tuple[int, ...] = ()
        for path in (annotations_path(self.project_dir), manifest.path):
            try:
                info = path.stat()
                stamp += (info.st_mtime_ns, info.st_size)
            except OSError:
                stamp += (0, 0)
        key = (self.project_dir, number)
        cached = _STALE_CACHE.get(key)
        if cached and cached[0] == stamp:
            return dict(cached[1])
        annotations = load_annotations(self.project_dir)
        people = {
            k: [lb for lb in v if not is_preannotation(lb)]
            for k, v in (annotations.images if annotations else {}).items()
        }
        status = {i: r.status for i, r in manifest.load().items()}
        counts = stale_counts(data, people, status)
        _STALE_CACHE[key] = (stamp, counts)
        return dict(counts)

    def read(self, number: int) -> dict[str, Any]:
        """The stored file of a version, with the label copy.

        Args:
            number: the version number.

        Returns:
            A copy of the stored data.

        Raises:
            DatasetNotFound: unknown number.
        """
        data = read_json(self._file(number))
        if not data:
            raise DatasetNotFound(number)
        return dict(data)

    def get(self, number: int) -> dict[str, Any]:
        """A version without the label copy, plus its summary fields (``sizes``, ``incomplete``, ``stale``).

        Args:
            number: the version number.

        Returns:
            The stored data without ``labels``, updated with its summary.

        Raises:
            DatasetNotFound: unknown number.
        """
        data = self.read(number)
        stale = self._stale(number, data)
        data.pop("labels", None)
        return {**data, **_summary(data, self._manifest_ids(), stale)}

    def delete(self, number: int) -> None:
        """Remove a version (its number is not reused).

        Args:
            number: the version number.

        Raises:
            DatasetNotFound: unknown number.
        """
        with self._lock:
            if not self._file(number).exists():
                raise DatasetNotFound(number)
            self._file(number).unlink()

    def image_ids(self, number: int, part: str | None = None, fold: int | None = None) -> list[str]:
        """Image ids of a version, of one part or fold (all of them without ``part``/``fold``).

        With K-fold, ``fold`` i and part ``val`` give fold i, part ``train`` gives the other folds;
        ``fold`` alone means its validation part.

        Args:
            number: the version number.
            part: ``train``, ``val`` or ``test`` (None = every part).
            fold: fold index of a K-fold version (None = not by fold).

        Returns:
            The image ids.

        Raises:
            DatasetNotFound: unknown number.
            CodedError: a part or fold that does not fit the version.
        """
        data = self.read(number)
        parts, folds = data["parts"], data.get("folds")
        if part is not None and part not in PARTS:
            raise CodedError("part_unknown", "The part must be train, val or test.")
        if folds is None:
            if fold is not None:
                raise CodedError("version_has_no_folds", "This version has no folds.")
            if part is None:
                return [i for p in PARTS for i in parts.get(p, [])]
            return list(parts.get(part, []))
        if part == "test":
            return list(parts.get("test", []))
        if part is None and fold is None:
            return [i for f in folds for i in f] + list(parts.get("test", []))
        if fold is None:
            raise CodedError("fold_required", "Give the fold (this version uses K-fold).")
        if not 0 <= fold < len(folds):
            raise CodedError("fold_not_found", "This fold does not exist.")
        if part == "train":
            return [i for n, f in enumerate(folds) if n != fold for i in f]
        return list(folds[fold])
