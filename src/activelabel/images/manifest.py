"""The list of images of a project (``images.json``).

Images are stored by content: the id is a hash of the file (salted for video frames), so the same
image uploaded twice is detected. Excluding an image keeps its file (it can be restored); deleting it
removes the file.
"""

from __future__ import annotations

import contextlib
import hashlib
import os
import threading
import time
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from activelabel.core.constants import ACTIVE, EXCLUDED
from activelabel.core.errors import CodedError
from activelabel.core.locks import folder_lock_registry
from activelabel.core.safe_paths import inside
from activelabel.core.storage import RACY_NANOSECONDS, check_shape, damaged, file_stamp, read_json, write_json

_lock_for = folder_lock_registry()


MAX_CACHED = 6
MAX_ALIASES = 20  # other names kept per image (a repeated upload of the same file)
_PARSED_LOCK = threading.Lock()
# file -> (mtime, size), its JSON list and the index id -> item of that list (#902)
_PARSED: dict[Path, tuple[tuple[int, int], list[dict[str, Any]], dict[str, dict[str, Any]]]] = {}
# file -> (mtime, size) and the records built from it, shared by the readers that do not change them (#1009)
_RECORDS: dict[Path, tuple[tuple[int, int], list[ImageRecord]]] = {}
MAX_HASHED = 500_000  # stored files whose content was found to be the imported one (#1743)
_HASHED_LOCK = threading.Lock()
# stored file -> (mtime, size, image id) when its content hash last matched the id: not hashed again unchanged
_HASHED: dict[Path, tuple[int, int, str]] = {}
#: Called with the project folder after each save of ``images.json`` (the index of the image list, #3646).
SAVE_LISTENERS: list[Callable[[Path], None]] = []
#: Give the ids of a project's images without parsing ``images.json`` (None when they cannot): the index of
#: the image list, while it matches the file (#3646).
IDS_READERS: list[Callable[[Path], list[str] | None]] = []


def _index(data: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    """The items of a manifest list by image id.

    Args:
        data: the parsed JSON list.

    Returns:
        Image id to its item (the same dicts as in ``data``).
    """
    return {item["id"]: item for item in data}


def _remember(key: Path, stamp: tuple[int, int], data: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    """Keep the parsed list of a manifest and its index (the last few only: a big project holds tens of MB).

    Args:
        key: the resolved path of the manifest file.
        stamp: modification time and size of the file when the list was parsed.
        data: the parsed JSON list.

    Returns:
        The index of ``data`` (see :func:`_index`).
    """
    index = _index(data)
    with _PARSED_LOCK:
        _PARSED.pop(key, None)
        _PARSED[key] = (stamp, data, index)
        while len(_PARSED) > MAX_CACHED:
            _PARSED.pop(next(iter(_PARSED)))
    return index


def _content_problem(path: Path, info: os.stat_result, image_id: str) -> str | None:
    """Whether a stored file still has the content its image id was made from.

    A file that matched before is not read again while its modification time and size stay; one changed in
    the last two seconds is not remembered (``RACY_NANOSECONDS``: a second write in the same tick of the
    file clock would keep its stamp).

    Args:
        path: the stored file.
        info: its ``stat`` now.
        image_id: the image id (the first hex digits of the SHA-256 of the file).

    Returns:
        ``missing`` (it cannot be read), ``changed`` (another content), or None when it is the same.
    """
    seen = (info.st_mtime_ns, info.st_size, image_id)
    with _HASHED_LOCK:
        if _HASHED.get(path) == seen:
            return None
    digest = hashlib.sha256()
    try:
        with path.open("rb") as handle:
            while chunk := handle.read(1 << 20):
                digest.update(chunk)
    except OSError:
        return "missing"
    if digest.hexdigest()[: len(image_id)] != image_id:
        return "changed"
    if time.time_ns() - info.st_mtime_ns >= RACY_NANOSECONDS:
        with _HASHED_LOCK:
            _HASHED[path] = seen
            while len(_HASHED) > MAX_HASHED:
                _HASHED.pop(next(iter(_HASHED)))
    return None


@dataclass
class ImageRecord:
    """One image of a project.

    Attributes:
        id: first 16 hex digits of the SHA-256 of the file (content id); for a video frame the hash also
            covers the video, frame index and task, so identical frames of different tasks stay apart.
        name: original file name, with its sub-folder inside the upload (``a/b.jpg``).
        aliases: other names the same content was uploaded with (a repeated image keeps its first name as
            ``name``); annotation files that use one of them still match the image.
        file: stored file, relative to the project folder (``images/<id>.<ext>``).
        width: pixels.
        height: pixels.
        size_bytes: file size.
        added: ISO time (UTC).
        status: ``active`` or ``excluded`` (left out of annotation and training).
        metrics: curation measures (brightness, contrast, sharpness, ...).
        issues: curation flags (dark, bright, low_contrast, blurry, small, odd_aspect, grayscale,
            near_duplicate).
        phash: perceptual hash (hex) for near duplicates, empty until measured.
        measured: when the curation measured it (ISO time, UTC), empty until measured (#3437).
        excluded_reason: why it was excluded (free text or an issue name).
        video: id of the source video for a frame extracted from a video (docs/VIDEO.md), else empty.
        frame: index of the frame in that video.
        time: position of the frame in the video, in seconds.
    """

    id: str
    name: str
    file: str
    width: int
    height: int
    size_bytes: int
    added: str
    status: str = ACTIVE
    metrics: dict[str, float] = field(default_factory=dict)
    issues: list[str] = field(default_factory=list)
    phash: str = ""
    excluded_reason: str = ""
    aliases: list[str] = field(default_factory=list)
    video: str = ""
    frame: int | None = None
    time: float | None = None
    measured: str = ""

    def as_dict(self) -> dict[str, Any]:
        """JSON-ready form (not ``dataclasses.asdict``: that is several times slower on 50 000 images).

        Returns:
            The fields of the record, with copies of the metrics, the issues and the aliases.
        """
        return {
            **self.__dict__,
            "metrics": dict(self.metrics),
            "issues": list(self.issues),
            "aliases": list(self.aliases),
        }


def _record(item: dict[str, Any]) -> ImageRecord:
    """A record from a cached manifest item, with its own copies of the lists and dicts.

    Args:
        item: one item of the parsed list (left unchanged).

    Returns:
        A new record the caller may change freely.
    """
    return ImageRecord(
        **{
            **item,
            "metrics": dict(item.get("metrics", {})),
            "issues": list(item.get("issues", [])),
            "aliases": list(item.get("aliases", [])),
        }
    )


def frame_order(frame: int | None, seconds: float | None, image_id: str) -> tuple[int, float, str]:
    """Give the key that puts the frames of a video in order: the frame number, then the time, then the id.

    The one order of the frames of a video, used by the frame ruler, the tracks, the frame range, the
    thinning, the split and the curation of videos. An unknown frame number counts as 0 and an unknown time
    as 0.0, so a frame without a place comes first, as the frame ruler shows it; frames at the same place
    follow their ids.

    Args:
        frame: the number of the frame in the video, or None when unknown.
        seconds: its time in the video, in seconds, or None when unknown.
        image_id: the id of the image.

    Returns:
        The key to sort the frames of one video by.
    """
    return (frame or 0, seconds or 0.0, image_id)


def frames_of(records: Iterable[ImageRecord], video: str, kept: set[str] | None = None) -> list[str]:
    """Give the frames of one video in the order of the frames (:func:`frame_order`).

    Args:
        records: the images (usually the active images of the project).
        video: the id of the video.
        kept: only these images (a task or a job), or None for all.

    Returns:
        The ids of its frames; empty for a video none of the images comes from.
    """
    found = [
        frame_order(r.frame, r.time, r.id)
        for r in records
        if r.video == video and (kept is None or r.id in kept)
    ]
    return [key for _frame, _seconds, key in sorted(found)]


class Manifest:
    """Images of one project, saved in ``<project>/images.json``."""

    def __init__(self, project_dir: Path) -> None:
        """Open the images of a project.

        Args:
            project_dir: the project's folder.
        """
        self.project_dir = project_dir
        self.path = project_dir / "images.json"
        self._lock = _lock_for(self.path)

    def _parsed(self) -> tuple[list[dict[str, Any]], dict[str, dict[str, Any]]]:
        """The JSON list and its index by id, parsed again only when the file changed.

        The parse is most of the cost of reading a manifest; the index lets :meth:`get` build one record.

        Returns:
            The list as parsed and the index of it (both shared with the cache: do not change them).

        Raises:
            DamagedFile: ``images.json`` is not a list of images.
        """
        key, stamp = self.path.resolve(), file_stamp(self.path)
        with _PARSED_LOCK:
            cached = _PARSED.get(key)
        if stamp is not None and cached is not None and cached[0] == stamp:
            return cached[1], cached[2]
        data: list[dict[str, Any]] = check_shape(self.path, read_json(self.path, []), list)
        try:
            index = _remember(key, stamp, data) if stamp is not None else _index(data)
        except (KeyError, TypeError) as exc:  # an item that is not an image
            raise damaged(self.path, f"an image without its id: {exc!r}") from exc
        return data, index

    def _items(self) -> list[dict[str, Any]]:
        """The JSON list (see :meth:`_parsed`).

        Returns:
            The list as parsed (shared with the cache: do not change it).
        """
        return self._parsed()[0]

    def items_readonly(self) -> list[dict[str, Any]]:
        """The items of ``images.json`` as parsed, without building the records (shared: do not change them).

        Returns:
            The items, in the order they were added.
        """
        return self._items()

    def names(self, ids: Iterable[str]) -> dict[str, str]:
        """The file names of some images, from the index of the parsed list (no record built).

        Args:
            ids: The images.

        Returns:
            Image id to its name, for the images of the project.
        """
        index = self._parsed()[1]
        return {i: index[i]["name"] for i in ids if i in index}

    def records_kept(self) -> bool:
        """Whether :meth:`all_readonly` answers from memory now (the file was read since it last changed).

        Returns:
            True when the shared records of the current file are kept.
        """
        key, stamp = self.path.resolve(), file_stamp(self.path)
        with _PARSED_LOCK:
            cached = _RECORDS.get(key)
        return stamp is not None and cached is not None and cached[0] == stamp

    def load(self) -> dict[str, ImageRecord]:
        """Every image by id, in the order they were added (new objects: change them freely).

        Returns:
            The records by id.
        """
        return {item["id"]: _record(item) for item in self._items()}

    def save(self, records: dict[str, ImageRecord]) -> None:
        """Replace the list.

        Args:
            records: every image of the project, by id.
        """
        data = [r.as_dict() for r in records.values()]
        with self._lock:
            write_json(self.path, data, indent=None)  # long list: compact
            stamp = file_stamp(self.path)
            if stamp is not None:
                _remember(self.path.resolve(), stamp, data)
        for listener in SAVE_LISTENERS:
            listener(self.project_dir)

    def ids(self) -> list[str]:
        """The id of every image, without building the records.

        Returns:
            The ids, in the order they were added.
        """
        key, stamp = self.path.resolve(), file_stamp(self.path)
        with _PARSED_LOCK:
            cached = _PARSED.get(key)
        if stamp is None or cached is None or cached[0] != stamp:  # not parsed yet: a reader may know them
            for reader in IDS_READERS:
                found = reader(self.project_dir)
                if found is not None:
                    return found
        return [item["id"] for item in self._items()]

    def active_ids(self) -> list[str]:
        """The id of every image that is not excluded, without building the records (#2142).

        Returns:
            The ids, in the order they were added.
        """
        return [item["id"] for item in self._items() if item.get("status", ACTIVE) == ACTIVE]

    def all(self) -> list[ImageRecord]:
        """Every image.

        Returns:
            The records, in the order they were added.
        """
        return list(self.load().values())

    def all_readonly(self) -> list[ImageRecord]:
        """Every image, like :meth:`all`, but built once while the file does not change (#1009).

        For readers that only look (a page of the image list): the records are shared with the next reader.

        Returns:
            The records, in the order they were added; they must NOT be changed.
        """
        key, stamp = self.path.resolve(), file_stamp(self.path)
        with _PARSED_LOCK:
            cached = _RECORDS.get(key)
        if stamp is not None and cached is not None and cached[0] == stamp:
            return cached[1]
        records = list(self.load().values())  # a write meanwhile changes the stamp: the next reader rebuilds
        if stamp is not None:
            with _PARSED_LOCK:
                _RECORDS.pop(key, None)
                _RECORDS[key] = (stamp, records)
                while len(_RECORDS) > MAX_CACHED:
                    _RECORDS.pop(next(iter(_RECORDS)))
        return records

    def active(self) -> list[ImageRecord]:
        """Images that are not excluded.

        Returns:
            The records with the ``active`` status.
        """
        return [r for r in self.load().values() if r.status == ACTIVE]

    def active_readonly(self) -> list[ImageRecord]:
        """Images that are not excluded, like :meth:`active`, from the records of :meth:`all_readonly`.

        Returns:
            The records with the ``active`` status; they must NOT be changed.
        """
        return [r for r in self.all_readonly() if r.status == ACTIVE]

    def excluded_readonly(self) -> list[ImageRecord]:
        """Images that are excluded, like :meth:`excluded`, from the records of :meth:`all_readonly`.

        Returns:
            Their records; they must NOT be changed.
        """
        return [r for r in self.all_readonly() if r.status == EXCLUDED]

    def excluded(self) -> list[ImageRecord]:
        """Images that are excluded.

        Returns:
            Their records.
        """
        return [r for r in self.load().values() if r.status == EXCLUDED]

    def has(self, image_id: str) -> bool:
        """Whether the project has an image, looked up in the index of the cached list (#2141).

        Args:
            image_id: the image.

        Returns:
            True when the image is in the manifest (active or excluded); no record is built.
        """
        return image_id in self._parsed()[1]

    def get(self, image_id: str) -> ImageRecord:
        """One image.

        Args:
            image_id: the image.

        Returns:
            Its record.

        Raises:
            KeyError: unknown id.
        """
        return _record(self._parsed()[1][image_id])  # one record, not one per image (#902)

    def stored_file(self, record: ImageRecord) -> Path | None:
        """Path of the stored file, only when it stays inside the project folder (#1657).

        Args:
            record: the image.

        Returns:
            The file in the project folder, or None when the stored ``file`` is absolute, has a ``..`` part
            or resolves outside the folder (a record written by hand or by an old import of a package).
        """
        return inside(self.project_dir, record.file)

    def file_path(self, record: ImageRecord) -> Path:
        """Path of the stored file.

        Args:
            record: the image.

        Returns:
            The file in the project folder.

        Raises:
            CodedError: ``image_path_unsafe`` when the stored ``file`` points outside the project folder.
        """
        path = self.stored_file(record)
        if path is None:
            raise CodedError(
                "image_path_unsafe",
                f"The stored file of image {record.id[:40]} points outside the project folder.",
                name=record.name[:100],
            )
        return path

    def file_problem(self, record: ImageRecord, deep: bool = False) -> str | None:
        """Whether the stored file of an image is still the one that was imported (#620).

        The quick check compares the size with the one recorded at import; the deep one also hashes the
        content, which is the image id for every image but a video frame (whose id is salted). A file whose
        content matched before and whose modification time and size are the same is not read again (#1743).

        Args:
            record: the image.
            deep: hash the content too (reads the whole file).

        Returns:
            ``missing`` (no file), ``changed`` (another size, or another content), or None when it is fine.
        """
        path = self.stored_file(record)
        if path is None:
            return "missing"
        try:
            info = path.stat()
        except OSError:
            return "missing"
        if record.size_bytes and info.st_size != record.size_bytes:
            return "changed"
        if deep and not record.video:
            return _content_problem(path, info, record.id)
        return None

    def add(self, records: list[ImageRecord]) -> list[ImageRecord]:
        """Add images; ids already present are skipped.

        Args:
            records: the images to add.

        Returns:
            The records that were added.
        """
        with self._lock:
            items, index = self._parsed()  # the parsed list, not 20,000 records rebuilt per batch (#1950)
            added = [r for r in records if r.id not in index]
            new = {r.id: r.as_dict() for r in added}  # the last of a repeated id wins, as in a save
            data = [*items, *new.values()]
            write_json(self.path, data, indent=None)
            stamp = file_stamp(self.path)
            if stamp is not None:
                _remember(self.path.resolve(), stamp, data)
            return added

    def add_aliases(self, names: dict[str, list[str]]) -> None:
        """Remember more names of images: ``{id: [name, ...]}``.

        A name the image already has (as ``name`` or alias) is skipped, an unknown id is ignored, and an image
        keeps at most ``MAX_ALIASES`` aliases.

        Args:
            names: The new names per image id.
        """
        with self._lock:
            current = self.load()
            for image_id, new in names.items():
                record = current.get(image_id)
                if record is None:
                    continue
                for name in new:
                    if (
                        name != record.name
                        and name not in record.aliases
                        and len(record.aliases) < MAX_ALIASES
                    ):
                        record.aliases.append(name)
            self.save(current)

    def update(self, changes: dict[str, dict[str, Any]]) -> None:
        """Change fields of several images at once. Unknown ids are ignored.

        Args:
            changes: ``{id: {field: value}}``.

        Raises:
            ValueError: a field that does not exist or cannot be changed (``id``, ``file``).
        """
        with self._lock:
            current = self.load()
            for image_id, values in changes.items():
                record = current.get(image_id)
                if record is None:
                    continue
                for key, value in values.items():
                    if not hasattr(record, key) or key in ("id", "file"):
                        raise ValueError(f"Field '{key}' cannot be changed.")
                    setattr(record, key, value)
            self.save(current)

    def set_status(self, ids: list[str], status: str, reason: str = "") -> int:
        """Exclude or restore images.

        Args:
            ids: the images.
            status: ``active`` or ``excluded``.
            reason: why they are excluded (kept with the image; cleared on restore).

        Returns:
            How many images changed status.

        Raises:
            ValueError: unknown status.
        """
        if status not in (ACTIVE, EXCLUDED):
            raise ValueError(f"Unknown status: {status}")
        with self._lock:
            current = self.load()
            changed = 0
            for image_id in ids:
                record = current.get(image_id)
                if record is not None and record.status != status:
                    record.status = status
                    record.excluded_reason = reason if status == EXCLUDED else ""
                    changed += 1
            self.save(current)
            return changed

    def delete(self, ids: list[str]) -> int:
        """Remove images and their files for good.

        Args:
            ids: the images (unknown ids are ignored).

        Returns:
            How many images were removed.
        """
        with self._lock:
            current = self.load()
            gone = [r for r in (current.pop(i, None) for i in ids) if r is not None]
            self.save(current)  # first: a file that cannot be removed now does not leave a stale manifest
        for record in gone:
            path = self.stored_file(record)  # a file outside the project is never removed
            with contextlib.suppress(OSError):  # e.g. held open by a download on Windows
                if path is not None:
                    path.unlink(missing_ok=True)
        return len(gone)


def active_among(manifest: Manifest, ids: list[str]) -> list[str]:
    """The ids that are active images of the project, in the order given.

    Args:
        manifest: images of the project.
        ids: image ids (unknown and excluded ones are left out).

    Returns:
        The active ones.
    """
    active = {r.id for r in manifest.active()}
    return [i for i in ids if i in active]
