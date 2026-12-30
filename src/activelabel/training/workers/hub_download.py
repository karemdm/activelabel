"""Downloads of pretrained weights that go on after a stop (#3437).

``torch.hub`` (torchvision weights, ``load_state_dict_from_url``) writes a download into a new partial file
beside the target each time, so a download cut short (a cancel, a lost connection, a stop of the app) starts
from zero, and with the target in the job's temporary folder (``training/tmp``) the partial file is deleted
with it. :func:`install` replaces ``torch.hub.download_url_to_file`` with :func:`download`: the bytes go to
``<name>.part`` in the folder named by :data:`FOLDER_VAR` (outside ``training/tmp``; the weights cache itself
when the job downloads into it), and the next download asks the server only for the rest (an HTTP range),
or for the whole file again when the server does not answer ranges. The file is checked against the hash
``torch.hub`` knows (the start of its SHA-256) and only then moved to the target, so the target is never a
cut file; a part that does not match is deleted and downloaded once more from the start.

Standalone like the workers: only the standard library (the worker hands in ``torch.hub``).
"""

from __future__ import annotations

import hashlib
import os
import shutil
import sys
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

#: Environment variable with the folder of the partial downloads (set by the app; none: torch.hub as it is).
FOLDER_VAR = "ACTIVELABEL_DOWNLOADS"
CHUNK = 1 << 20  # bytes read at a time
RANGE_NOT_SATISFIABLE = 416  # the part already holds the whole file


def install(hub: Any) -> bool:
    """Make ``torch.hub`` download through :func:`download` when the app named the folder of the parts.

    Args:
        hub: The ``torch.hub`` module (its ``download_url_to_file`` is replaced; its ``tqdm`` draws the bar).

    Returns:
        True when it was replaced.
    """
    folder = os.environ.get(FOLDER_VAR, "")
    if not folder:
        return False
    hub.download_url_to_file = Downloader(Path(folder), getattr(hub, "tqdm", None))
    return True


class Downloader:
    """Stands for ``torch.hub.download_url_to_file``, with the parts kept in one folder."""

    def __init__(self, folder: Path, bar: Any = None) -> None:
        """Keep where the parts go and what draws the progress.

        Args:
            folder: Folder of the ``.part`` files.
            bar: A ``tqdm``-like class (None: no progress is drawn).
        """
        self.folder = folder
        self.bar = bar

    def __call__(self, url: str, dst: str, hash_prefix: str | None = None, progress: bool = True) -> None:
        """Download ``url`` into ``dst`` (the arguments of ``torch.hub.download_url_to_file``).

        Args:
            url: Where the file is.
            dst: Where it goes.
            hash_prefix: The start of its SHA-256, when known.
            progress: Draw a progress bar on stderr.
        """
        download(url, Path(dst), self.folder, hash_prefix, self.bar if progress else None)


def download(url: str, dst: Path, folder: Path, hash_prefix: str | None = None, bar: Any = None) -> None:
    """Download a file, going on from the part an earlier download left; checked, then moved into place.

    Args:
        url: Where the file is.
        dst: Where it goes.
        folder: Folder of the ``.part`` files.
        hash_prefix: The start of its SHA-256, when known (``torch.hub`` takes it from the file name).
        bar: A ``tqdm``-like class that draws the progress (None: nothing is drawn).

    Raises:
        RuntimeError: The file does not match ``hash_prefix`` (the part is deleted).
    """
    folder.mkdir(parents=True, exist_ok=True)
    part = folder / f"{dst.name}.part"
    resumed = part.is_file() and part.stat().st_size > 0
    fetch(url, part, bar)
    if hash_prefix and not sha256(part).startswith(hash_prefix) and resumed:
        part.unlink()  # a part of another file, or damaged: once more from the start
        fetch(url, part, bar)
    digest = sha256(part) if hash_prefix else ""
    if not digest.startswith(hash_prefix or ""):
        part.unlink()
        raise RuntimeError(f'invalid hash value (expected "{hash_prefix}", got "{digest}")')
    move(part, dst)


def fetch(url: str, part: Path, bar: Any = None) -> None:
    """Write the file into ``part``, asking only for the bytes after those it holds.

    A server that answers the range (``206``) has the rest appended; one that sends the whole file (``200``)
    has it written from the start; one that says the range is past the end (``416``) leaves the part as it is.

    Args:
        url: Where the file is.
        part: The ``.part`` file.
        bar: A ``tqdm``-like class that draws the progress (None: nothing is drawn).
    """
    start = part.stat().st_size if part.is_file() else 0
    headers = {"User-Agent": "torch.hub", **({"Range": f"bytes={start}-"} if start else {})}
    request = urllib.request.Request(url, headers=headers)  # noqa: S310 - the weight URLs of torch.hub
    try:
        answer = urllib.request.urlopen(request, timeout=60)  # noqa: S310
    except urllib.error.HTTPError as error:
        if start and error.code == RANGE_NOT_SATISFIABLE:
            return
        raise
    with answer:
        appended = bool(start) and getattr(answer, "status", None) == 206
        size = int(answer.headers.get("Content-Length") or 0)
        done = start if appended else 0
        shown = None
        if bar is not None:
            shown = bar(total=done + size or None, initial=done, unit="B", unit_scale=True, file=sys.stderr)
        with part.open("ab" if appended else "wb") as out:
            while chunk := answer.read(CHUNK):
                out.write(chunk)
                if shown is not None:
                    shown.update(len(chunk))
        if shown is not None:
            shown.close()


def sha256(path: Path) -> str:
    """The SHA-256 of a file, read in chunks.

    Args:
        path: The file.

    Returns:
        Its hex digest.
    """
    digest = hashlib.sha256()
    with path.open("rb") as source:
        while chunk := source.read(CHUNK):
            digest.update(chunk)
    return digest.hexdigest()


def move(part: Path, dst: Path) -> None:
    """Put a checked part in place in one step (copied beside the target first when it is on another drive).

    Args:
        part: The checked ``.part`` file (gone afterwards).
        dst: The target.
    """
    dst.parent.mkdir(parents=True, exist_ok=True)
    try:
        os.replace(part, dst)
    except OSError:
        beside = dst.with_name(f"{dst.name}.part")
        shutil.copyfile(part, beside)
        os.replace(beside, dst)
        part.unlink()
