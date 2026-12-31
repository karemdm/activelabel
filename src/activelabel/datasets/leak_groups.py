"""The groups of near-copies that cross the parts of a split version, for the Leaks tile of Curation (#4117).

The leak report of a version (:func:`activelabel.datasets.leaks.find_leaks`) keeps its groups of near-copies
(``copies``); a report saved before it did is grouped from the pairs it kept (``examples``), and says so with
``partial``. A group shows while its active images still sit in more than one part: once all but one of them
are excluded (or the others left the version's parts), the next version cannot leak through it and it drops
out.
"""

from __future__ import annotations

from collections.abc import Collection
from pathlib import Path
from typing import Any

from activelabel.core.constants import ACTIVE
from activelabel.datasets.leak_recheck import part_of
from activelabel.datasets.leaks import copy_groups
from activelabel.datasets.store import DatasetStore
from activelabel.images.manifest import ImageRecord

PAGE = 20  # groups in one answer


def _groups_of(report: dict[str, Any]) -> tuple[list[list[str]], bool]:
    """The groups of near-copies of a leak report.

    Args:
        report: The leak report of a version.

    Returns:
        ``(groups, partial)``: the groups the report kept, or those made from its pairs for a report saved
        before it kept them; ``partial`` is true when those pairs are only some of the pairs found.
    """
    if isinstance(report.get("copies"), list):
        return report["copies"], False
    examples = report.get("examples") or []
    groups = copy_groups((e["a"], e["b"]) for e in examples)
    return groups, int(report.get("pairs") or 0) > len(examples)


def _shown_group(
    ids: list[str], where: dict[str, str], rank: dict[str, int], records: dict[str, ImageRecord]
) -> list[dict[str, Any]] | None:
    """The images of one group as the tile shows them, or None when the group no longer leaks.

    Args:
        ids: The images of the group (those of the scope).
        where: Image id -> its part in the version.
        rank: Part -> its place (train, val, test, then the folds).
        records: Image id -> its record now (an image deleted since is left out).

    Returns:
        ``[{id, name, part, state}]`` in the order of the parts, or None when its active images sit in one
        part.
    """
    kept = [i for i in ids if i in records and i in where]
    if len({where[i] for i in kept if records[i].status == ACTIVE}) < 2:
        return None
    kept.sort(key=lambda i: (rank.get(where[i], 99), i))
    return [{"id": i, "name": records[i].name, "part": where[i], "state": records[i].status} for i in kept]


def curation_leaks(
    project_dir: Path,
    records: dict[str, ImageRecord],
    members: Collection[str] | None = None,
    version: int | None = None,
    offset: int = 0,
    limit: int = PAGE,
) -> dict[str, Any]:
    """The groups of near-copies in different parts of a version, a page at a time (#4117).

    Args:
        project_dir: Folder of the project.
        records: Image id -> its manifest record.
        members: Only the images of this set (a task's), or every image.
        version: The version, or None for the latest one.
        offset: The first group of the page.
        limit: The most groups of the page.

    Returns:
        ``{version, checked, partial, groups_total, images_total, groups}``: the version shown (None when the
        project has none), whether its report compared images at all (a version made before the leak check
        did not), whether the groups come from only some of the pairs, how many groups and images still leak,
        and the page of groups, each ``{id, images}`` with ``images`` as :func:`_shown_group` gives them.
    """
    store = DatasetStore(project_dir)
    numbers = store.ordered_numbers()
    number = version if version is not None and version in numbers else (numbers[0] if numbers else None)
    empty: dict[str, Any] = {
        "version": number,
        "checked": False,
        "partial": False,
        "groups_total": 0,
        "images_total": 0,
        "groups": [],
    }
    report = store.leaks(number) if number is not None else None
    if number is None or not isinstance(report, dict):
        return empty
    where, order = part_of(store.read_without_labels(number))
    rank = {p: n for n, p in enumerate(order)}
    groups, partial = _groups_of(report)
    scope = None if members is None else set(members)
    shown = []
    for n, ids in enumerate(groups):
        images = _shown_group([i for i in ids if scope is None or i in scope], where, rank, records)
        if images is not None:
            shown.append({"id": f"g{n}", "images": images})
    return {
        **empty,
        "checked": True,
        "partial": partial,
        "groups_total": len(shown),
        "images_total": sum(len(g["images"]) for g in shown),
        "groups": shown[max(offset, 0) : max(offset, 0) + max(limit, 0)],
    }
