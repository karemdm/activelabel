"""Import the package of a model (see :mod:`activelabel.training.models.package`) into a project (#889).

Nothing is added until every check has passed: the zip holds only the files of a package (no folders, links
or other names), the card names a model of the catalogue, the SHA-256 of the weights and of each export match
their files, the weights ask for nothing but tensors and network layers
(:mod:`activelabel.core.checkpoint_scan`), the kind of task fits the project and every class of the model is a
class of the project. The model is then created with ``source: "imported"``; where it came from (run, data
split version, fingerprint) stays on the card as ``origin``, read-only, because those numbers mean nothing
in this project.
"""

from __future__ import annotations

import json
import shutil
import stat
import zipfile
from pathlib import Path
from typing import Any

from activelabel.core.checkpoint_scan import check_weights
from activelabel.core.errors import CodedError
from activelabel.core.storage import RUN_CONFIG_FILE, file_sha256
from activelabel.labels.tasks import Task
from activelabel.training.catalog.registry import get_model
from activelabel.training.models.package import (
    CARD_FILE,
    EXTRA_FILES,
    LOCAL_FIELDS,
    PACKAGE_FORMAT,
    README_FILE,
)
from activelabel.training.models.store import EXPORT_FILES, WEIGHTS, ModelStore
from activelabel.training.runs.spec import KIND_TASK

#: Names a package may hold; anything else is refused.
ALLOWED = frozenset({CARD_FILE, README_FILE, *EXTRA_FILES, WEIGHTS, *EXPORT_FILES.values()})
#: The type of project that keeps each kind of task of a model.
KINDS = {**KIND_TASK, "classification": Task.CLASSIFICATION, "regression": Task.REGRESSION}
#: Most bytes of ``model.json`` that are read.
MAX_CARD_BYTES = 5 * 1024 * 1024
#: Fields of the card that name things of the project it came from (kept under ``origin``).
ORIGIN_FIELDS = ("run", "child", "dataset", "dataset_fingerprint", "fold", "mode", "created")
CHUNK = 1024 * 1024
NOT_A_PACKAGE = "This zip is not a model package."


class PackageImportError(CodedError):
    """A readable reason why a model package cannot be imported (with a code, see ``CodedError``)."""


def _read_card(archive: zipfile.ZipFile) -> dict[str, Any]:
    """The card of the package, checked for its layout version.

    Args:
        archive: the zip.

    Returns:
        The card.

    Raises:
        PackageImportError: ``package_not_a_model`` (no readable card, weights or configuration) or
            ``package_newer`` (a layout this code does not know).
    """
    names = {info.filename for info in archive.infolist()}
    if (
        not {CARD_FILE, WEIGHTS, RUN_CONFIG_FILE} <= names
        or archive.getinfo(CARD_FILE).file_size > MAX_CARD_BYTES
    ):
        raise PackageImportError("package_not_a_model", NOT_A_PACKAGE)
    try:
        card = json.loads(archive.read(CARD_FILE))
        version = (card.get("package") or {}).get("format_version")
    except (ValueError, TypeError, AttributeError):
        raise PackageImportError("package_not_a_model", NOT_A_PACKAGE) from None
    if not isinstance(version, int) or isinstance(version, bool):
        raise PackageImportError("package_not_a_model", NOT_A_PACKAGE)
    if version > PACKAGE_FORMAT:
        raise PackageImportError(
            "package_newer",
            f"This package was made by a newer version of ActiveLabel (format {version}).",
            version=version,
            supported=PACKAGE_FORMAT,
        )
    return dict(card)


def _check_members(archive: zipfile.ZipFile, free_bytes: int) -> None:
    """Refuse a zip whose members are not plain package files, or that will not fit on the disk.

    Args:
        archive: the zip.
        free_bytes: free space of the disk it is unpacked to.

    Raises:
        PackageImportError: ``package_path_unsafe`` (a name that is not a package file, a folder or a link)
            or ``not_enough_disk``.
    """
    total = 0
    for info in archive.infolist():
        link = stat.S_ISLNK(info.external_attr >> 16)
        if info.filename not in ALLOWED or info.is_dir() or link:
            raise PackageImportError(
                "package_path_unsafe",
                f"Unexpected file in the package: {info.filename[:100]}",
                name=info.filename[:100],
            )
        total += info.file_size
    if total > free_bytes:
        raise PackageImportError(
            "not_enough_disk",
            "There is not enough free disk space to unpack this package.",
            needed_mb=total // 1024**2,
            free_mb=max(free_bytes, 0) // 1024**2,
        )


def check_fits(card: dict[str, Any], task: Task, classes: list[str]) -> None:
    """Check that the model fits the project: a catalogue model, its kind of task, and its classes.

    Args:
        card: the card of the package.
        task: the type of the project.
        classes: the project's classes.

    Raises:
        PackageImportError: ``package_model_unknown``, ``package_wrong_task`` (``kind`` and ``project`` are
            the model's kind and the project's type) or ``package_classes_mismatch`` (``missing``: the classes
            of the model the project lacks, ``classes``: all those of the model).
    """
    if get_model(str(card.get("model") or "")) is None:
        raise PackageImportError(
            "package_model_unknown",
            f"This ActiveLabel has no model called {card.get('model')}.",
            model=str(card.get("model")),
        )
    kind = str(card.get("task_kind") or "")
    if KINDS.get(kind) is not task:
        raise PackageImportError(
            "package_wrong_task",
            f"The model is for {kind} and this project is of type {task.value}.",
            kind=kind,
            project=task.value,
        )
    wanted = [str(c) for c in card.get("classes") or []]
    missing = [c for c in wanted if c not in set(classes)]
    if missing:
        raise PackageImportError(
            "package_classes_mismatch",
            f"The project has no class named {', '.join(missing)}: add them, or import into a project with "
            f"the classes of the model ({', '.join(wanted)}).",
            missing=missing,
            classes=wanted,
        )


def check_new(store: ModelStore, card: dict[str, Any]) -> None:
    """Refuse a package whose weights a model of the project already has.

    That is the same package imported again, or a model of this project sent back to it.

    Args:
        store: the models of the project.
        card: the card of the package (its ``sha256``).

    Raises:
        PackageImportError: ``package_already_here``, with the number ``n`` of that model.
    """
    digest = card.get("sha256")
    same = next((m["number"] for m in store.list() if digest and m.get("sha256") == digest), None)
    if same is not None:
        raise PackageImportError(
            "package_already_here", f"This project already has this model: m{same}.", n=same
        )


def _unpack(archive: zipfile.ZipFile, card: dict[str, Any], staged: Path) -> None:
    """Write the files of the package to a folder, checking their hashes.

    Args:
        archive: the zip.
        card: the card of the package (its ``sha256`` and ``exports.<format>.sha256``).
        staged: an empty folder.

    Raises:
        PackageImportError: ``package_hash_mismatch`` (``file``) when a weights or export file has no hash on
            the card or does not match it, or an export of the card is missing; ``model_weights_unsafe``
            (``file``, ``names``) when the weights ask to run code (#1658: the hash proves nothing, the
            person who made the package wrote it too).
    """
    for info in archive.infolist():
        if info.filename == CARD_FILE:
            continue
        with archive.open(info) as source, (staged / info.filename).open("wb") as out:
            shutil.copyfileobj(source, out, CHUNK)
    expected = {WEIGHTS: card.get("sha256")}
    for fmt, name in EXPORT_FILES.items():
        entry = (card.get("exports") or {}).get(fmt)
        if (staged / name).exists() or entry:
            expected[name] = (entry or {}).get("sha256")
    for name, digest in expected.items():
        if not (staged / name).exists() or not digest or file_sha256(staged / name) != digest:
            raise PackageImportError(
                "package_hash_mismatch",
                f"{name} does not match its SHA-256: the package is damaged or was changed.",
                file=name,
            )
    try:
        check_weights(staged / WEIGHTS, WEIGHTS)
    except CodedError as error:
        raise PackageImportError(error.code, str(error), **error.params) from None


def _new_card(card: dict[str, Any], staged: Path, note: str) -> dict[str, Any]:
    """The card of the imported model.

    Args:
        card: the card of the package.
        staged: the folder with the unpacked files.
        note: free text (at most 500 characters are kept).

    Returns:
        The card: the model's own fields, ``source: "imported"``, no run, data version or fold here,
        and ``origin`` with the lineage (the one the package already carried, when it was imported before).
    """
    skip = {*LOCAL_FIELDS, *ORIGIN_FIELDS, "package", "origin", "source", "exports", "note"}
    packaged = card.get("package") or {}
    origin = card.get("origin") or {
        **{k: card.get(k) for k in ORIGIN_FIELDS},
        "packaged": packaged.get("created"),
        "activelabel_version": packaged.get("activelabel_version"),
        "sha256": card.get("sha256"),
    }
    exports = {
        fmt: {**entry, "status": "done"}
        for fmt, entry in (card.get("exports") or {}).items()
        if fmt in EXPORT_FILES and (staged / EXPORT_FILES[fmt]).exists()
    }
    return {
        **{k: v for k, v in card.items() if k not in skip},
        "source": "imported",
        "run": None,
        "note": str(note or "").strip()[:500],
        "origin": origin,
        "size": (staged / WEIGHTS).stat().st_size,
        "exports": exports,
    }


def import_package(
    store: ModelStore, source: Path, task: Task, classes: list[str], note: str = ""
) -> dict[str, Any]:
    """Add the model of a package as the next model of a project.

    Args:
        store: the models of the project.
        source: the package zip.
        task: the type of the project.
        classes: the project's classes.
        note: free text kept on the card.

    Returns:
        The card of the new model.

    Raises:
        PackageImportError: the zip is not a valid model package (``package_not_a_model``, ``package_newer``,
            ``package_path_unsafe``, ``not_enough_disk``, ``package_hash_mismatch``, ``model_weights_unsafe``)
            or the model does not fit the project (``package_model_unknown``, ``package_wrong_task``,
            ``package_classes_mismatch``) or is already in it (``package_already_here``).
    """
    store.dir.mkdir(parents=True, exist_ok=True)
    try:
        archive = zipfile.ZipFile(source)
    except (zipfile.BadZipFile, OSError):
        raise PackageImportError("package_not_a_model", NOT_A_PACKAGE) from None
    staged = store.dir / f".import-{source.stem}"
    shutil.rmtree(staged, ignore_errors=True)
    with archive:
        card = _read_card(archive)
        check_fits(card, task, classes)
        check_new(store, card)
        _check_members(archive, shutil.disk_usage(store.dir).free)
        staged.mkdir()
        try:
            _unpack(archive, card, staged)
            return store.add_imported(_new_card(card, staged, note), staged)
        finally:
            shutil.rmtree(staged, ignore_errors=True)
