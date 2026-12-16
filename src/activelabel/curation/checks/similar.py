"""The band of similar images: alike on the similarity map, but not copies of each other (review only).

Near duplicates (:func:`.issues.flag_issues`) are images within ``Thresholds.embedding_distance`` of each
other. Just above that distance, up to :data:`SIMILAR_DISTANCE`, images are still alike (the same scene, the
same object from another angle) without being copies: they are listed to be looked at, never flagged or
excluded. Images that are already in one duplicate group are not listed together, and a chain of pairs that
grows past :data:`MAX_GROUP` images is skipped: it links textures and backgrounds, not scenes.
"""

from __future__ import annotations

from pathlib import Path

from activelabel.curation.checks.issues import map_links
from activelabel.images.curation_record import Thresholds, load_duplicate_of
from activelabel.images.similarity_index import PAIR_LIMIT

SIMILAR_DISTANCE = PAIR_LIMIT  # farthest cosine distance of the band (the most the map keeps for a pair)
MAX_GROUP = 50  # a chain of similar pairs larger than this is skipped


def _components(links: list[tuple[str, str]]) -> list[set[str]]:
    """The connected groups of images joined by ``links``.

    Args:
        links: Pairs of image ids.

    Returns:
        One set of ids per group, in the order each group first appears.
    """
    group_of: dict[str, set[str]] = {}
    for a, b in links:
        merged = group_of.setdefault(a, {a}) | group_of.setdefault(b, {b})
        for image_id in merged:
            group_of[image_id] = merged
    unique = {id(members): members for members in group_of.values()}
    return list(unique.values())


def similar_groups(
    project_dir: Path, thresholds: Thresholds, active: set[str], max_size: int = MAX_GROUP
) -> dict[str, object]:
    """The groups of similar images that are not copies, from the pairs of the similarity map.

    Args:
        project_dir: Folder of the project.
        thresholds: The curation thresholds (the band starts at ``embedding_distance``).
        active: Ids of the active images; others are left out.
        max_size: The most images a listed group may have.

    Returns:
        ``{"groups": [[id, ...]], "skipped": n}``: each group sorted, the biggest first; ``skipped`` counts
        the groups larger than ``max_size``. Empty without a similarity map. A group needs images of at
        least two different duplicate groups.
    """
    links = map_links(project_dir, SIMILAR_DISTANCE, above=thresholds.embedding_distance)
    links = [(a, b) for a, b in links if a in active and b in active]
    duplicate_of = load_duplicate_of(project_dir)
    groups, skipped = [], 0
    for members in _components(links):
        if len({duplicate_of.get(i, i) for i in members}) < 2:
            continue
        if len(members) > max_size:
            skipped += 1
            continue
        groups.append(sorted(members))
    groups.sort(key=lambda g: (-len(g), g))
    return {"groups": groups, "skipped": skipped}
