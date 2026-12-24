"""Images changed in ActiveLabel since the last synchronization and not yet sent to the tool (local)."""

from __future__ import annotations

from pathlib import Path

from activelabel.annotations import links
from activelabel.labels.model import Label, load_annotations_readonly


def _changed_here(entry: dict[str, object], local: list[Label]) -> bool:
    """Whether the labels of an image differ from the ones of the last synchronization.

    Same rule as the comparison (:func:`activelabel.sync.compare._decide`): geometry within the tolerance
    is the same, and an edit made in ActiveLabel counts however small.

    Args:
        entry: The link entry of the image.
        local: The labels of the image in the project now.

    Returns:
        True when the image would be sent by a push.
    """
    base = links.base_labels(entry)
    if base is not None:
        changed = not links.same_labels(local, base)
    else:  # an older link keeps only the hash: compare exactly
        changed = links.label_hash(local) != entry.get("base")
    return changed or links.edited_here(entry, local)


def unsent_images(project_dir: Path, tool: str) -> list[str] | None:
    """Ids of the linked images whose labels changed here since the last synchronization.

    Nothing is read from the tool: the labels of the project are compared with the ones the link stored.
    Images removed on both sides at the last synchronization are left out.

    Args:
        project_dir: Folder of the project.
        tool: Name of the tool (``cvat``).

    Returns:
        The image ids in the order of the link, or None when the project is not linked to the tool.
    """
    link = links.get_link(project_dir, tool)
    if link is None:
        return None
    annotations = load_annotations_readonly(project_dir)
    local = annotations.images if annotations else {}
    return [
        image_id
        for image_id, entry in (link.get("items") or {}).items()
        if isinstance(entry, dict)
        and not entry.get("removed")
        and _changed_here(entry, local.get(image_id, []))
    ]
