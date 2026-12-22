"""Integrity check of a project: what its records point to that is no longer there.

:func:`check_project` reads and never writes. It finds:

- images whose original file is gone from the project folder (deleted or moved outside the app);
- dataset versions with images that left the project (a deleted task or image, #875) or whose file is gone;
- annotations of image ids the project does not have;
- poses with another number of points than the project's named points (#992);
- files in ``images/`` that no image record points to, as a package without its image list leaves (#1683);
- tasks that list image ids the project does not have (#1683);
- thumbnails of image ids the project does not have (left in the thumbnail cache).

The report is a plain dict (:meth:`IntegrityReport.as_dict`), so the API and a diagnostic package can carry it
as it is. :func:`rebuild_thumbnails` is the one repair made here (the thumbnails are only a cache); the
web layer removes the images without file, as it also handles the dataset versions that use them.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from activelabel.core.storage import read_json
from activelabel.datasets.store import DatasetNotFound, DatasetStore
from activelabel.images.ingest import thumbnail
from activelabel.images.manifest import Manifest
from activelabel.jobs.jobs import Progress
from activelabel.labels.model import (
    KEYPOINTS_COUNT_MISMATCH,
    AnnotationSet,
    geometry_problem,
    load_annotations_readonly,
)
from activelabel.labels.tasks import Task
from activelabel.workspace.projects import Project
from activelabel.workspace.tasks_store import TaskStore


@dataclass
class VersionProblem:
    """A dataset version that cannot be used as it was frozen.

    Attributes:
        version: number of the version.
        not_in_project: ids of its images that left the project.
        missing_files: ids of its images still in the project whose file is gone.
    """

    version: int
    not_in_project: list[str] = field(default_factory=list)
    missing_files: list[str] = field(default_factory=list)

    def as_dict(self) -> dict[str, Any]:
        """JSON-ready form.

        Returns:
            ``{version, not_in_project, missing_files}``.
        """
        return {
            "version": self.version,
            "not_in_project": self.not_in_project,
            "missing_files": self.missing_files,
        }


@dataclass
class IntegrityReport:
    """What the integrity check found in one project.

    Attributes:
        images: how many images the project has (excluded ones included).
        missing_files: ``{id, name}`` of the images whose original file is gone.
        versions: the dataset versions with problems, by number.
        orphan_annotations: image ids that have annotations but are not in the project.
        point_count_mismatch: image ids with a pose whose number of points is not the project's (its named
            points); the dataset split leaves those poses out.
        orphan_files: paths (inside the project folder) of files in ``images/`` no image record points to.
        tasks_missing_images: ``{id, name, missing}`` of the tasks that list images the project does not have.
        orphan_thumbnails: how many thumbnails belong to no image of the project.
    """

    images: int = 0
    missing_files: list[dict[str, str]] = field(default_factory=list)
    versions: list[VersionProblem] = field(default_factory=list)
    orphan_annotations: list[str] = field(default_factory=list)
    point_count_mismatch: list[str] = field(default_factory=list)
    orphan_files: list[str] = field(default_factory=list)
    tasks_missing_images: list[dict[str, Any]] = field(default_factory=list)
    orphan_thumbnails: int = 0

    @property
    def ok(self) -> bool:
        """True when nothing points to a missing image or file (stray thumbnails do not count: only cache)."""
        found = (
            self.missing_files,
            self.versions,
            self.orphan_annotations,
            self.point_count_mismatch,
            self.orphan_files,
            self.tasks_missing_images,
        )
        return not any(found)

    def as_dict(self) -> dict[str, Any]:
        """JSON-ready form.

        Returns:
            ``{ok, images, missing_files, versions, orphan_annotations, point_count_mismatch,
            orphan_files, tasks_missing_images, orphan_thumbnails}``.
        """
        return {
            "ok": self.ok,
            "images": self.images,
            "missing_files": self.missing_files,
            "versions": [v.as_dict() for v in self.versions],
            "orphan_annotations": self.orphan_annotations,
            "point_count_mismatch": self.point_count_mismatch,
            "orphan_files": self.orphan_files,
            "tasks_missing_images": self.tasks_missing_images,
            "orphan_thumbnails": self.orphan_thumbnails,
        }


def _version_problems(project_dir: Path, known: set[str], missing: set[str]) -> list[VersionProblem]:
    """The dataset versions with images out of the project or without file.

    Args:
        project_dir: folder of the project.
        known: ids of the images the project has.
        missing: ids of the project's images whose file is gone.

    Returns:
        One problem per affected version, oldest first.
    """
    store = DatasetStore(project_dir)
    out = []
    for summary in reversed(store.versions(stale=False)):
        try:
            ids = list(dict.fromkeys(store.image_ids(summary["version"])))
        except DatasetNotFound:  # deleted while the check ran
            continue
        problem = VersionProblem(
            summary["version"],
            not_in_project=[i for i in ids if i not in known],
            missing_files=[i for i in ids if i in missing],
        )
        if problem.not_in_project or problem.missing_files:
            out.append(problem)
    return out


def _stray_thumbnails(project_dir: Path, known: set[str]) -> list[Path]:
    """The cached thumbnails that belong to no image of the project.

    Args:
        project_dir: folder of the project.
        known: ids of the images the project has.

    Returns:
        The ``thumbs/<id>.jpg`` files whose id is not in the project.
    """
    thumbs = project_dir / "thumbs"
    if not thumbs.is_dir():
        return []
    return [p for p in thumbs.glob("*.jpg") if p.stem not in known]


def _orphan_files(manifest: Manifest, records: dict[str, Any]) -> list[str]:
    """The files of ``images/`` that no image record points to.

    Args:
        manifest: the images of the project.
        records: the image records by id.

    Returns:
        Their paths relative to the project folder, sorted.
    """
    folder = manifest.project_dir / "images"
    if not folder.is_dir():
        return []
    used = {p.resolve() for r in records.values() if (p := manifest.stored_file(r))}
    return sorted(
        path.relative_to(manifest.project_dir).as_posix()
        for path in folder.rglob("*")
        if path.is_file() and path.resolve() not in used
    )


def _tasks_missing_images(project_dir: Path, known: set[str]) -> list[dict[str, Any]]:
    """The tasks that list images the project does not have.

    Args:
        project_dir: folder of the project.
        known: ids of the images the project has.

    Returns:
        ``{id, name, missing}`` per task, ``missing`` being how many of its images are not in the project.
    """
    out = []
    for task in TaskStore(project_dir).load():
        missing = sum(1 for image_id in task.images if image_id not in known)
        if missing:
            out.append({"id": task.id, "name": task.name, "missing": missing})
    return out


def keypoint_mismatches(project_dir: Path, annotations: AnnotationSet) -> list[str]:
    """Ids of the images with a pose whose number of points is not the one of the project's named points.

    Args:
        project_dir: folder of the project (its ``project.json`` holds the point names).
        annotations: the project's labels.

    Returns:
        The ids, sorted; empty when the project has no named points or its labels are of another task.
    """
    data = read_json(project_dir / "project.json")
    points = Project.from_dict(data).keypoint_count() if data else None
    if points is None or annotations.task is not Task.KEYPOINTS:
        return []
    return sorted(
        image_id
        for image_id, items in annotations.images.items()
        if any(geometry_problem(Task.KEYPOINTS, lb, points) == KEYPOINTS_COUNT_MISMATCH for lb in items)
    )


def missing_file_ids(project_dir: Path) -> list[str]:
    """Ids of the images of a project whose original file is gone.

    Args:
        project_dir: folder of the project.

    Returns:
        The ids, in the order of the manifest.
    """
    manifest = Manifest(project_dir)
    return [r.id for r in manifest.load().values() if not (p := manifest.stored_file(r)) or not p.is_file()]


def check_project(project_dir: Path) -> IntegrityReport:
    """Check what the records of a project point to; nothing is changed.

    Args:
        project_dir: folder of the project.

    Returns:
        The report (empty lists when everything is in place).
    """
    manifest = Manifest(project_dir)
    records = manifest.load()
    known = set(records)
    report = IntegrityReport(images=len(records))
    missing = set(missing_file_ids(project_dir))
    report.missing_files = [{"id": r.id, "name": r.name} for r in records.values() if r.id in missing]
    report.versions = _version_problems(project_dir, known, missing)
    annotations = load_annotations_readonly(project_dir)
    if annotations:
        report.orphan_annotations = sorted(i for i in annotations.images if i not in known)
        report.point_count_mismatch = keypoint_mismatches(project_dir, annotations)
    report.orphan_files = _orphan_files(manifest, records)
    report.tasks_missing_images = _tasks_missing_images(project_dir, known)
    report.orphan_thumbnails = len(_stray_thumbnails(project_dir, known))
    return report


def rebuild_thumbnails(project_dir: Path, progress: Progress) -> dict[str, int]:
    """Delete the stray thumbnails and make the ones missing (body of the ``rebuild_thumbnails`` job).

    Thumbnails that exist are kept; images without a readable file are skipped and counted.

    Args:
        project_dir: folder of the project.
        progress: where the job reports its progress (and notices a cancel).

    Returns:
        ``{removed, made, failed}``: stray thumbnails deleted, thumbnails made, images that could not get one.
    """
    manifest = Manifest(project_dir)
    records = manifest.load()
    removed = 0
    for path in _stray_thumbnails(project_dir, set(records)):
        path.unlink(missing_ok=True)
        removed += 1
    todo = [r for r in records.values() if not (project_dir / "thumbs" / f"{r.id}.jpg").exists()]
    made = failed = 0
    progress.update(0, len(todo))
    for done, record in enumerate(todo, 1):
        try:
            thumbnail(manifest, record)
            made += 1
        except OSError:  # file gone or not decodable: the check lists it
            failed += 1
        progress.update(done)
    return {"removed": removed, "made": made, "failed": failed}


__all__ = ["IntegrityReport", "VersionProblem", "check_project", "missing_file_ids", "rebuild_thumbnails"]
