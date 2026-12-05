"""Integrity check of a project: what its records point to that is no longer there.

It reads and never writes. It finds:

- images whose original file is gone from the project folder (deleted or moved outside the app);
- dataset versions with images that left the project (a deleted task or image, #875) or whose file is gone;
- annotations of image ids the project does not have;
- thumbnails of image ids the project does not have (left in the thumbnail cache).

The report is a plain dict (:meth:`IntegrityReport.as_dict`), so the API and a diagnostic package can carry it
as it is.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from activelabel.datasets import DatasetNotFound, DatasetStore
from activelabel.images.manifest import Manifest
from activelabel.labels import load_annotations_readonly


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
        orphan_thumbnails: how many thumbnails belong to no image of the project.
    """

    images: int = 0
    missing_files: list[dict[str, str]] = field(default_factory=list)
    versions: list[VersionProblem] = field(default_factory=list)
    orphan_annotations: list[str] = field(default_factory=list)
    orphan_thumbnails: int = 0

    @property
    def ok(self) -> bool:
        """True when nothing points to a missing image or file (stray thumbnails do not count: only cache)."""
        return not (self.missing_files or self.versions or self.orphan_annotations)

    def as_dict(self) -> dict[str, Any]:
        """JSON-ready form.

        Returns:
            ``{ok, images, missing_files, versions, orphan_annotations, orphan_thumbnails}``.
        """
        return {
            "ok": self.ok,
            "images": self.images,
            "missing_files": self.missing_files,
            "versions": [v.as_dict() for v in self.versions],
            "orphan_annotations": self.orphan_annotations,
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
    for summary in reversed(store.versions()):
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


def _orphan_thumbnails(project_dir: Path, known: set[str]) -> int:
    """How many cached thumbnails belong to no image of the project.

    Args:
        project_dir: folder of the project.
        known: ids of the images the project has.

    Returns:
        The count of ``thumbs/<id>.jpg`` whose id is not in the project.
    """
    thumbs = project_dir / "thumbs"
    if not thumbs.is_dir():
        return 0
    return sum(1 for p in thumbs.glob("*.jpg") if p.stem not in known)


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
    report.missing_files = [
        {"id": r.id, "name": r.name} for r in records.values() if not manifest.file_path(r).is_file()
    ]
    report.versions = _version_problems(project_dir, known, {m["id"] for m in report.missing_files})
    annotations = load_annotations_readonly(project_dir)
    if annotations:
        report.orphan_annotations = sorted(i for i in annotations.images if i not in known)
    report.orphan_thumbnails = _orphan_thumbnails(project_dir, known)
    return report


__all__ = ["IntegrityReport", "VersionProblem", "check_project"]
