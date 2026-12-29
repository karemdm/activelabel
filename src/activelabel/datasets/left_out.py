"""The split of an old version's "left out" warning into its two reasons (#3476)."""

from __future__ import annotations

import copy
from collections.abc import Collection
from pathlib import Path
from typing import Any

from activelabel.images.manifest import Manifest
from activelabel.labels.model import load_annotations_readonly, reviewed_images

NOT_ANNOTATED = "unlabelled_left_out"
NO_OBJECTS = "background_left_out"


def with_split_left_out(
    summary: dict[str, Any], project_dir: Path, included: Collection[str]
) -> dict[str, Any]:
    """A version summary whose old ``unlabelled_left_out`` warning says each reason with its own count.

    A version made before the background images had their own warning counted the images marked as having no
    objects inside ``unlabelled_left_out``. Their ids were not stored, so the split is read from the project
    now: of the active images outside the version, the ones that are marked as having no objects are the
    ``background_left_out`` and the rest stay ``unlabelled_left_out``. A version that has the second warning,
    or that kept the background images, is returned as it is.

    Args:
        summary: the summary of the version (a copy is changed; the argument is not).
        project_dir: folder of the project.
        included: ids of the images the version holds.

    Returns:
        The summary, with the two warnings (each only when its count is above zero) in place of the old one.
    """
    warnings = summary.get("warnings") or []
    old = next((w for w in warnings if w.get("code") == NOT_ANNOTATED), None)
    if (
        old is None
        or any(w.get("code") == NO_OBJECTS for w in warnings)
        or (summary.get("options") or {}).get("background")
    ):
        return summary
    annotations = load_annotations_readonly(project_dir)
    people = reviewed_images(annotations.images if annotations else {})
    outside = set(Manifest(project_dir).active_ids()) - set(included)
    empty = min(sum(1 for i in outside if i in people and not people[i]), int(old.get("images", 0)))
    bare = int(old.get("images", 0)) - empty
    split: list[dict[str, Any]] = []
    for warning in warnings:
        if warning is not old:
            split.append(warning)
            continue
        if bare:  # read now: all of these are images not annotated yet (the interface words them so)
            split.append({**old, "images": bare, "split": True})
        if empty:
            split.append({"code": NO_OBJECTS, "images": empty})
    return {**copy.copy(summary), "warnings": split}
