"""The CSV manifest of a regression export (#962): one row per image, its part and the value of each target.

Columns: ``image`` (the path of the image inside ``images/<split>/``), ``split`` (``train``, ``val``, ``test``
or ``fold_<n>``) and one column per target. An empty cell is "no value for this target". The file is the
regression CSV the importer reads (:mod:`activelabel.annotations.regression`), which ignores ``split``.
"""

from __future__ import annotations

import csv
import io
from collections.abc import Iterable

from activelabel.labels.model import Label

#: Name of the manifest file at the root of the zip.
MANIFEST_NAME = "manifest.csv"


def _values(labels: list[Label]) -> dict[str, float]:
    """The value of each target of one image (the first one when a target has several).

    Args:
        labels: the labels of the image in the version.

    Returns:
        Target name to number.
    """
    values: dict[str, float] = {}
    for lb in labels:
        if lb.value is not None:
            values.setdefault(lb.label, lb.value)
    return values


def manifest_csv(rows: Iterable[tuple[str, str, list[Label]]], targets: list[str]) -> str:
    """The text of the manifest.

    Args:
        rows: ``(image name, split, labels)`` per image, in the order they are written.
        targets: the targets of the version, in column order.

    Returns:
        CSV text with a header row and one line per image; numbers are written as Python reads them back.
    """
    out = io.StringIO()
    writer = csv.writer(out, lineterminator="\n")
    writer.writerow(["image", "split", *targets])
    for name, split, labels in rows:
        values = _values(labels)
        writer.writerow([name, split, *(repr(values[t]) if t in values else "" for t in targets)])
    return out.getvalue()
