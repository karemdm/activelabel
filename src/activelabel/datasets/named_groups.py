"""Groups the person defines (#976): the folder of each image's original name, or a CSV ``image,group``.

Both give bonds (``(image id, key)`` pairs, see :func:`activelabel.datasets.groups.build_groups`): images with
the same key stay in one part, like the images of one task. A CSV is matched by the original name of each
image and by its aliases (the other names the same content was uploaded with): first the exact path, then the
path in any case, then the file name alone when one image only has it.
"""

from __future__ import annotations

from collections.abc import Iterable
from typing import Any

from activelabel.annotations.context import norm_name
from activelabel.datasets.group_csv import MAX_EXAMPLES
from activelabel.images.manifest import ImageRecord


def _index(records: Iterable[ImageRecord]) -> tuple[dict[str, set[str]], dict[str, set[str]]]:
    """The images known by each name: the exact path, and the path or the file name in lower case.

    Args:
        records: the images of the project.

    Returns:
        ``(exact, loose)``: name -> image ids.
    """
    exact: dict[str, set[str]] = {}
    loose: dict[str, set[str]] = {}
    for rec in records:
        for name in (rec.name, *rec.aliases):
            n = norm_name(name)
            exact.setdefault(n, set()).add(rec.id)
            loose.setdefault(n.lower(), set()).add(rec.id)
            loose.setdefault("base:" + n.rsplit("/", 1)[-1].lower(), set()).add(rec.id)
    return exact, loose


def match_csv(pairs: dict[str, str], records: Iterable[ImageRecord]) -> tuple[dict[str, str], list[str]]:
    """The group of each image a CSV names, and the names that match no image.

    Args:
        pairs: image name -> group (see :func:`activelabel.datasets.group_csv.parse_group_csv`).
        records: the images of the project.

    Returns:
        ``(image id -> group, names that match no image)``. A name with no folder that several images
        share (``a/x.jpg`` and ``b/x.jpg``) matches all of them.
    """
    exact, loose = _index(records)
    group_of: dict[str, str] = {}
    unknown: list[str] = []
    for given, group in pairs.items():
        name = norm_name(given)
        found = exact.get(name) or loose.get(name.lower())
        if not found and "/" not in name:
            found = loose.get("base:" + name.lower())
        if not found:
            unknown.append(given)
        for image_id in found or ():
            group_of[image_id] = group
    return group_of, unknown


def folder_of(name: str, level: int) -> str:
    """The folder of an original name down to ``level`` folders (``a/b/c/x.jpg``, 2 -> ``a/b``).

    Args:
        name: the original name of the image (with its sub-folders inside the upload).
        level: how many folders count (1 = the first folder).

    Returns:
        The folder (a shallower image gives all of its folders), or ``""`` for an image at the top.
    """
    folders = [p for p in norm_name(name).split("/") if p][:-1]
    return "/".join(folders[:level])


def named_bonds(
    group_by: str,
    records: dict[str, ImageRecord],
    candidates: list[str],
    level: int,
    pairs: dict[str, str],
) -> tuple[list[tuple[str, str]], list[dict[str, Any]]]:
    """The bonds of the ``folder`` and ``csv`` modes, with the warnings about images left without a group.

    Args:
        group_by: the group mode (other modes give nothing).
        records: image id -> its record (every image of the project).
        candidates: the images being split.
        level: the folder level of the ``folder`` mode.
        pairs: image name -> group of the ``csv`` mode.

    Returns:
        ``(image id, key)`` pairs and the warnings: ``group_folder_missing`` (images at the top of the
        upload), ``group_csv_missing`` (candidates the CSV does not name) and ``group_csv_unknown``
        (names of the CSV that match no image, with up to :data:`MAX_EXAMPLES` ``examples``).
    """
    if group_by == "folder":
        keys = {i: folder_of(records[i].name, level) for i in candidates}
        bonds = [(i, "folder:" + k) for i, k in keys.items() if k]
        missing = len(candidates) - len(bonds)
        return bonds, [{"code": "group_folder_missing", "images": missing}] if missing else []
    if group_by != "csv":
        return [], []
    group_of, unknown = match_csv(pairs, records.values())
    bonds = [(i, "csv:" + group_of[i]) for i in candidates if i in group_of]
    warnings: list[dict[str, Any]] = []
    if len(bonds) < len(candidates):
        warnings.append({"code": "group_csv_missing", "images": len(candidates) - len(bonds)})
    if unknown:
        warnings.append(
            {"code": "group_csv_unknown", "count": len(unknown), "examples": unknown[:MAX_EXAMPLES]}
        )
    return bonds, warnings


def group_leaks(bonds: Iterable[tuple[str, str]], part_of: dict[str, str]) -> dict[str, Any]:
    """The groups whose images sit in more than one part (#609).

    Args:
        bonds: ``(image id, key)`` pairs of the chosen group mode (key ``<mode>:<group>``).
        part_of: image id -> its part (``train``, ``val``, ``test`` or ``fold<n>``); images left out of the
            version are absent.

    Returns:
        ``{"count": n, "examples": [{"group", "parts"}]}`` with up to :data:`MAX_EXAMPLES` groups.
    """
    parts_of: dict[str, set[str]] = {}
    for image_id, key in bonds:
        if image_id in part_of:
            parts_of.setdefault(key, set()).add(part_of[image_id])
    spread = [(key.split(":", 1)[-1], sorted(p)) for key, p in parts_of.items() if len(p) > 1]
    return {"count": len(spread), "examples": [{"group": g, "parts": p} for g, p in spread[:MAX_EXAMPLES]]}
