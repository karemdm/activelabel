"""The dataset versions of a project on disk: ``<project>/datasets/v<N>.json``, frozen once written."""

from __future__ import annotations

import copy
import json
from functools import partial
from pathlib import Path
from typing import Any

from activelabel.core.errors import CodedError, RecordNotFound
from activelabel.core.locks import folder_lock_registry
from activelabel.core.storage import (
    cached_build,
    cached_read,
    keep_number,
    next_number,
    now,
    read_json,
    write_json,
)
from activelabel.datasets.leak_recheck import current_leaks, forget_saved, with_current_leaks
from activelabel.datasets.left_out import with_split_left_out
from activelabel.datasets.options import PARTS, summary_options
from activelabel.datasets.plan import Plan
from activelabel.datasets.size_stats import size_stats
from activelabel.datasets.stale import (
    FRESH,
    LEFT_OUT,
    left_out_now,
    stale_images,
    version_ids,
    versions_stale,
)
from activelabel.datasets.stale_background import forget_saved as forget_counts
from activelabel.datasets.stale_background import stale_now
from activelabel.datasets.version_digest import forget_digest, read_digest
from activelabel.images.manifest import Manifest
from activelabel.labels.tasks import Task

#: The formats that export the frames of the videos of a detection version with their tracks (written by
#: ``activelabel.exporting.tracks``, which is above this package: not imported here).
TRACK_FORMATS = ("mot", "cvat_video")

MAX_NOTE = 1000
#: Folder of ``datasets/`` that keeps the parts of deleted versions: a model trained on one is still evaluated
#: on its own test part and never on the images it learned from (#1827).
KEPT_DIR = "deleted"
#: Fields of a deleted version that are kept.
KEPT_FIELDS = ("version", "created", "type", "parts", "folds")
#: The columns a list of versions can be ordered by (#3763).
VERSION_SORTS = ("version", "created", "images")
_lock_for = folder_lock_registry()


class DatasetNotFound(RecordNotFound):
    """No dataset version with this number."""

    KIND = ("dataset_not_found", "This dataset version does not exist.")

    def __init__(self, ref: object = "") -> None:
        """Build the error; the version number goes to the translated text.

        Args:
            ref: the number looked up.
        """
        super().__init__(ref, version=ref)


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


def _images_of(sizes: dict[str, Any]) -> int:
    """The images of all the parts of a version.

    Args:
        sizes: its ``sizes`` (see :func:`sizes_of`).

    Returns:
        The images in train, val and test, or in the test part and the folds.
    """
    return (
        int(sizes.get("test") or 0)
        + sum(int(sizes.get(p) or 0) for p in ("train", "val"))
        + sum(int(n) for n in sizes.get("folds") or [])
    )


def _summary(data: dict[str, Any], known: set[str], stale: dict[str, int]) -> dict[str, Any]:
    """Summary of a stored version (without parts and labels).

    Args:
        data: the stored file of the version.
        known: ids of the images the project has now.
        stale: the version's ``stale`` counts (see :func:`versions_stale`).

    Returns:
        The summary; ``incomplete`` is true when some image of the version is no longer in the project;
        ``leaks`` is the leak report frozen with the version (None for a version made before #609);
        ``inherit`` says what came from the version it started from (None without one, #975). The options
        count the images of a CSV of groups instead of listing them (see :func:`summary_options`);
        ``export_formats`` are the formats the task of the version exports to and ``single_class`` whether it
        has one class per image (its YOLO export is a folder per class); ``track_formats`` the formats that
        write the frames of its videos with their tracks (MOT, CVAT for video 1.1: a detection version with
        frames of a video, #4468).
    """
    return {
        "version": data["version"],
        "created": data["created"],
        "note": data.get("note", ""),
        "type": data["type"],
        "export_formats": list(Task(data["type"]).capabilities.export_formats),  # #1915
        "single_class": Task(data["type"]).capabilities.single_class,
        "track_formats": list(TRACK_FORMATS) if data["type"] == Task.DETECTION and data.get("videos") else [],
        "classes": data["classes"],
        "options": summary_options(data["options"]),
        "sizes": sizes_of(data),
        "stats": data["stats"],
        "warnings": data["warnings"],
        "videos": data.get("videos", []),
        "leaks": data.get("leaks"),
        "inherit": data.get("inherit"),
        "incomplete": bool(version_ids(data) - known),
        "stale": stale,
    }


def _summary_in(path: Path) -> tuple[dict[str, Any], frozenset[str]] | None:
    """What the list of versions shows of a version file, kept while the file does not change.

    Args:
        path: the version file.

    Returns:
        Its summary without ``incomplete`` and ``stale`` (shared: copy it before changing it) and its image
        ids; None when the file is gone or empty.
    """
    found = read_digest(path)  # not the 16 MB file of a large version at each start (#3140)
    if found is None:
        return None
    data = found.data
    summary = _summary(data, set(), dict(FRESH))
    for key in ("incomplete", "stale"):
        summary.pop(key)
    return summary, frozenset(version_ids(data))


def _identity_in(path: Path) -> tuple[str, dict[str, Any]] | None:
    """What tells a version file apart from a new plan: the fingerprint of its parts and labels, its options.

    Args:
        path: the version file.

    Returns:
        ``(fingerprint, options)``, or None when the file is gone, empty or older than the fingerprint.
    """
    found = read_digest(path)
    data = found.data if found else None
    if not data or not data.get("fingerprint"):
        return None
    return str(data["fingerprint"]), dict(data.get("options") or {})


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


def _sizes_in(path: Path, project_dir: Path) -> dict[str, Any] | None:
    """The image and object sizes of a version file, kept while it and the manifest do not change.

    Args:
        path: the version file.
        project_dir: folder of the project (its manifest gives the width and height of each image).

    Returns:
        See :func:`activelabel.datasets.size_stats.size_stats` (shared: copy it before changing it); None
        when the file is gone or empty.
    """
    data = read_json(path)
    if not data:
        return None
    records = Manifest(project_dir).load()
    return size_stats({i: (r.width, r.height) for i, r in records.items()}, data.get("labels") or {})


def _excluded_now(project_dir: Path) -> list[str]:
    """The images excluded from the project now, read from the manifest without building its records (#3274).

    Args:
        project_dir: folder of the project.

    Returns:
        Their ids, sorted.
    """
    manifest = Manifest(project_dir)
    active = set(manifest.active_ids())
    return sorted(i for i in manifest.ids() if i not in active)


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
        return set(Manifest(self.project_dir).ids())

    def same_as_last(self, plan: Plan) -> int | None:
        """The newest version when the plan would save it again: the same options, parts and labels.

        Args:
            plan: the plan about to be saved.

        Returns:
            The number of the newest version when it equals the plan, otherwise None.
        """
        numbers = self._numbers()
        if not numbers:
            return None
        found = cached_read(self._file(numbers[-1]), _identity_in)
        options = json.loads(json.dumps(plan.options.as_dict()))  # as the file keeps them (tuples are lists)
        if found is None or found != (plan.fingerprint(), options):
            return None
        return numbers[-1]

    def create(self, plan: Plan, note: str = "") -> dict[str, Any]:
        """Save a plan as the next version (a number is never reused), unless it equals the newest one.

        Saving the same split twice (a double click, two tabs, nothing changed since) gives back the newest
        version with ``existing: true`` instead of a copy of it.

        Args:
            plan: the plan to save.
            note: free text for the version (stripped).

        Returns:
            The summary of the new version, or of the newest one with ``existing: true``.

        Raises:
            CodedError: note too long.
        """
        note = _checked_note(note)
        with self._lock:
            same = self.same_as_last(plan)
            if same is not None:
                return {
                    **_summary(self.read(same), self._manifest_ids(), self._stale(same)),
                    "existing": True,
                }
            number = next_number(self.dir, self._numbers())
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
                "excluded_at_creation": _excluded_now(self.project_dir)
                if plan.excluded is None
                else plan.excluded,
            }
            data[LEFT_OUT] = left_out_now(self.project_dir, data)  # not stale when made (#4494)
            write_json(self._file(number), data, indent=None)  # one label per box: compact (#3274)
            keep_number(self.dir, number)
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
            write_json(self._file(number), data, indent=None)
        return _summary(data, self._manifest_ids(), self._stale(number))

    def total(self) -> int:
        """How many versions the project has.

        Returns:
            The number of version files.
        """
        return len(self._numbers())

    def ordered_numbers(self, sort: str = "version", desc: bool = True) -> list[int]:
        """Numbers of all the versions in the order of a column (the whole list, not a page, #3763).

        Args:
            sort: ``version``, ``created`` or ``images`` (the images of all its parts); a version whose file
                cannot be read goes last in either direction.
            desc: True for the largest, latest or newest first.

        Returns:
            The version numbers; equal values keep the order of the version numbers in the same direction.
        """
        numbers = self._numbers()
        if sort not in ("created", "images"):
            return numbers[::-1] if desc else numbers
        keys: dict[int, Any] = {}
        for n in numbers:
            found = cached_read(self._file(n), _summary_in)
            if found is not None:
                summary = found[0]
                keys[n] = str(summary["created"]) if sort == "created" else _images_of(summary["sizes"])
        readable = sorted(keys, key=lambda n: (keys[n], n), reverse=desc)
        return readable + [n for n in numbers if n not in keys]

    def versions(
        self,
        offset: int = 0,
        limit: int | None = None,
        stale: bool = True,
        sort: str = "version",
        desc: bool = True,
    ) -> list[dict[str, Any]]:
        """Summaries of the versions, newest first by default; only the files of the asked page are read.

        A version file is read once while it does not change, and the ``stale`` counts are kept until the
        labels, the images or the version change (see :func:`versions_stale`); in a large project they are
        counted in the background, with ``stale_checking`` meanwhile (see :func:`stale_now`, #3245). The leak
        report is the one the version shows now (checked again in the background once the curation or the map
        compares more, #2818, #3124); a list asked with ``stale=False`` keeps the report the version was saved
        with (#3119).

        Args:
            offset: how many versions of the order asked to skip.
            limit: the most versions to return (None: all of them).
            sort: the column the whole list is ordered by before the page is cut (:meth:`ordered_numbers`).
            desc: the direction of the order.
            stale: False leaves the ``stale`` counts out (None) and the leak report as saved with the version,
                for callers that only list the versions (number, date, parts).

        Returns:
            One summary per readable version file of the page.
        """
        numbers = self.ordered_numbers(sort, desc)[offset:]
        if limit is not None:
            numbers = numbers[:limit]
        known = self._manifest_ids() if numbers else set()
        counts, checking = (
            stale_now(self.project_dir, {n: self._file(n) for n in numbers}, len(known))
            if stale and numbers
            else ({}, False)
        )
        out = []
        for n in numbers:
            found = cached_read(self._file(n), _summary_in)
            if found is not None:
                summary, ids = found
                item = {**copy.deepcopy(summary), "incomplete": bool(ids - known), "stale": counts.get(n)}
                if stale:
                    item["stale_checking"] = checking and n in counts
                    item = with_current_leaks(item, self.project_dir, self._file(n))
                    item = with_split_left_out(item, self.project_dir, ids)
                out.append(item)
        return out

    def _stale(self, number: int) -> dict[str, int]:
        """The ``stale`` counts of a version (see :func:`versions_stale`).

        Args:
            number: the version number.

        Returns:
            ``{changed_images, added, removed, excluded, restored}``; all zero when the file just went away.
        """
        return versions_stale(self.project_dir, {number: self._file(number)}).get(number, dict(FRESH))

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

    def read_without_labels(self, number: int) -> dict[str, Any]:
        """The stored file of a version without its label copy, from its digest (not the whole file, #3244).

        Args:
            number: the version number.

        Returns:
            A copy of the stored data without ``labels`` (its values are shared: do not change them).

        Raises:
            DatasetNotFound: unknown number.
        """
        found = read_digest(self._file(number))
        if found is None:
            raise DatasetNotFound(number)
        return dict(found.data)

    def get(self, number: int) -> dict[str, Any]:
        """A version without the label copy, plus its summary fields (``sizes``, ``incomplete``, ``stale``).

        Its leak report is the one it shows now (see
        :func:`~activelabel.datasets.leak_recheck.with_current_leaks`).

        Args:
            number: the version number.

        Returns:
            The stored data without ``labels``, updated with its summary.

        Raises:
            DatasetNotFound: unknown number.
        """
        data = self.read(number)
        stale = self._stale(number)
        data.pop("labels", None)
        summary = {**data, **_summary(data, self._manifest_ids(), stale)}
        summary = with_current_leaks(summary, self.project_dir, self._file(number))
        return with_split_left_out(summary, self.project_dir, version_ids(data))

    def leaks(self, number: int, recheck: bool = True) -> dict[str, Any] | None:
        """The leak report a version shows now (checked again once the curation compares more, #2818).

        Args:
            number: the version number.
            recheck: whether a report out of date queues a check in the background; False only reads it.

        Returns:
            The last report saved for it (shared: treat it as read-only; a new check runs in the background
            when the data changed, #3124); None for a missing version or one made before the leak check
            (#609).
        """
        found = cached_read(self._file(number), _summary_in)
        if not found:
            return None
        return current_leaks(self.project_dir, self._file(number), found[0]["leaks"], recheck)[0]

    def sizes(self, number: int) -> dict[str, Any]:
        """Median sizes of the images and objects of a version, for the size suggestions of training (#977).

        A version of 20,000 images is a file of about 20 MB: the answer is kept while the file and the
        manifest do not change, so the training dialog does not parse it again at each visit.

        Args:
            number: the version number.

        Returns:
            See :func:`activelabel.datasets.size_stats.size_stats`.

        Raises:
            DatasetNotFound: unknown number.
        """
        path = self._file(number)
        paths = (path, Manifest(self.project_dir).path)
        found = cached_build(paths, partial(_sizes_in, path, self.project_dir), "version_sizes")
        if found is None:
            raise DatasetNotFound(number)
        return copy.deepcopy(found)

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
            write_json(self.dir / KEPT_DIR / f"v{number}.json", {**kept, "deleted": now()}, indent=None)
            self._file(number).unlink()
            forget_saved(self._file(number))
            forget_digest(self._file(number))
            forget_counts(self._file(number))

    def prune_kept(self, used: set[int]) -> list[int]:
        """Remove the kept parts of deleted versions that no model was trained on any more.

        Args:
            used: The version numbers that saved models were trained on.

        Returns:
            The numbers whose kept file was removed.
        """
        folder = self.dir / KEPT_DIR
        gone: list[int] = []
        with self._lock:
            for file in sorted(folder.glob("v*.json")) if folder.is_dir() else []:
                number = file.stem[1:]
                if number.isdigit() and int(number) not in used and not self.exists(int(number)):
                    file.unlink(missing_ok=True)
                    gone.append(int(number))
            if folder.is_dir() and not any(folder.iterdir()):
                folder.rmdir()
        return gone

    def changes(self, number: int) -> dict[str, str]:
        """The images behind the ``stale`` counts of a version, each with how it differs (#4134).

        Args:
            number: the version number.

        Returns:
            Image id -> one key of :data:`~activelabel.datasets.stale.FRESH`.

        Raises:
            DatasetNotFound: unknown number.
        """
        found = stale_images(self.project_dir, self._file(number))
        if found is None:
            raise DatasetNotFound(number)
        return found

    def exists(self, number: int) -> bool:
        """Whether a version exists (a deleted one does not, even with its parts kept).

        Args:
            number: the version number.

        Returns:
            True when its file is there.
        """
        return self._file(number).exists()

    def id_set(self, number: int) -> frozenset[str]:
        """The image ids of a version as a set, kept while its file does not change (no parse per call).

        Args:
            number: the version number.

        Returns:
            Its image ids.

        Raises:
            DatasetNotFound: unknown number.
        """
        found = cached_read(self._file(number), _summary_in)
        if found is None:
            raise DatasetNotFound(number)
        return found[1]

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
