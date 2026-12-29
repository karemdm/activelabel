"""Classes per image from a CSV of a classification project: ``filename,class`` (#3520).

A header row; one column names the image (``image``, ``file``, ``filename`` or ``path``, else the first
column) and one is the class (``class`` or ``label``). The delimiter is a comma, a semicolon or a tab. A class
that is a number (``0``, ``1``) is the name of the class, as written. A row with no class is skipped and
reported (``invalid_annotation``); a file with no class column is reported as ``invalid_file``.
"""

from __future__ import annotations

import csv
import io
from pathlib import Path

from activelabel.annotations.context import ParseContext
from activelabel.annotations.regression import delimiter_of, image_key
from activelabel.labels.model import Label

CLASS_COLUMNS = ("class", "label")


def _parse_rows(ctx: ParseContext, text: str) -> None:
    """Label the images of the rows of a CSV text.

    Args:
        ctx: parse context; receives the classes, one label per image and the problems.
        text: the whole file.

    Raises:
        ValueError: the file is empty or has no class column.
    """
    reader = csv.reader(io.StringIO(text), delimiter=delimiter_of(text))
    rows = [r for r in reader if any(c.strip() for c in r)]
    if not rows:
        raise ValueError("the file is empty")
    header = [c.strip() for c in rows[0]]
    column = next((i for i, h in enumerate(header) if h.lower() in CLASS_COLUMNS), None)
    if column is None:
        raise ValueError("no class column (name it class or label)")
    image = header.index(image_key(header) or header[0])
    if image == column:
        raise ValueError("no image column")
    for row in rows[1:]:
        name = row[image].strip() if image < len(row) else ""
        cls = row[column].strip() if column < len(row) else ""
        if not name or not cls or len(row) > len(header):
            ctx.problem("invalid_annotation", name or "(row without an image)")
            continue
        rec = ctx.match(name)
        if rec is not None and ctx.claim(rec, name):
            ctx.add_label(rec, Label(cls))


def parse_class_csv(ctx: ParseContext, files: list[Path]) -> None:
    """Read the CSV files of a classification project into ``ctx``.

    Args:
        ctx: parse context; receives the classes (first seen first), one label per image, the names of the
            files read and the problems.
        files: staged files; only ``.csv`` files are read, and one that cannot be read is reported as
            ``invalid_file``.
    """
    for path in files:
        if path.suffix.lower() != ".csv":
            continue
        try:
            _parse_rows(ctx, path.read_text(encoding="utf-8-sig"))
        except (OSError, ValueError, csv.Error) as exc:
            ctx.problem("invalid_file", f"{path.name}: {exc}")
            continue
        ctx.files.append(path.name)
