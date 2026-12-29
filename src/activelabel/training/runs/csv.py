"""CSV export of the runs table and of the metrics of one run (opens in Excel in pt-BR and en).

Portuguese gets ``;`` as the separator and a decimal comma, English ``,`` and a decimal point; both are
UTF-8 with a byte order mark, so the accents show. Column titles are the interface texts
``export.runs.<column>`` of the language.
"""

from __future__ import annotations

import csv
import io
from datetime import datetime
from typing import Any

from activelabel.i18n import translate

BOM = "\ufeff"
#: Columns of the runs table, in order (the title of each is ``export.runs.<column>``).
RUN_COLUMNS = (
    "number",
    "name",
    "tags",
    "note",
    "status",
    "created",
    "started",
    "finished",
    "duration",
    "model",
    "start",
    "mode",
    "dataset",
    "fingerprint",
    "fold",
    "metric",
    "val",
    "test",
    "device",
)
_FORMULA_STARTS = ("=", "+", "-", "@", "\t", "\r")


def _cell(value: Any, lang: str) -> str:
    """One value as the text of a CSV cell.

    Text that a spreadsheet would read as a formula gets a leading apostrophe; a number uses the decimal
    separator of the language; a list is joined with commas.

    Args:
        value: the value (``None`` is an empty cell).
        lang: ``pt`` or ``en``.

    Returns:
        The text of the cell.
    """
    if value is None:
        return ""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, float):
        text = repr(value)
        return text.replace(".", ",") if lang == "pt" else text
    if isinstance(value, list):
        return _cell(", ".join(str(v) for v in value), lang)
    text = str(value)
    return "'" + text if text.startswith(_FORMULA_STARTS) else text


def write_rows(rows: list[list[Any]], lang: str) -> bytes:
    """Rows as a CSV file for the language.

    Args:
        rows: the header row and the data rows.
        lang: ``pt`` (``;``) or anything else (``,``).

    Returns:
        UTF-8 bytes with a byte order mark and CRLF line ends.
    """
    out = io.StringIO()
    writer = csv.writer(out, delimiter=";" if lang == "pt" else ",", lineterminator="\r\n")
    writer.writerows([[_cell(v, lang) for v in row] for row in rows])
    return (BOM + out.getvalue()).encode("utf-8")


def _seconds(start: Any, end: Any) -> float | None:
    """Seconds between two ISO 8601 times.

    Args:
        start: the first time.
        end: the second time.

    Returns:
        The difference, or ``None`` when one is missing or unreadable.
    """
    try:
        return (datetime.fromisoformat(str(end)) - datetime.fromisoformat(str(start))).total_seconds()
    except ValueError:
        return None


def _duration(run: dict[str, Any]) -> float | None:
    """Seconds a run trained: the last part plus what it trained before it was resumed.

    Args:
        run: the run as the API lists it.

    Returns:
        The seconds, or ``None`` when the run has no start or end.
    """
    last = _seconds(run.get("started"), run.get("finished"))
    return None if last is None else last + int(run.get("trained_before_ms") or 0) / 1000


def run_row(run: dict[str, Any], results: dict[str, Any] | None) -> list[Any]:
    """The cells of one run, in the order of :data:`RUN_COLUMNS`.

    Args:
        run: the run as the API lists it (``run.json`` and the main fields of its configuration).
        results: its ``results.json``, or ``None`` before it finished.

    Returns:
        One value per column; the final metric of the validation and test parts is empty when missing.
    """
    results = results or {}
    metric = results.get("metric") or run.get("metric")
    scores = {part: (results.get(part) or {}).get(metric) for part in ("val", "test")}
    values = {
        **run,
        "duration": _duration(run),
        "fingerprint": run.get("dataset_fingerprint"),
        "metric": metric,
        "device": run.get("device_choice"),
        **{
            k: v if isinstance(v, int | float) and not isinstance(v, bool) else None
            for k, v in scores.items()
        },
    }
    return [values.get(column) for column in RUN_COLUMNS]


def runs_csv(rows: list[list[Any]], lang: str) -> bytes:
    """The runs table as a CSV file.

    Args:
        rows: the result of :func:`run_row` for each run.
        lang: ``pt`` or ``en`` (the column titles, the separator and the decimal mark).

    Returns:
        The file content.
    """
    header = [translate(f"export.runs.{column}", lang) for column in RUN_COLUMNS]
    return write_rows([header, *rows], lang)


def _flat(line: dict[str, Any], prefix: str = "") -> dict[str, Any]:
    """The numbers and texts of a metrics line, nested dicts named ``a.b``; lists are left out.

    Args:
        line: one line of ``metrics.jsonl``.
        prefix: the name of the parent, with a dot.

    Returns:
        A flat dict.
    """
    out: dict[str, Any] = {}
    for key, value in line.items():
        if isinstance(value, dict):
            out.update(_flat(value, f"{prefix}{key}."))
        elif not isinstance(value, list):
            out[f"{prefix}{key}"] = value
    return out


def metrics_csv(lines: list[dict[str, Any]], lang: str) -> bytes:
    """The ``metrics.jsonl`` of a run as a CSV file: one row per epoch, one column per value.

    Args:
        lines: the lines of ``metrics.jsonl``.
        lang: ``pt`` or ``en`` (the separator and the decimal mark; the columns keep the names of the file).

    Returns:
        The file content (only the byte order mark when the run has no lines).
    """
    flat = [_flat(line) for line in lines]
    columns = list(dict.fromkeys(key for line in flat for key in line))
    return write_rows([columns, *[[line.get(c) for c in columns] for line in flat]] if columns else [], lang)
