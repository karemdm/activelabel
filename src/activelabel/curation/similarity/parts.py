"""The embeddings a computation of the map already made, kept so a run cut short goes on from them (#3437).

The worker (``workers/embed.py``) writes the rows of each batch into ``similarity_parts/<model>/part-*.npz``
as soon as it makes them, so a cancel (which kills the worker) keeps them too (#3968). A map computed again
with the same model gathers them into one part (:func:`compact`), reads them and embeds only the images
left: an image id is the hash of its content, so a kept row stays right for its image. A finished map
saves all its embeddings with the map and the parts are removed; a computation with another model removes
those of the others (they would never be read again).
"""

from __future__ import annotations

import logging
import os
import uuid
import zipfile
from pathlib import Path

import numpy as np

from activelabel.training.environment.shell import remove_tree

LOG = logging.getLogger(__name__)
FOLDER = "similarity_parts"
SEARCH_FOLDER = "search_parts"  # embeddings of a text search with another model than the map's (#3984)


def folder(project_dir: Path, model: str, root: str = FOLDER) -> Path:
    """The folder of the parts of one model.

    Args:
        project_dir: Folder of the project.
        model: Key of the model that makes the embeddings.
        root: The folder of the parts in the project: ``FOLDER`` for the map, ``SEARCH_FOLDER`` for the
            embeddings a text search made without the map (#3984).

    Returns:
        ``<root>/<model>`` in the project.
    """
    return project_dir / root / model


def kept(project_dir: Path, model: str, wanted: set[str], root: str = FOLDER) -> dict[str, np.ndarray]:
    """The rows the parts of a model hold for some images.

    A damaged part (a stop while it was written is not one: it is written beside, then moved) is skipped and
    its images are embedded again.

    Args:
        project_dir: Folder of the project.
        model: Key of the model.
        wanted: Ids of the images to embed now; rows of other images are left out.
        root: The folder of the parts (see :func:`folder`).

    Returns:
        The row (length 1) of each wanted image a part holds, by image id.
    """
    rows: dict[str, np.ndarray] = {}
    for path in sorted(folder(project_dir, model, root).glob("part-*.npz")):
        try:
            with np.load(path) as data:
                ids, vectors = [str(x) for x in data["ids"]], np.asarray(data["vectors"], dtype=np.float32)
        except (OSError, ValueError, KeyError, zipfile.BadZipFile):
            LOG.warning("Skipped the damaged embeddings part %s", path, exc_info=True)
            continue
        rows.update((image_id, row) for image_id, row in zip(ids, vectors, strict=True) if image_id in wanted)
    return rows


def compact(project_dir: Path, model: str, root: str = FOLDER) -> None:
    """Gather the parts of a model into one, so their number stays small across runs cut short (#3968).

    The new part is written beside and moved into place before the old ones are removed: a stop in between
    leaves rows twice, never none. A damaged part is skipped (its images are embedded again).

    Args:
        project_dir: Folder of the project.
        model: Key of the model.
        root: The folder of the parts (see :func:`folder`).
    """
    found = sorted(folder(project_dir, model, root).glob("part-*.npz"))
    if len(found) < 2:
        return
    rows = kept(project_dir, model, kept_ids(project_dir, model, root), root)
    if rows:
        name = f"part-{uuid.uuid4().hex}"
        partial_file = folder(project_dir, model, root) / f"{name}.tmp"
        with partial_file.open("wb") as out:
            np.savez(out, ids=np.array(list(rows)), vectors=np.stack(list(rows.values())).astype(np.float32))
        os.replace(partial_file, folder(project_dir, model, root) / f"{name}.npz")
    for path in found:
        path.unlink(missing_ok=True)


def kept_ids(project_dir: Path, model: str, root: str = FOLDER) -> set[str]:
    """The images the parts of a model hold a row for.

    Args:
        project_dir: Folder of the project.
        model: Key of the model.
        root: The folder of the parts (see :func:`folder`).

    Returns:
        Their ids; a damaged part is skipped.
    """
    ids: set[str] = set()
    if not model:
        return ids
    for path in sorted(folder(project_dir, model, root).glob("part-*.npz")):
        try:
            with np.load(path) as data:
                ids.update(str(x) for x in data["ids"])
        except (OSError, ValueError, KeyError, zipfile.BadZipFile):
            LOG.warning("Skipped the damaged embeddings part %s", path, exc_info=True)
    return ids


def keep_only(project_dir: Path, model: str | None = None) -> None:
    """Remove the parts of every model but one (all of them with ``model`` None).

    Args:
        project_dir: Folder of the project.
        model: The model whose parts stay.
    """
    root = project_dir / FOLDER
    if not root.is_dir():
        return
    for each in root.iterdir():
        if each.name != model:
            remove_tree(each)
    if model is None:
        remove_tree(root)
