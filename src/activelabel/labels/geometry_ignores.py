"""Ignored geometry findings: "Ignore this" on the strip of the annotator (#4079), kept in ``marks.json``.

As in Continuous Learning (``data/media/geometry_ignores.py``): ignoring is not a label. It never changes
what a model learns or measures; it only hides one finding of the geometry checks
(``labels.geometry_checks``) about one object of one image, on the strip and in the count of the queue, until
the person takes it back. An object of the annotator has no id, so an ignore names the finding by its kind and
the object as it was (its class, box, outlines and holes): once the object changes, its findings show again.
The ignores are the part ``geometry_ignored`` of ``marks.json``::

    {"geometry_ignored": {"<image id>": [{"kind": "<kind>", "shape": [class, box, outlines, holes],
                                          "at": "<time>"}]}}
"""

from __future__ import annotations

from collections.abc import Sequence
from pathlib import Path
from typing import Any

from activelabel.core.storage import now, read_json
from activelabel.labels.marks import marks_path, save_part
from activelabel.labels.model import Label, annotations_lock

PART = "geometry_ignored"
KINDS = ("tiny", "duplicate", "inside", "self_intersection", "islands")  # as ``geometry_checks.js``
DIGITS = 6  # the coordinates are stored with six decimals: a shape compares at that precision
MAX_PER_IMAGE = 200  # ignores one image keeps; the oldest go first

Ignore = dict[str, Any]


def rounded(value: Any) -> Any:
    """A shape with its numbers at the stored precision, as the annotator compares it.

    Args:
        value: A number, or lists of them (or None, or the class).

    Returns:
        The same value, numbers rounded to ``DIGITS`` decimals and tuples made lists.
    """
    if isinstance(value, bool) or value is None or isinstance(value, str):
        return value
    if isinstance(value, (int, float)):
        return round(float(value), DIGITS)
    if isinstance(value, (list, tuple)):
        return [rounded(v) for v in value]
    return value


def shape_of(label: Label) -> list[Any]:
    """What names an object in an ignore: its class, box, outlines and holes.

    Args:
        label: The object.

    Returns:
        ``[class, box, outlines, holes]``, rounded (:func:`rounded`); an empty part is None, as the annotator
        sends it (``geometry_strip.js`` ``shapeOf``).
    """
    return rounded([label.label, label.bbox or None, label.polygons or None, label.holes or None])


def _valid(entry: object) -> bool:
    """Whether a stored ignore can be read.

    Args:
        entry: One stored ignore.

    Returns:
        True for ``{kind, shape, at}`` with a known kind and a shape of four parts.
    """
    if not isinstance(entry, dict) or entry.get("kind") not in KINDS:
        return False
    shape = entry.get("shape")
    return isinstance(shape, list) and len(shape) == 4 and "at" in entry


def load_ignored(project_dir: Path) -> dict[str, list[Ignore]]:
    """Every ignored geometry finding of a project.

    Args:
        project_dir: Folder of the project.

    Returns:
        ``{image id: [{kind, shape, at}]}``; empty without the file.
    """
    data = read_json(marks_path(project_dir), {})
    found = data.get(PART) if isinstance(data, dict) else None
    if not isinstance(found, dict):
        return {}
    kept: dict[str, list[Ignore]] = {}
    for image, entries in found.items():
        if not isinstance(entries, list):
            continue
        good = [
            {"kind": e["kind"], "shape": rounded(e["shape"]), "at": str(e["at"])}
            for e in entries
            if _valid(e)
        ]
        if good:
            kept[str(image)] = good
    return kept


def set_ignored(project_dir: Path, image_id: str, kind: str, shape: Sequence[Any], on: bool) -> list[Ignore]:
    """Ignore one finding of an image, or take the ignore back (the Undo of the strip).

    Args:
        project_dir: Folder of the project.
        image_id: The image (the caller keeps only the images of the project).
        kind: The kind of the finding (one of ``KINDS``).
        shape: The object as the annotator has it: ``[class, box, outlines, holes]``.
        on: True to ignore it, False to take the ignore back.

    Returns:
        The ignores of the image now.
    """
    sign = rounded(list(shape))
    with annotations_lock(project_dir):
        found = load_ignored(project_dir)
        entries = [e for e in found.get(image_id, []) if not (e["kind"] == kind and e["shape"] == sign)]
        if on:
            entries.append({"kind": kind, "shape": sign, "at": now()})
        entries = entries[-MAX_PER_IMAGE:]
        if entries:
            found[image_id] = entries
        else:
            found.pop(image_id, None)
        save_part(project_dir, PART, found)
        return entries


def is_ignored(entries: Sequence[Ignore], kind: str, label: Label) -> bool:
    """Whether a finding about an object is ignored.

    Args:
        entries: The ignores of the image (:func:`load_ignored`).
        kind: The kind of the finding.
        label: The object it is about.

    Returns:
        True when an ignore names this kind and the object as it is.
    """
    if not entries:
        return False
    shape = shape_of(label)
    return any(e["kind"] == kind and e["shape"] == shape for e in entries)
