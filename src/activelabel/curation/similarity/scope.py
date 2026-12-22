"""The images of a scope of the similarity map: a cluster, a drawn group, or the images of a task (#1291)."""

from __future__ import annotations

from collections import Counter
from collections.abc import Iterable
from pathlib import Path
from typing import Any

from activelabel.core.storage import cached_read, read_json
from activelabel.curation.similarity import drawn_groups
from activelabel.images.similarity_index import SimilarityStore


def _groups_in(path: Path) -> dict[str, int]:
    """The group of each image in a similarity state file.

    Args:
        path: The file.

    Returns:
        Image id to group (shared by :func:`cached_read`: read-only).
    """
    data: Any = read_json(path, {})
    points = data.get("points") if isinstance(data, dict) else None
    if not isinstance(points, dict):
        return {}
    return {str(i): int(g) for i, g in zip(points.get("ids", []), points.get("group", []), strict=False)}


def map_groups(project_dir: Path) -> dict[str, int]:
    """The group of each image on the similarity map (empty without a map).

    Args:
        project_dir: Folder of the project.

    Returns:
        Image id to group (``-1``: no group).
    """
    return cached_read(SimilarityStore(project_dir).state_path, _groups_in)


def scope_sizes(project_dir: Path, ids: Iterable[str]) -> dict[str, int]:
    """How many of some images are in each scope of the map.

    The scopes are named as the gallery names them: ``all``, each ``cluster:N``, ``none`` and each
    ``group:ID`` drawn on the map. Without a map and without drawn groups the answer is empty: there is
    nothing to pick.

    Args:
        project_dir: Folder of the project.
        ids: The images to count (the ones the gallery shows apart from the scope).

    Returns:
        Scope to number of images; every cluster of the map and every drawn group is listed, with 0 when
        none of the images is in it.
    """
    in_group = map_groups(project_dir)
    drawn = drawn_groups.GroupStore(project_dir).load()
    if not in_group and not drawn:
        return {}
    kept = list(ids)
    counts = Counter(in_group[i] for i in kept if i in in_group)
    sizes = {"all": len(kept)}
    sizes.update({f"cluster:{n}": counts.get(n, 0) for n in sorted(set(in_group.values())) if n >= 0})
    sizes["none"] = counts.get(-1, 0)
    wanted = set(kept)
    sizes.update({f"group:{g.id}": len(wanted.intersection(g.ids)) for g in drawn})
    return sizes


def scope_ids(
    project_dir: Path, ids: list[str], group: int | None, drawn: str, in_task: set[str] | None = None
) -> list[str]:
    """The images of one scope of the map, as ``group=`` and ``drawn=`` filter the gallery.

    Args:
        project_dir: Folder of the project.
        ids: The images of the project, in order.
        group: Keep the images of this group of the map (``-1``: the ones left without a group); None
            keeps all.
        drawn: Keep the images of this group drawn on the map (its id); empty keeps all.
        in_task: Keep the images of this set (the map of a task, #1293); None keeps all.

    Returns:
        The ids kept, in the order given.
    """
    if in_task is not None:
        ids = [i for i in ids if i in in_task]
    if group is not None:
        in_group = map_groups(project_dir)
        ids = [i for i in ids if in_group.get(i) == group]
    if drawn:
        in_drawn = drawn_groups.GroupStore(project_dir).ids_of(drawn)
        ids = [i for i in ids if i in in_drawn]
    return ids
