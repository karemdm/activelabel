"""The dataset versions of a project on disk: ``<project>/datasets/v<N>.json``, frozen once written."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any

from activelabel.core.errors import CodedError
from activelabel.core.locks import folder_lock_registry
from activelabel.core.storage import now, read_json, write_json
from activelabel.datasets.options import PARTS, summary_options
from activelabel.datasets.plan import Plan, usable_labels
from activelabel.images.manifest import ACTIVE, Manifest
from activelabel.labels.model import Label, annotations_path, is_preannotation, load_annotations
from activelabel.labels.tasks import Task

MAX_NOTE = 1000
#: Folder of ``datasets/`` that keeps the parts of deleted versions: a model trained on one is still evaluated
#: on its own test part and never on the images it learned from (#1827).
KEPT_DIR = "deleted"
#: Fields of a deleted version that are kept.
KEPT_FIELDS = ("version", "created", "type", "parts", "folds")
_STALE_CACHE: dict[tuple[Path, int], tuple[tuple[int, ...], dict[str, int]]] = {}
FRESH = {"changed_images": 0, "added": 0, "removed": 0, "excluded": 0, "restored": 0}
_lock_for = folder_lock_registry()


class DatasetNotFound(KeyError):
    """No dataset version with this number."""


def _label_hash(items: list[dict[str, Any]] | None) -> str:
    """Hash of the labels of one image.

    Args:
        items: The labels of the image as dicts, or None.

    Returns:
        The hex SHA-256 of the labels, or an empty string for an image without labels.
    """
    if not items:
        return ""
    return hashlib.sha256(
        json.dumps(items, sort_keys=True, separators=(",", ":")).encode("utf-8")
    ).hexdigest()


def stale_counts(
    data: dict[str, Any], people: dict[str, list[Label]], status: dict[str, str] | None = None
) -> dict[str, int]:
    """How the images and current labels of a version differ from what it froze.

    The labels compared are the usable ones (the same rule the split uses), per image, by hash. With
    ``status``, the images left out or put back since the version was made count too.

    Args:
        data: The stored version, with its label copy (and ``excluded_at_creation`` when it has one).
        people: The current human labels per image id.
        status: ``active`` / ``excluded`` per image id of the project now; None to compare labels only.

    Returns:
        ``{changed_images, added, removed, excluded, restored}``: images whose labels changed, that had no
        labels in the version and have some now, that had labels and have none now; images of the version
        that are excluded now, and images that were excluded when the version was made and are active now.
        Images that left the project are not counted here: they make the version ``incomplete``.
    """
    folds = data.get("folds")
    ids = {i for v in data["parts"].values() for i in v} | {i for f in folds or [] for i in f}
    counts = dict(FRESH)
    if status is not None:
        gone_or_out = {i for i in ids if status.get(i) != ACTIVE}
        counts["excluded"] = sum(1 for i in gone_or_out if i in status)
        counts["restored"] = sum(1 for i in data.get("excluded_at_creation") or [] if status.get(i) == ACTIVE)
        ids -= gone_or_out
    points = len((data.get("keypoints") or {}).get("names") or []) or None  # the split's rule (#992)
    current, _ = usable_labels(Task(data["type"]), {i: people[i] for i in ids if people.get(i)}, points)
    frozen = data.get("labels") or {}
    for image_id in ids:
        before = _label_hash(frozen.get(image_id))
        after = _label_hash([lb.as_dict() for lb in current.get(image_id, [])])
        if before == after:
            continue
        counts["added" if not before else "removed" if not after else "changed_images"] += 1
    return counts


def sizes_of(data: dict[str, Any]) -> dict[str, Any]:
    """How many images each part of a version has.

    Args:
        data: the stored version (``parts`` and ``folds``), also a deleted one's kept parts.

    Returns:
        ``{train, val, test}``, or ``{test, folds: [...]}`` for a K-fold version.
    """
    folds = data.get("folds")
    if folds is not None:
        return {"test": len(data["parts"].get("test", [])), "folds": [len(f) for f in folds]}
    return {p: len(data["parts"].get(p, [])) for p in PARTS}


def _summary(data: dict[str, Any], manifest_ids: set[str], stale: dict[str, int]) -> dict[str, Any]:
    """Summary of a stored version (without parts and labels).

    Args:
        data: the stored file of the version.
        manifest_ids: ids of the images the project has now.
        stale: the version's ``stale`` counts (see ``stale_counts``).

    Returns:
        The summary; ``incomplete`` is true when some image of the version is no longer in the project;
        ``leaks`` is the leak report frozen with the version (None for a version made before #609);
        ``inherit`` says what came from the version it started from (None without one, #975). The options
        count the images of a CSV of groups instead of listing them (see :func:`summary_options`).
    """
    folds = data.get("folds")
    sizes = sizes_of(data)
    ids = {i for v in data["parts"].values() for i in v} | {i for f in folds or [] for i in f}
    return {
        "version": data["version"],
        "created": data["created"],
        "note": data.get("note", ""),
        "type": data["type"],
        "classes": data["classes"],
        "options": summary_options(data["options"]),
        "sizes": sizes,
        "stats": data["stats"],
        "warnings": data["warnings"],
        "videos": data.get("videos", []),
        "leaks": data.get("leaks"),
        "inherit": data.get("inherit"),
        "incomplete": bool(ids - manifest_ids),
        "stale": stale,
    }


def _checked_note(note: str) -> str:
    """The note of a version, stripped and checked.

    Args:
        note: the note as given.

    Returns:
        The note without the spaces around it.

    Raises:
        CodedError: note too long.
    """
    note = note.strip()
    if len(note) > MAX_NOTE:
        raise CodedError("note_too_long", f"The note is too long (max {MAX_NOTE} characters).", max=MAX_NOTE)
    return note


def _ids_of(data: dict[str, Any], part: str | None, fold: int | None) -> list[str]:
    """Image ids of the parts of a version, of one part or fold (see :meth:`DatasetStore.image_ids`).

    Args:
        data: the stored version (``parts`` and ``folds``).
        part: ``train``, ``val`` or ``test`` (None = every part).
        fold: fold index of a K-fold version (None = not by fold).

    Returns:
        The image ids.

    Raises:
        CodedError: a part or fold that does not fit the version.
    """
    parts, folds = data["parts"], data.get("folds")
    if part is not None and part not in PARTS:
        raise CodedError("part_unknown", "The part must be train, val or test.")
    if folds is None:
        if fold is not None:
            raise CodedError("version_has_no_folds", "This version has no folds.")
        if part is None:
            return [i for p in PARTS for i in parts.get(p, [])]
        return list(parts.get(part, []))
    if part == "test":
        return list(parts.get("test", []))
    if part is None and fold is None:
        return [i for f in folds for i in f] + list(parts.get("test", []))
    if fold is None:
        raise CodedError("fold_required", "Give the fold (this version uses K-fold).")
    if not 0 <= fold < len(folds):
        raise CodedError("fold_not_found", "This fold does not exist.")
    if part == "train":
        return [i for n, f in enumerate(folds) if n != fold for i in f]
    return list(folds[fold])


class DatasetStore:
    """Dataset versions of one project, saved in ``<project>/datasets/v<N>.json``."""

    def __init__(self, project_dir: Path) -> None:
        """Point the store at ``<project_dir>/datasets``.

        Args:
            project_dir: folder of the project.
        """
        self.project_dir = project_dir
        self.dir = project_dir / "datasets"
        self._lock = _lock_for(self.dir)

    def _file(self, number: int) -> Path:
        """File of a version.

        Args:
            number: the version number.

        Returns:
            Its path (it may not exist).
        """
        return self.dir / f"v{number}.json"

    def _numbers(self) -> list[int]:
        """Numbers of the versions on disk.

        Returns:
            The numbers in ascending order.
        """
        if not self.dir.exists():
            return []
        return sorted(int(p.stem[1:]) for p in self.dir.glob("v*.json") if p.stem[1:].isdigit())

    def _manifest_ids(self) -> set[str]:
        """Ids of the images the project has now.

        Returns:
            The ids in the manifest (excluded images included).
        """
        return set(Manifest(self.project_dir).load())

    def create(self, plan: Plan, note: str = "") -> dict[str, Any]:
        """Save a plan as the next version (a number is never reused).

        Args:
            plan: the plan to save.
            note: free text for the version (stripped).

        Returns:
            The summary of the new version.

        Raises:
            CodedError: note too long.
        """
        note = _checked_note(note)
        with self._lock:
            counter_file = self.dir / "counter.json"
            counter = int((read_json(counter_file, {}) or {}).get("next", 1))
            number = max([counter, *[n + 1 for n in self._numbers()]])
            data = {
                "version": number,
                "created": now(),
                "note": note,
                "type": plan.type,
                "classes": plan.classes,
                "keypoints": plan.keypoints,
                "attributes": plan.attributes,
                "options": plan.options.as_dict(),
                "parts": plan.parts,
                "folds": plan.folds,
                "labels": plan.labels,
                "stats": plan.stats,
                "warnings": plan.warnings,
                "videos": plan.videos,
                "leaks": plan.leaks,
                "inherit": plan.inherit,
                "fingerprint": plan.fingerprint(),
                "excluded_at_creation": sorted(
                    i for i, r in Manifest(self.project_dir).load().items() if r.status != ACTIVE
                ),
            }
            write_json(self._file(number), data)
            write_json(counter_file, {"next": number + 1})
        return _summary(data, self._manifest_ids(), dict(FRESH))

    def set_note(self, number: int, note: str) -> dict[str, Any]:
        """Change the note of a version (#1771); its images and parts stay as they are.

        Args:
            number: the version number.
            note: the new note (stripped; empty removes it).

        Returns:
            The summary of the version.

        Raises:
            DatasetNotFound: unknown number.
            CodedError: note too long.
        """
        note = _checked_note(note)
        with self._lock:
            data = self.read(number)
            data["note"] = note
            write_json(self._file(number), data)
        return _summary(data, self._manifest_ids(), self._stale(number, data))

    def total(self) -> int:
        """How many versions the project has.

        Returns:
            The number of version files.
        """
        return len(self._numbers())

    def versions(self, offset: int = 0, limit: int | None = None) -> list[dict[str, Any]]:
        """Summaries of the versions, newest first; only the files of the asked page are read.

        Args:
            offset: how many of the newest versions to skip.
            limit: the most versions to return (None: all of them).

        Returns:
            One summary per readable version file of the page.
        """
        numbers = list(reversed(self._numbers()))[offset:]
        if limit is not None:
            numbers = numbers[:limit]
        ids = self._manifest_ids() if numbers else set()
        out = []
        for n in numbers:
            data = read_json(self._file(n))
            if data:
                out.append(_summary(data, ids, self._stale(n, data)))
        return out

    def _stale(self, number: int, data: dict[str, Any]) -> dict[str, int]:
        """The ``stale`` counts of a version, recomputed only when ``annotations.json`` or the images changed.

        Args:
            number: the version number.
            data: the stored file of the version.

        Returns:
            ``{changed_images, added, removed, excluded, restored}`` (see ``stale_counts``).
        """
        manifest = Manifest(self.project_dir)
        stamp: tuple[int, ...] = ()
        for path in (annotations_path(self.project_dir), manifest.path):
            try:
                info = path.stat()
                stamp += (info.st_mtime_ns, info.st_size)
            except OSError:
                stamp += (0, 0)
        key = (self.project_dir, number)
        cached = _STALE_CACHE.get(key)
        if cached and cached[0] == stamp:
            return dict(cached[1])
        annotations = load_annotations(self.project_dir)
        people = {
            k: [lb for lb in v if not is_preannotation(lb)]
            for k, v in (annotations.images if annotations else {}).items()
        }
        status = {i: r.status for i, r in manifest.load().items()}
        counts = stale_counts(data, people, status)
        _STALE_CACHE[key] = (stamp, counts)
        return dict(counts)

    def read(self, number: int) -> dict[str, Any]:
        """The stored file of a version, with the label copy.

        Args:
            number: the version number.

        Returns:
            A copy of the stored data.

        Raises:
            DatasetNotFound: unknown number.
        """
        data = read_json(self._file(number))
        if not data:
            raise DatasetNotFound(number)
        return dict(data)

    def get(self, number: int) -> dict[str, Any]:
        """A version without the label copy, plus its summary fields (``sizes``, ``incomplete``, ``stale``).

        Args:
            number: the version number.

        Returns:
            The stored data without ``labels``, updated with its summary.

        Raises:
            DatasetNotFound: unknown number.
        """
        data = self.read(number)
        stale = self._stale(number, data)
        data.pop("labels", None)
        return {**data, **_summary(data, self._manifest_ids(), stale)}

    def delete(self, number: int) -> None:
        """Remove a version (its number is not reused); its parts stay in ``datasets/deleted/``.

        The models trained on it keep knowing which images they learned from (see :meth:`read_kept`).

        Args:
            number: the version number.

        Raises:
            DatasetNotFound: unknown number.
        """
        with self._lock:
            data = read_json(self._file(number))
            if not data:
                raise DatasetNotFound(number)
            kept = {key: data[key] for key in KEPT_FIELDS if key in data}
            write_json(self.dir / KEPT_DIR / f"v{number}.json", {**kept, "deleted": now()})
            self._file(number).unlink()
            _STALE_CACHE.pop((self.project_dir, number), None)

    def exists(self, number: int) -> bool:
        """Whether a version exists (a deleted one does not, even with its parts kept).

        Args:
            number: the version number.

        Returns:
            True when its file is there.
        """
        return self._file(number).exists()

    def read_kept(self, number: int) -> dict[str, Any]:
        """The parts of a version, also of a deleted one (``deleted`` then holds when it was deleted).

        Args:
            number: the version number.

        Returns:
            The stored data (a deleted version has only ``version``, ``created``, ``type``, ``parts``,
            ``folds`` and ``deleted``).

        Raises:
            DatasetNotFound: no version with this number, now or before (or one deleted before its parts
                were kept).
        """
        data = read_json(self._file(number)) or read_json(self.dir / KEPT_DIR / f"v{number}.json")
        if not data:
            raise DatasetNotFound(number)
        return dict(data)

    def kept_image_ids(self, number: int, part: str | None = None, fold: int | None = None) -> list[str]:
        """Image ids of a version, also of a deleted one (see :meth:`image_ids` and :meth:`read_kept`).

        Args:
            number: the version number.
            part: ``train``, ``val`` or ``test`` (None = every part).
            fold: fold index of a K-fold version (None = not by fold).

        Returns:
            The image ids.

        Raises:
            DatasetNotFound: no version with this number, now or before.
            CodedError: a part or fold that does not fit the version.
        """
        return _ids_of(self.read_kept(number), part, fold)

    def image_ids(self, number: int, part: str | None = None, fold: int | None = None) -> list[str]:
        """Image ids of a version, of one part or fold (all of them without ``part``/``fold``).

        With K-fold, ``fold`` i and part ``val`` give fold i, part ``train`` gives the other folds;
        ``fold`` alone means its validation part.

        Args:
            number: the version number.
            part: ``train``, ``val`` or ``test`` (None = every part).
            fold: fold index of a K-fold version (None = not by fold).

        Returns:
            The image ids.

        Raises:
            DatasetNotFound: unknown number.
            CodedError: a part or fold that does not fit the version.
        """
        return _ids_of(self.read(number), part, fold)
