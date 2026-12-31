"""The groups of near duplicates as Curation draws them, a page at a time, with the role of each image.

#3982: as in the Continuous Learning (``curation-groups.js``), each image of a group says where it
stands: its part of the latest split version, else whether it is annotated, waits for review
(pre-annotations) or is not annotated. The groups and the image each keeps come from
:func:`activelabel.curation.checks.issues.duplicate_groups`.
"""

from __future__ import annotations

from collections.abc import Collection
from pathlib import Path
from typing import Any

from activelabel.curation.checks.issues import duplicate_groups
from activelabel.datasets.leak_recheck import part_of
from activelabel.datasets.store import DatasetStore
from activelabel.images.manifest import Manifest
from activelabel.labels.model import load_annotations_readonly
from activelabel.preannotate.run import image_state

PAGE = 20  # groups in one answer
STATE_ROLE = {"human": "annotated", "pre": "review", "none": "unlabeled"}


def latest_parts(project_dir: Path) -> dict[str, str]:
    """The part of each image in the latest split version.

    Args:
        project_dir: Folder of the project.

    Returns:
        Image id -> its part (``train``, ``val``, ``test`` or ``fold<N>``); empty without a version.
    """
    store = DatasetStore(project_dir)
    numbers = store.ordered_numbers()
    if not numbers:
        return {}
    try:
        return part_of(store.read_without_labels(numbers[0]))[0]
    except (OSError, ValueError, KeyError):
        return {}


def image_roles(project_dir: Path, ids: Collection[str]) -> dict[str, str]:
    """The role of each image: its part in the latest split version, else its annotation state.

    Args:
        project_dir: Folder of the project.
        ids: The images.

    Returns:
        Image id -> ``train``/``val``/``test``/``fold<N>``, ``annotated``, ``review`` or ``unlabeled``.
    """
    parts = latest_parts(project_dir)
    annotations = load_annotations_readonly(project_dir)
    labels = annotations.images if annotations is not None else {}
    return {i: parts.get(i) or STATE_ROLE[image_state(labels, i)] for i in ids}


def duplicate_cards(
    manifest: Manifest, members: Collection[str] | None = None, offset: int = 0, limit: int = PAGE
) -> dict[str, Any]:
    """A page of the groups of near duplicates of the last analysis, each image with its name and role.

    Args:
        manifest: Images of the project.
        members: Only the images of this set (a task's), or every image.
        offset: The first group of the page.
        limit: The most groups of the page.

    Returns:
        ``{groups_total, images_total, copies_total, groups}``: how many groups, images and copies (images
        other than the one each group keeps) there are, and the page of groups, each ``{id, kept, reason,
        images}`` with ``images`` ``[{id, name, role}]``, the image kept first.
    """
    groups = duplicate_groups(manifest, members)
    start = max(offset, 0)
    page = groups[start : start + max(limit, 0)]
    shown = {i for g in page for i in g["images"]}
    records = {r.id: r for r in manifest.all_readonly() if r.id in shown}
    roles = image_roles(manifest.project_dir, shown)
    return {
        "groups_total": len(groups),
        "images_total": sum(len(g["images"]) for g in groups),
        "copies_total": sum(len(g["images"]) - 1 for g in groups),
        "groups": [
            {
                "id": g["kept"],
                "kept": g["kept"],
                "reason": g["reason"],
                "images": [{"id": i, "name": records[i].name, "role": roles[i]} for i in g["images"]],
            }
            for g in page
        ],
    }


def copy_ids(manifest: Manifest, members: Collection[str] | None = None) -> list[str]:
    """The copies of every group of near duplicates: each image but the one its group keeps.

    Args:
        manifest: Images of the project.
        members: Only the images of this set (a task's), or every image.

    Returns:
        The ids, group after group.
    """
    return [i for g in duplicate_groups(manifest, members) for i in g["images"][1:]]
