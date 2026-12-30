"""Licenses a person must accept before a training package is installed or used (docs/TRAINING.md).

Ultralytics (the YOLO models) is licensed AGPL-3.0, which asks more of the people who distribute or offer a
service built on it than the other training packages do. ActiveLabel therefore installs it, and trains with
it, only after the person accepted that license. The acceptance (the license id, its name and the date) is
kept in the workspace settings, ``<workspace>/settings.json``, under ``licences``.
"""

from __future__ import annotations

import re
from collections.abc import Iterable
from dataclasses import dataclass
from functools import partial
from pathlib import Path
from typing import Any

from activelabel.core.errors import CodedError
from activelabel.core.storage import now, read_json_object, update_json_object
from activelabel.training.catalog.types import ModelSpec

SETTINGS_FILE = "settings.json"


@dataclass(frozen=True)
class Licence:
    """A license that needs an explicit acceptance.

    Attributes:
        id: stable identifier (also the family that needs it).
        name: license name (SPDX).
        package: the distribution it covers.
        url: where its text is.
    """

    id: str
    name: str
    package: str
    url: str


LICENCES: dict[str, Licence] = {
    "ultralytics": Licence(
        "ultralytics", "AGPL-3.0", "ultralytics", "https://www.gnu.org/licenses/agpl-3.0.html"
    ),
}


class LicenceNotAccepted(CodedError):
    """A package or model needs a license the person has not accepted yet (code ``licence_not_accepted``)."""

    def __init__(self, licence: Licence) -> None:
        """Build the error for a license.

        Args:
            licence: the license that is missing.
        """
        super().__init__(
            "licence_not_accepted",
            f"{licence.package} is licensed {licence.name}: accept the license before installing or "
            "training with it.",
            licence=licence.id,
            name=licence.name,
        )


def licence_of_model(model: ModelSpec) -> Licence | None:
    """The license a model needs accepted.

    Args:
        model: catalog entry.

    Returns:
        The license of its family, or ``None`` when the family needs none.
    """
    return LICENCES.get(model.family)


def licences_of_packages(packages: Iterable[str]) -> list[Licence]:
    """The licenses the given requirements need accepted.

    Args:
        packages: pip requirements (``ultralytics``, ``timm``...).

    Returns:
        One license per requirement that has one, without repeats.
    """
    by_package = {lic.package: lic for lic in LICENCES.values()}
    found: dict[str, Licence] = {}
    for requirement in packages:
        match = re.match(r"\s*([A-Za-z0-9][A-Za-z0-9._-]*)", requirement)
        name = re.sub(r"[-_.]+", "-", match.group(1)).lower() if match else ""
        if name in by_package:
            found[name] = by_package[name]
    return list(found.values())


def _with_acceptance(licence: Licence, date: str, data: dict[str, Any]) -> dict[str, Any] | None:
    """The settings with the acceptance of a license added (for :func:`update_json_object`).

    Args:
        licence: The license accepted.
        date: The date of the acceptance.
        data: The settings as they are.

    Returns:
        The new settings, or ``None`` when the license was accepted before (its first date is kept).
    """
    entries = dict(data.get("licences") or {})
    entry = entries.get(licence.id)
    if isinstance(entry, dict) and entry.get("accepted_at"):
        return None
    entries[licence.id] = {"accepted_at": date, "name": licence.name}
    return {**data, "licences": entries}


def _without_acceptance(licence_id: str, removed: list[str], data: dict[str, Any]) -> dict[str, Any] | None:
    """The settings without the acceptance of a license (for :func:`update_json_object`).

    Args:
        licence_id: The license taken back.
        removed: Gets ``licence_id`` appended when there was an acceptance to take back.
        data: The settings as they are.

    Returns:
        The new settings, or ``None`` when the license was not accepted.
    """
    entries = dict(data.get("licences") or {})
    if entries.pop(licence_id, None) is None:
        return None
    removed.append(licence_id)
    return {**data, "licences": entries}


class LicenceStore:
    """The license acceptances of a workspace."""

    def __init__(self, workspace: Path | str) -> None:
        """Locate the settings of a workspace; nothing is written yet.

        Args:
            workspace: folder of the app's data.
        """
        self.path = Path(workspace) / SETTINGS_FILE

    def _read(self) -> dict[str, Any]:
        """The whole settings file.

        Returns:
            The settings (empty when there is no file or it is not a mapping).
        """
        return read_json_object(self.path)

    def accepted_at(self, licence_id: str) -> str | None:
        """When a license was accepted.

        Args:
            licence_id: a key of :data:`LICENCES`.

        Returns:
            The ISO date of the acceptance, or ``None`` when it was not accepted.
        """
        entry = (self._read().get("licences") or {}).get(licence_id)
        return str(entry["accepted_at"]) if isinstance(entry, dict) and entry.get("accepted_at") else None

    def is_accepted(self, licence_id: str) -> bool:
        """Whether a license was accepted.

        Args:
            licence_id: a key of :data:`LICENCES`.

        Returns:
            ``True`` when the settings hold its acceptance.
        """
        return self.accepted_at(licence_id) is not None

    def accept(self, licence_id: str) -> str:
        """Record the acceptance of a license (the first date is kept when it was accepted before).

        Args:
            licence_id: a key of :data:`LICENCES`.

        Returns:
            The date of the acceptance.

        Raises:
            KeyError: unknown license.
        """
        licence = LICENCES[licence_id]
        date = now()
        data = update_json_object(self.path, partial(_with_acceptance, licence, date))
        return str(data["licences"][licence_id]["accepted_at"])

    def revoke(self, licence_id: str) -> bool:
        """Take back the acceptance of a license (the package asks for it again before its next use).

        Args:
            licence_id: a key of :data:`LICENCES`.

        Returns:
            ``True`` when it was accepted and is not any more, ``False`` when there was nothing to take back.

        Raises:
            KeyError: unknown license.
        """
        if licence_id not in LICENCES:
            raise KeyError(licence_id)
        removed: list[str] = []
        update_json_object(self.path, partial(_without_acceptance, licence_id, removed))
        return bool(removed)

    def require(self, licences: Iterable[Licence]) -> None:
        """Check that every license was accepted.

        Args:
            licences: the licenses a use needs.

        Raises:
            LicenceNotAccepted: the first license that was not accepted.
        """
        for licence in licences:
            if not self.is_accepted(licence.id):
                raise LicenceNotAccepted(licence)

    def status(self) -> list[dict[str, Any]]:
        """Every license with its state, for the API.

        Returns:
            ``{id, name, package, url, accepted, accepted_at}`` per license.
        """
        return [
            {
                "id": lic.id,
                "name": lic.name,
                "package": lic.package,
                "url": lic.url,
                "accepted": self.is_accepted(lic.id),
                "accepted_at": self.accepted_at(lic.id),
            }
            for lic in LICENCES.values()
        ]
