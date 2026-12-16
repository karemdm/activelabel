"""Where an imported project came from: ``<project>/origin.json``, written by the import, read by the sync."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any

from activelabel.core.storage import now, read_json

ORIGIN_FILE = "origin.json"


@dataclass
class Origin:
    """Where a project came from (``<project>/origin.json``)."""

    tool: str
    url: str
    remote_id: str
    kind: str
    name: str

    def as_dict(self) -> dict[str, Any]:
        """JSON-ready form, with the import time.

        Returns:
            The fields of the origin plus ``imported_at``.
        """
        return {**self.__dict__, "imported_at": now()}


def read_origin(project_dir: Path) -> dict[str, Any] | None:
    """Origin of an imported project (None for projects created here).

    Args:
        project_dir: Folder of the project.

    Returns:
        The content of its ``origin.json``, or None when it has none.
    """
    data = read_json(project_dir / ORIGIN_FILE)
    return data if isinstance(data, dict) else None
