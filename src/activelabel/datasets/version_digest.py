"""What the lists read of a version file, saved beside it: a start of the server does not parse it again.

A version of 20 thousand images is a file of about 16 MB, most of it the copy of its labels. The list of
versions, its ``stale`` counts and the leak check need everything but those labels, plus one hash of the
labels per image. Parsing the file and hashing 20 thousand labels took seconds per version at each start of
the server (#3140). The digest (``datasets/digest/v<N>.json``: the version without its labels, and the hashes)
is written the first time and read afterwards while the version file keeps its stamp; a version file written
again (a note edited) makes it again.
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from activelabel.core.storage import DamagedFile, cached_read, file_stamp, read_json, write_json

#: Folder of ``datasets/`` with the digest of each version.
DIGEST_DIR = "digest"


@dataclass(frozen=True)
class Digest:
    """A version file without its labels.

    Attributes:
        data: the stored version without ``labels`` (shared: do not change it).
        hashes: image id -> hash of its frozen labels (images without labels left out).
    """

    data: dict[str, Any]
    hashes: dict[str, bytes]


def label_hash(items: list[dict[str, Any]] | None) -> bytes:
    """Hash of the labels of one image.

    Args:
        items: The labels of the image as dicts, or None.

    Returns:
        The SHA-256 of the labels, or empty bytes for an image without labels.
    """
    if not items:
        return b""
    return hashlib.sha256(json.dumps(items, sort_keys=True, separators=(",", ":")).encode("utf-8")).digest()


def digest_path(path: Path) -> Path:
    """File of the digest of a version.

    Args:
        path: the version file (``datasets/v<N>.json``).

    Returns:
        ``datasets/digest/v<N>.json``.
    """
    return path.parent / DIGEST_DIR / path.name


def _saved(path: Path, stamp: list[int]) -> Digest | None:
    """The saved digest of a version, when it was made from the file as it is now.

    Args:
        path: the version file.
        stamp: ``[mtime_ns, size]`` of the version file now.

    Returns:
        The digest, or None when there is none, it is damaged or the version file changed since.
    """
    try:
        saved = read_json(digest_path(path))
    except DamagedFile:
        return None
    if not (isinstance(saved, dict) and saved.get("stamp") == stamp and isinstance(saved.get("data"), dict)):
        return None
    return Digest(saved["data"], {i: bytes.fromhex(h) for i, h in (saved.get("hashes") or {}).items()})


def _digest_of(path: Path) -> Digest | None:
    """The digest of a version: the saved one, or one made from the file and saved (see the module).

    Args:
        path: the version file.

    Returns:
        The digest, or None when the file is gone or empty.
    """
    stamp = file_stamp(path)  # before reading: a write meanwhile changes it, the next reader makes it again
    if stamp is None:
        return None
    found = _saved(path, list(stamp))
    if found is not None:
        return found
    data = read_json(path)
    if not data:
        return None
    labels = data.pop("labels", None) or {}
    hashes = {i: h for i, items in labels.items() if (h := label_hash(items))}
    try:
        write_json(
            digest_path(path),
            {"stamp": list(stamp), "data": data, "hashes": {i: h.hex() for i, h in hashes.items()}},
            indent=None,
        )
    except OSError:  # a read-only or full disk: the digest is made again next time
        pass
    return Digest(data, hashes)


def read_digest(path: Path) -> Digest | None:
    """The digest of a version, kept in memory while the version file does not change.

    Args:
        path: the version file.

    Returns:
        The digest (shared: do not change it), or None when the file is gone or empty.
    """
    return cached_read(path, _digest_of)


def forget_digest(path: Path) -> None:
    """Remove the digest of a deleted version.

    Args:
        path: the version file.
    """
    digest_path(path).unlink(missing_ok=True)
