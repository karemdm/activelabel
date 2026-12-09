"""Groups of images that stay in one part: frames of a video, near duplicates, a task or a map group."""

from __future__ import annotations

from collections import Counter
from collections.abc import Iterable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from activelabel.curation.similarity.index import SimilarityStore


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
