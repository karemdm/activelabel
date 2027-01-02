"""Export a dataset version as a zip in YOLO, COCO, CSV, MOT or CVAT for video format (see docs/DATASETS.md).

Layout of the zip, with one *group* of images per part (``train``, ``val``, ``test``) or, for a K-fold
version, per fold (``fold_1``...) and the ``test`` part:

- **YOLO** (detection, segmentation, keypoints): ``images/<group>/<image>``, ``labels/<group>/<image>.txt``
  and ``data.yaml`` (a ``data_fold_<n>.yaml`` per fold for K-fold: fold *n* validates, the others train). A
  class imported from a YOLO dataset with a names file keeps its number there (#4284, see
  :mod:`activelabel.exporting.yolo`).
  Classification is ``<group>/<class>/<image>``, the folders of YOLO classification.
- **COCO** (detection, segmentation, keypoints): ``images/<group>/<image>`` and
  ``annotations/instances_<group>.json``.
- **CSV** (regression, #962): ``images/<group>/<image>`` and ``manifest.csv`` (``image,split,<target>...``,
  see :mod:`activelabel.exporting.csv_manifest`).
- **MOT** and **CVAT for video 1.1** (detection, #4468): a folder per video with its frames in the order of
  the video and the tracks of their boxes (see :mod:`activelabel.exporting.tracks`); the parts do not apply.

A format that cannot hold the task is refused with a coded error: regression in YOLO or COCO (neither holds a
number per image), any other task in CSV (it only holds those numbers) and classification in COCO (it has no
label for a whole image). MOT and CVAT for video only hold the boxes of a detection version
(``export_tracks_detection``) and need frames of a video (``export_no_video``).
"""

from __future__ import annotations

import json
import os
import re
import shutil
import time
import zipfile
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from activelabel.annotations.context import norm_name
from activelabel.annotations.staging import IMAGE_SUFFIXES
from activelabel.core.errors import CodedError
from activelabel.core.progress import ignore_progress
from activelabel.core.safe_paths import normalise_relative
from activelabel.core.storage import PROJECT_FILE, read_json_object
from activelabel.datasets.options import PARTS
from activelabel.datasets.store import DatasetStore
from activelabel.exporting.coco import coco_document
from activelabel.exporting.csv_manifest import MANIFEST_NAME, manifest_csv
from activelabel.exporting.tracks import TRACK_FORMATS, TrackVideo, frame_file, track_texts, track_videos
from activelabel.exporting.yolo import data_yaml, label_lines, numbered_names
from activelabel.images.manifest import ImageRecord, Manifest
from activelabel.labels.model import Label
from activelabel.labels.tasks import Task

FORMATS = ("yolo", "coco", "csv", *TRACK_FORMATS)
#: Folder of the workspace where the zips of the exports are written (emptied when the server starts).
EXPORTS_DIR = Path("tmp") / "exports"
#: Hours a finished export stays downloadable (older zips are removed when the next export starts).
EXPORT_KEEP_HOURS = 6
#: Receives ``(images written, images in all)`` while a zip is written.
ExportProgress = Callable[[int, int], None]
_UNSAFE = re.compile(r'[<>:"\\|?*\x00-\x1f]')
#: Folder names left out of an image name: Ultralytics finds a label by swapping the last ``/images/`` of the
#: image path for ``/labels/``, so one of them inside the name would send it to a folder that does not exist.
_LAYOUT_FOLDERS = frozenset({"images", "labels"})


@dataclass(frozen=True)
class ExportItem:
    """One image of the export.

    Attributes:
        record: the image of the project.
        group: the part or fold it belongs to.
        name: its path inside the folder of the group (inside the folder of its class in classification).
        labels: its labels in the version.
    """

    record: ImageRecord
    group: str
    name: str
    labels: list[Label]


def _clean(name: str) -> str:
    """A relative file name that every system accepts.

    Args:
        name: a name as uploaded (``a/b.jpg``).

    Returns:
        The name with ``/`` separators, without ``..`` parts, without ``images``/``labels`` folders (a YOLO
        dataset imported with its layout) and without characters that Windows refuses.
    """
    parts = [_UNSAFE.sub("_", p).strip(" .") for p in norm_name(name).split("/")]
    kept = [p for p in parts if p and p != ".."]
    return "/".join([p for p in kept[:-1] if p.lower() not in _LAYOUT_FOLDERS] + kept[-1:])


def _unique(name: str, taken: set[str], keep: str, file: bool = True) -> str:
    """The name, with ``keep`` added before its extension when ``taken`` has it already (ignoring case).

    A file is compared without its extension, because its label file (``a.txt``) is named after it: ``a.jpg``
    and ``a.png`` in one folder would share one.

    Args:
        name: the wanted relative name.
        taken: the lowercase names given so far; the result is added to it.
        keep: text that tells this name from the other (the image id).
        file: whether ``name`` is a file name (a folder name has no extension).

    Returns:
        A name nobody has.
    """
    stem, dot, suffix = name.rpartition(".") if file and "." in name.rsplit("/", 1)[-1] else (name, "", "")
    result = name
    if stem.lower() in taken:
        result = f"{stem}_{keep}{dot}{suffix}"
        stem = f"{stem}_{keep}"
    taken.add(stem.lower())
    return result


def _image_name(record: ImageRecord, flat: bool) -> str:
    """The name an image gets in the zip: the one it was uploaded with, with an image extension.

    Args:
        record: the image.
        flat: drop the sub-folders of the name (classification folders hold the images of one class).

    Returns:
        The relative name.
    """
    name = _clean(record.name) or record.id
    if flat:
        name = name.rsplit("/", 1)[-1]
    if Path(name).suffix.lower() not in IMAGE_SUFFIXES:
        name += Path(record.file).suffix or ".jpg"
    return name


def _class_folders(classes: list[str]) -> dict[str, str]:
    """The folder of each class in a classification export.

    Args:
        classes: the class names.

    Returns:
        The class name to a folder name that is safe in a path and differs from the others (ignoring case).
    """
    taken: set[str] = set()
    folders: dict[str, str] = {}
    for position, name in enumerate(classes):
        base = _UNSAFE.sub("_", name.replace("/", "_")).strip(" .") or "class"
        folders[name] = _unique(base, taken, str(position), file=False)
    return folders


def groups_of(data: dict[str, Any]) -> dict[str, list[str]]:
    """The groups of image ids a version is exported in (those with images).

    Args:
        data: the stored version.

    Returns:
        ``train``, ``val`` and ``test``; for a K-fold version ``fold_1``... and ``test``.
    """
    parts, folds = data["parts"], data.get("folds")
    groups = (
        {p: list(parts.get(p, [])) for p in PARTS}
        if folds is None
        else {
            **{f"fold_{n}": list(ids) for n, ids in enumerate(folds, 1)},
            "test": list(parts.get("test", [])),
        }
    )
    return {g: ids for g, ids in groups.items() if ids}


def _refuse(task: Task, fmt: str) -> None:
    """Refuse a format that cannot hold the task.

    Args:
        task: the task of the version.
        fmt: one of ``FORMATS``.

    Raises:
        CodedError: the format is unknown (``export_format_invalid``), the task is regression in YOLO or COCO
            (``export_regression``), another task in CSV (``export_csv_regression``) or classification in COCO
            (``export_coco_classification``), a task other than detection in MOT or CVAT for video
            (``export_tracks_detection``).
    """
    if fmt not in FORMATS:
        raise CodedError("export_format_invalid", "The format must be yolo, coco, csv, mot or cvat_video.")
    if fmt in TRACK_FORMATS:
        if task is not Task.DETECTION:
            raise CodedError(
                "export_tracks_detection",
                "MOT and CVAT for video hold boxes: only a detection version exports to them.",
            )
        return
    if fmt in task.capabilities.export_formats:  # the formats of the task live in one place (#1915)
        return
    if task is Task.REGRESSION:
        raise CodedError(
            "export_regression",
            "YOLO and COCO have no place for a number per image: export a regression version as CSV.",
        )
    if fmt == "csv":
        raise CodedError(
            "export_csv_regression",
            "The CSV export holds one number per image and target: only a regression version has them.",
        )
    raise CodedError(
        "export_coco_classification",
        "COCO has no label for a whole image: export a classification version as YOLO.",
    )


def check_format(task: Task, fmt: str) -> None:
    """Refuse a format that cannot hold the task, before an export starts (see :func:`_refuse`).

    Args:
        task: the task of what is exported.
        fmt: one of ``FORMATS``.
    """
    _refuse(task, fmt)


def _files_in(folder: Path) -> set[str]:
    """The names of the files of a folder, as the file system compares them (case left aside on Windows).

    Args:
        folder: The folder.

    Returns:
        The names; empty when the folder cannot be listed.
    """
    try:
        with os.scandir(folder) as entries:
            return {os.path.normcase(e.name) for e in entries if e.is_file()}
    except OSError:
        return set()


def _missing(
    manifest: Manifest, records: dict[str, ImageRecord], ids: list[str], with_images: bool
) -> list[str]:
    """The images of a version that are gone from the project (or whose file is gone, with the images).

    Each folder of image files is listed once: a check per file took about 10 s for 20,000 images on
    Windows, and the check runs before the export, when it starts and again in its job (#3140).

    Args:
        manifest: The images of the project.
        records: Its records by id.
        ids: The images of the version.
        with_images: Whether the image files go into the zip (they must then exist).

    Returns:
        The ids missing.
    """
    listed: dict[str, set[str]] = {}
    missing = []
    for image_id in ids:
        record = records.get(image_id)
        if record is None:
            missing.append(image_id)
            continue
        if not with_images:
            continue
        plain = normalise_relative(record.file)
        if plain is None:
            manifest.file_path(record)  # raises image_path_unsafe, as reading the file would
            continue
        parent, _, name = plain.rpartition("/")
        names = listed.get(parent)
        if names is None:
            names = listed[parent] = _files_in(manifest.project_dir / parent)
        if os.path.normcase(name) not in names:
            missing.append(image_id)
    return missing


def _checked(
    project_dir: Path, data: dict[str, Any], with_images: bool
) -> tuple[dict[str, list[str]], dict[str, ImageRecord]]:
    """The groups of a version, once checked that it has images and that they are all still in the project.

    Args:
        project_dir: folder of the project.
        data: the stored version (its labels are not needed).
        with_images: whether the image files are going into the zip (they must then exist).

    Returns:
        The groups (see :func:`groups_of`) and the records of the project by id (shared: do not change them).

    Raises:
        CodedError: the version has no images (``export_empty``) or some of them are gone from the project
            (``export_images_missing``).
    """
    groups = groups_of(data)
    if not groups:
        raise CodedError("export_empty", "This version has no images to export.")
    manifest = Manifest(project_dir)
    records = {r.id: r for r in manifest.all_readonly()}
    missing = _missing(manifest, records, [i for ids in groups.values() for i in ids], with_images)
    if missing:
        raise CodedError(
            "export_images_missing",
            f"{len(missing)} image(s) of this version are no longer in the project.",
            count=len(missing),
        )
    return groups, records


def _items(project_dir: Path, data: dict[str, Any], task: Task, with_images: bool) -> list[ExportItem]:
    """The images of a version with their names in the zip.

    Args:
        project_dir: folder of the project.
        data: the stored version.
        task: the task of the version.
        with_images: whether the image files are going into the zip (they must then exist).

    Returns:
        The items, group by group.

    Raises:
        CodedError: see :func:`_checked`.
    """
    groups, records = _checked(project_dir, data, with_images)
    classification = task is Task.CLASSIFICATION
    folder = _class_folders(data["classes"]) if classification else {}
    items: list[ExportItem] = []
    for group, ids in groups.items():
        taken: set[str] = set()
        for image_id in ids:
            labels = [Label.from_dict(d) for d in data["labels"].get(image_id, [])]
            record = records[image_id]
            name = _image_name(record, flat=classification)
            if classification:
                name = f"{folder[labels[0].label]}/{name}"
            items.append(ExportItem(record, group, _unique(name, taken, record.id[:8]), labels))
    return items


def _keypoints(items: list[ExportItem]) -> int:
    """Points per object of a keypoints version.

    Args:
        items: the images of the version.

    Returns:
        The number of points of the first object that has points.
    """
    return next((len(lb.keypoints) for it in items for lb in it.labels if lb.keypoints), 0)


def _yolo_files(task: Task, data: dict[str, Any], items: list[ExportItem]) -> dict[str, str]:
    """The text files of a YOLO export.

    Args:
        task: the task of the version.
        data: the stored version.
        items: the images of the version.

    Returns:
        Path in the zip to text: one label file per image and the ``data.yaml`` file(s); nothing for
        classification (its labels are the folders).
    """
    if task is Task.CLASSIFICATION:
        return {}
    classes, source = data["classes"], data.get("yolo_names") or []
    points = _keypoints(items) if task is Task.KEYPOINTS else 0
    files = {
        f"labels/{it.group}/{it.name.rsplit('.', 1)[0]}.txt": "".join(
            f"{line}\n" for line in label_lines(task, it.labels, classes, points, source)
        )
        for it in items
    }
    names = numbered_names(classes, source)
    groups = list(groups_of(data))
    folds = [g for g in groups if g.startswith("fold_")]
    test = {"test": "images/test"} if "test" in groups else {}
    if not folds:
        files["data.yaml"] = data_yaml(
            {g: f"images/{g}" for g in groups}, names, points, data.get("keypoints")
        )
    for fold in folds:
        train = [f"images/{g}" for g in folds if g != fold]
        parts: dict[str, str | list[str]] = {"val": f"images/{fold}", **test}
        if train:
            parts = {"train": train if len(train) > 1 else train[0], **parts}
        files[f"data_{fold}.yaml"] = data_yaml(parts, names, points, data.get("keypoints"))
    return files


def _coco_files(task: Task, data: dict[str, Any], items: list[ExportItem]) -> dict[str, str]:
    """The JSON files of a COCO export.

    Args:
        task: the task of the version.
        data: the stored version.
        items: the images of the version.

    Returns:
        Path in the zip to JSON text: one ``instances_<group>.json`` per group.
    """
    points = _keypoints(items) if task is Task.KEYPOINTS else 0
    files = {}
    for group in groups_of(data):
        rows = [(it.name, it.record.width, it.record.height, it.labels) for it in items if it.group == group]
        document = coco_document(
            task, rows, data["classes"], points, data.get("keypoints"), data.get("attributes")
        )
        files[f"annotations/instances_{group}.json"] = json.dumps(document, ensure_ascii=False, indent=1)
    return files


def _csv_files(task: Task, data: dict[str, Any], items: list[ExportItem]) -> dict[str, str]:
    """The manifest of a CSV export.

    Args:
        task: the task of the version (regression).
        data: the stored version (its classes are the targets).
        items: the images of the version.

    Returns:
        ``{"manifest.csv": text}``.
    """
    rows = ((it.name, it.group, it.labels) for it in items)
    return {MANIFEST_NAME: manifest_csv(rows, data["classes"])}


_TEXTS = {"yolo": _yolo_files, "coco": _coco_files, "csv": _csv_files}


def _summary(
    data: dict[str, Any], task: Task, records: list[ImageRecord], fmt: str, with_images: bool
) -> dict[str, Any]:
    """What an export holds.

    Args:
        data: the stored version.
        task: its task.
        records: its images.
        fmt: one of ``FORMATS``.
        with_images: whether the image files go into the zip.

    Returns:
        ``{format, type, images, groups, size_bytes}``: the images per group and the size of the image files
        (0 without images).
    """
    return {
        "format": fmt,
        "type": task.value,
        "images": len(records),
        "groups": {g: len(ids) for g, ids in groups_of(data).items()},
        "size_bytes": sum(r.size_bytes for r in records) if with_images else 0,
    }


def check_export(project_dir: Path, number: int, fmt: str, with_images: bool = True) -> dict[str, Any]:
    """What an export would contain, without writing it (and the same refusals).

    Args:
        project_dir: folder of the project.
        number: number of the dataset version.
        fmt: one of ``FORMATS``.
        with_images: whether the image files go into the zip.

    Returns:
        ``{format, type, images, groups, size_bytes}`` (see :func:`_summary`).

    Raises:
        DatasetNotFound: unknown version.
        CodedError: see :func:`export_version`.
    """
    store = DatasetStore(project_dir)
    data = store.read_without_labels(number)  # the labels are not counted: not 100,000 boxes read (#3244)
    task = Task(data["type"])
    _refuse(task, fmt)
    if fmt in TRACK_FORMATS:
        return _track_summary(data, fmt, _track_plan(project_dir, data, with_images), with_images)
    groups, records = _checked(project_dir, data, with_images)
    return _summary(data, task, [records[i] for ids in groups.values() for i in ids], fmt, with_images)


def export_version(
    project_dir: Path,
    number: int,
    fmt: str,
    target: Path,
    with_images: bool = True,
    progress: ExportProgress | None = None,
) -> dict[str, Any]:
    """Write a dataset version as a zip.

    Args:
        project_dir: folder of the project.
        number: number of the dataset version.
        fmt: one of ``FORMATS``.
        target: the zip file to write.
        with_images: put the image files in the zip (False: only the labels).
        progress: told ``(images written, images in all)`` after the labels and after each image; it may raise
            to stop the export (the zip is then removed).

    Returns:
        The same summary as :func:`check_export`.

    Raises:
        DatasetNotFound: unknown version.
        CodedError: unknown format (``export_format_invalid``), a task the format cannot hold
            (``export_regression``, ``export_csv_regression``, ``export_coco_classification``), a version
            without images
            (``export_empty``) or whose images left the project (``export_images_missing``).
        OSError: an image could not be read or the zip could not be written (the zip is then removed).
    """
    data = DatasetStore(project_dir).read(number)
    return export_data(project_dir, data, fmt, target, with_images, progress)


def export_data(
    project_dir: Path,
    data: dict[str, Any],
    fmt: str,
    target: Path,
    with_images: bool = True,
    progress: ExportProgress | None = None,
) -> dict[str, Any]:
    """Write images and labels laid out like a stored version as a zip (a version, or a selection of images).

    Args:
        project_dir: folder of the project.
        data: the version, or what stands for one (``type``, ``classes``, ``parts``, ``labels``, and
            ``keypoints``, ``attributes`` and ``folds`` when there are some; ``yolo_names``, the names of the
            YOLO source by number, read from the project when left out).
        fmt: one of ``FORMATS``.
        target: the zip file to write.
        with_images: put the image files in the zip (False: only the labels).
        progress: told ``(images written, images in all)`` after the labels and after each image; it may raise
            to stop the export (the zip is then removed).

    Returns:
        The same summary as :func:`check_export`.

    Raises:
        CodedError: see :func:`export_version`.
        OSError: an image could not be read or the zip could not be written (the zip is then removed).
    """
    task = Task(data["type"])
    _refuse(task, fmt)
    if fmt in TRACK_FORMATS:
        return _export_tracks(project_dir, data, fmt, target, with_images, progress or ignore_progress)
    if (
        fmt == "yolo" and "yolo_names" not in data
    ):  # the numbers of the YOLO source, kept by the project (#4284)
        source = read_json_object(project_dir / PROJECT_FILE).get("yolo_names") or []
        data = {**data, "yolo_names": source}
    items = _items(project_dir, data, task, with_images)
    texts = _TEXTS[fmt](task, data, items)
    try:
        _write_zip(
            Manifest(project_dir), task, items, texts, target, with_images, progress or ignore_progress
        )
    except BaseException:
        target.unlink(missing_ok=True)  # a failed export (missing file, full disk...) leaves no partial zip
        raise
    return _summary(data, task, [it.record for it in items], fmt, with_images)


def _write_zip(
    manifest: Manifest,
    task: Task,
    items: list[ExportItem],
    texts: dict[str, str],
    target: Path,
    with_images: bool,
    progress: ExportProgress,
) -> None:
    """Write the zip of an export.

    Args:
        manifest: the images of the project.
        task: the task of the version.
        items: the images of the version.
        texts: path in the zip to text (the label files).
        target: the zip file to write.
        with_images: put the image files in the zip.
        progress: told ``(images written, images in all)`` after the labels and after each image.
    """
    folder = "" if task is Task.CLASSIFICATION else "images/"
    files = [(it.record, f"{folder}{it.group}/{it.name}") for it in items]
    _write_files(manifest, texts, files, target, with_images, progress)


def _write_files(
    manifest: Manifest,
    texts: dict[str, str],
    files: list[tuple[ImageRecord, str]],
    target: Path,
    with_images: bool,
    progress: ExportProgress,
) -> None:
    """Write the text files and the images of an export into its zip.

    Args:
        manifest: the images of the project.
        texts: path in the zip to text (the label files).
        files: each image with its path in the zip.
        target: the zip file to write.
        with_images: put the image files in the zip.
        progress: told ``(images written, images in all)`` after the labels and after each image.
    """
    total = len(files) if with_images else 0
    with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as archive:
        for path, text in texts.items():
            archive.writestr(path, text)
        progress(0, total)
        if with_images:
            for done, (record, path) in enumerate(files, start=1):
                archive.write(manifest.file_path(record), path, zipfile.ZIP_STORED)
                progress(done, total)


def _track_plan(project_dir: Path, data: dict[str, Any], with_images: bool) -> list[TrackVideo]:
    """The videos of a version exported with their tracks (MOT or CVAT for video).

    Args:
        project_dir: folder of the project.
        data: the stored version (its labels may be left out: the videos then have no boxes).
        with_images: whether the image files are going into the zip (they must then exist).

    Returns:
        The videos its frames come from, each with its frames in the order of the video.

    Raises:
        CodedError: see :func:`_checked`; ``export_no_video`` when no image of the version is a frame of a
            video.
    """
    groups, records = _checked(project_dir, data, with_images)
    chosen = [records[i] for ids in groups.values() for i in ids]
    stored = data.get("labels") or {}
    labels = {i: [Label.from_dict(d) for d in stored.get(i, [])] for i in stored}
    videos = track_videos(project_dir, chosen, labels, data["classes"], records.values())
    if not videos:
        raise CodedError(
            "export_no_video",
            "No image of this version is a frame of a video: MOT and CVAT for video write the frames of a "
            "video.",
        )
    return videos


def _track_summary(
    data: dict[str, Any], fmt: str, videos: list[TrackVideo], with_images: bool
) -> dict[str, Any]:
    """What an export of tracks holds.

    Args:
        data: the stored version.
        fmt: ``mot`` or ``cvat_video``.
        videos: its videos (see :func:`_track_plan`).
        with_images: whether the image files go into the zip.

    Returns:
        ``{format, type, images, groups, size_bytes}``, the groups being the folders of the videos.
    """
    records = [frame.record for video in videos for frame in video.frames]
    return {
        "format": fmt,
        "type": data["type"],
        "images": len(records),
        "groups": {video.folder: len(video.frames) for video in videos},
        "size_bytes": sum(r.size_bytes for r in records) if with_images else 0,
    }


def _export_tracks(
    project_dir: Path,
    data: dict[str, Any],
    fmt: str,
    target: Path,
    with_images: bool,
    progress: ExportProgress,
) -> dict[str, Any]:
    """Write the frames of each video of a version with their tracks as a zip (MOT or CVAT for video).

    Args:
        project_dir: folder of the project.
        data: the stored version.
        fmt: ``mot`` or ``cvat_video``.
        target: the zip file to write.
        with_images: put the frames in the zip (False: only the track files).
        progress: told ``(images written, images in all)``; it may raise to stop the export.

    Returns:
        The summary of :func:`_track_summary`.

    Raises:
        CodedError: see :func:`_track_plan`.
        OSError: an image could not be read or the zip could not be written (the zip is then removed).
    """
    videos = _track_plan(project_dir, data, with_images)
    stamp = datetime.now(UTC).isoformat(timespec="seconds")
    texts: dict[str, str] = {}
    for video in videos:
        texts.update(track_texts(video, fmt, data["classes"], stamp))
    files = [
        (frame.record, f"{video.folder}/{frame_file(fmt, frame.number, Path(frame.record.file).suffix)}")
        for video in videos
        for frame in video.frames
    ]
    try:
        _write_files(Manifest(project_dir), texts, files, target, with_images, progress)
    except BaseException:
        target.unlink(missing_ok=True)  # a failed export leaves no partial zip
        raise
    return _track_summary(data, fmt, videos, with_images)


def exports_dir(workspace: Path) -> Path:
    """The folder where the zips of the exports are written, created when missing.

    Args:
        workspace: the workspace folder.

    Returns:
        ``<workspace>/tmp/exports``.
    """
    folder = workspace / EXPORTS_DIR
    folder.mkdir(parents=True, exist_ok=True)
    return folder


def drop_old_exports(workspace: Path, hours: float = EXPORT_KEEP_HOURS) -> None:
    """Remove the zips of exports finished more than ``hours`` ago.

    Args:
        workspace: the workspace folder.
        hours: how long a zip is kept after it was last written.
    """
    limit = time.time() - hours * 3600
    for path in (workspace / EXPORTS_DIR).glob("*.zip"):
        try:
            if path.stat().st_mtime < limit:
                path.unlink()
        except OSError:  # being downloaded (Windows) or already gone: the next export or start-up removes it
            continue


def clear_exports(workspace: Path) -> None:
    """Remove the zips a previous server left behind (called when the server starts).

    Args:
        workspace: the workspace folder.
    """
    shutil.rmtree(workspace / EXPORTS_DIR, ignore_errors=True)
