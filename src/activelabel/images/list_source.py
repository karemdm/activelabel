"""Where the image list reads a project: the JSON files kept in memory, or the index (#3646).

Once ``images.json`` and ``annotations.json`` were read, the list works from the parsed files kept in memory
(:meth:`~activelabel.images.manifest.Manifest.all_readonly`, the memo of the label facts). Right after a start
of the server nothing is kept yet, and parsing both files of 50,000 images takes seconds: the list then reads
the index (:mod:`activelabel.images.list_index`), which gives every image with only the fields the filters
and the order look at, and the full record and labels of the page alone. The files are not read into memory
in the background: parsing a large JSON file holds the interpreter for seconds, and every request would wait.
"""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass
from pathlib import Path

from activelabel.images import filters, list_index, list_snapshot
from activelabel.images.manifest import ImageRecord, Manifest
from activelabel.labels import model as labels_model
from activelabel.labels.in_progress import in_progress_ids, load_in_progress
from activelabel.labels.model import AnnotationSet


@dataclass
class ListSource:
    """The images and labels one request of the image list reads.

    Attributes:
        project_dir: Folder of the project.
        manifest: The images of the project.
        snapshot: The index to read instead of the JSON files (None: the files).
    """

    project_dir: Path
    manifest: Manifest
    snapshot: list_snapshot.Snapshot | None = None

    def records(self) -> list[ImageRecord]:
        """Every image, in the order of the project (shared: do not change them).

        Returns:
            The records; from the index, only the fields the filters and the order look at.
        """
        if self.snapshot is not None:
            return self.snapshot.light_records()
        return self.manifest.all_readonly()

    def facts(self, ids: Iterable[str]) -> dict[str, filters.Facts]:
        """The label facts of some images, with whether each is in progress (tags not set).

        Args:
            ids: The images.

        Returns:
            Image id to its facts.
        """
        if self.snapshot is not None:
            found = self.snapshot.facts(ids)
            listed = load_in_progress(self.project_dir)
            drawing = (listed & self.snapshot.drawn()) if listed else set()
            return filters.with_drawing(found, drawing & found.keys())
        annotations = labels_model.load_annotations_readonly(self.project_dir)
        found = filters.facts_for(annotations, ids)
        if annotations is None:
            return found
        return filters.with_drawing(found, in_progress_ids(self.project_dir, annotations.images, found))

    def page(self, records: list[ImageRecord]) -> tuple[list[ImageRecord], AnnotationSet | None]:
        """The full records and the labels of the images of a page.

        Args:
            records: The images of the page (from :meth:`records`).

        Returns:
            Their full records, in the same order, and the labels (the project's, or the page's from the
            index; None without labels).
        """
        if self.snapshot is not None:
            return self.snapshot.page([r.id for r in records])
        return records, labels_model.load_annotations_readonly(self.project_dir)

    def names(self, ids: Iterable[str]) -> dict[str, str]:
        """The file names of some images.

        Args:
            ids: The images.

        Returns:
            Image id to its name.
        """
        if self.snapshot is not None:
            return self.snapshot.names(ids)
        return self.manifest.names(ids)


def open_source(project_dir: Path, manifest: Manifest, index_ok: bool = True) -> ListSource:
    """The source of one request: the index while the files are not kept in memory and it matches them.

    Args:
        project_dir: Folder of the project.
        manifest: The images of the project.
        index_ok: False when the request needs what only the files have.

    Returns:
        The source.
    """
    if not index_ok or (manifest.records_kept() and labels_model.annotations_kept(project_dir)):
        return ListSource(project_dir, manifest)
    return ListSource(project_dir, manifest, list_index.open_fresh(project_dir))
