"""The caches of the workspace that App settings › Storage lists and clears (#4059, as in the CL).

Only what the app makes again by itself is here: the thumbnails of the images (made again when an image is
shown), the embeddings a computation of the map or a text search kept on the way (``similarity_parts`` and
``search_parts``; a finished map keeps its own embeddings, which are never touched) and the zips of the
exports (removed a few hours later anyway). Images, labels, versions, runs, models and the map are never
removed. A folder that is a link or a junction is never entered: its files belong to another place.
"""

from __future__ import annotations

import os
from collections.abc import Iterable
from pathlib import Path
from typing import Any

from activelabel.core.storage import THUMBS_DIR, read_json
from activelabel.curation.similarity import embedding_models
from activelabel.curation.similarity.parts import FOLDER as MAP_PARTS
from activelabel.curation.similarity.parts import SEARCH_FOLDER as SEARCH_PARTS
from activelabel.exporting.version import EXPORTS_DIR
from activelabel.training.catalog.public_models import get_public
from activelabel.training.environment import weights_cache
from activelabel.training.environment.shell import remove_tree

#: The caches ``POST /api/storage/{kind}/clear`` clears.
KINDS = (THUMBS_DIR, "embeddings", "exports")  # the thumbnails are named by their folder
#: The folders of a project that hold the embeddings kept on the way.
EMBEDDING_FOLDERS = (MAP_PARTS, SEARCH_PARTS)
THUMB_SUFFIX = ".jpg"
ZIP_SUFFIX = ".zip"


def linked(path: Path) -> bool:
    """Whether a folder is a symbolic link or a junction (its files live elsewhere).

    Args:
        path: The folder.

    Returns:
        True for a link or a junction.
    """
    return path.is_symlink() or os.path.isjunction(path)


def count_files(folder: Path, suffix: str = "") -> int:
    """How many files a folder holds, in all its subfolders.

    Args:
        folder: The folder (it may not exist).
        suffix: Only the files with this ending (all of them when empty).

    Returns:
        The number of files; 0 for a missing folder or a link.
    """
    if not folder.is_dir() or linked(folder):
        return 0
    total = 0
    for _here, _dirs, names in os.walk(folder):
        total += sum(1 for name in names if name.lower().endswith(suffix))
    return total


def _thumbs(project_dir: Path) -> list[Path]:
    """The thumbnails of a project.

    Args:
        project_dir: The project folder.

    Returns:
        The ``thumbs/<id>.jpg`` files (none when the folder is a link).
    """
    folder = project_dir / THUMBS_DIR
    if not folder.is_dir() or linked(folder):
        return []
    with os.scandir(folder) as entries:
        return [
            Path(e.path)
            for e in entries
            if e.name.endswith(THUMB_SUFFIX) and e.is_file(follow_symlinks=False)
        ]


def embedding_files(project_dir: Path) -> int:
    """How many files of embeddings kept on the way a project holds.

    Args:
        project_dir: The project folder.

    Returns:
        The files under ``similarity_parts`` and ``search_parts``.
    """
    return sum(count_files(project_dir / name) for name in EMBEDDING_FOLDERS)


def model_name(key: str) -> str:
    """The name of a model whose weights the cache recorded.

    Args:
        key: An embedding model key, or ``public:<id>`` for a public model.

    Returns:
        Its name on screen; the key itself for a model this version does not know.
    """
    if key.startswith("public:"):
        public = get_public(key.removeprefix("public:"))
        return public.label if public else key
    try:
        return embedding_models.get(key).label
    except ValueError:
        return key


def weights_models(workspace: Path) -> list[dict[str, str]]:
    """The models whose weights a finished job left in the weights cache.

    Args:
        workspace: The workspace folder.

    Returns:
        ``{id, name}`` per model, by name; empty when the cache holds no weights file.
    """
    cache = weights_cache.cache_dir(workspace)
    keys = read_json(cache / weights_cache.MODELS_FILE, [])
    if not isinstance(keys, list) or not weights_cache.weight_files(cache):
        return []
    models = [{"id": str(key), "name": model_name(str(key))} for key in keys if isinstance(key, str)]
    return sorted(models, key=lambda m: m["name"].lower())


def report(workspace: Path, projects: Iterable[tuple[int, str, Path]]) -> dict[str, Any]:
    """What the caches hold and where they are.

    Args:
        workspace: The workspace folder.
        projects: ``(id, name, folder)`` of each project (not those in the Trash).

    Returns:
        ``files`` (how many files each kind holds), ``embeddings`` (``{id, name, files}`` per project that
        holds some), ``weights`` (the models of the weights cache) and ``paths`` (the folder of the data, of
        the weights cache and of the export zips).
    """
    listed = list(projects)
    embeddings = [
        {"id": pid, "name": name, "files": files}
        for pid, name, folder in listed
        if (files := embedding_files(folder))
    ]
    exports = workspace / EXPORTS_DIR
    return {
        "files": {
            THUMBS_DIR: sum(len(_thumbs(folder)) for _pid, _name, folder in listed),
            "embeddings": sum(p["files"] for p in embeddings),
            "exports": count_files(exports, ZIP_SUFFIX),
        },
        "embeddings": embeddings,
        "weights": weights_models(workspace),
        "paths": {
            "home": str(workspace),
            "weights": str(weights_cache.cache_dir(workspace)),
            "exports": str(exports),
        },
    }


def _unlink(paths: Iterable[Path]) -> int:
    """Remove files, skipping the ones another program keeps open.

    Args:
        paths: The files.

    Returns:
        How many were removed.
    """
    removed = 0
    for path in paths:
        try:
            path.unlink()
        except OSError:
            continue
        removed += 1
    return removed


def clear_thumbs(project_dirs: Iterable[Path]) -> int:
    """Remove the thumbnails of the projects (each is made again when its image is shown).

    Args:
        project_dirs: The project folders.

    Returns:
        How many files were removed.
    """
    return sum(_unlink(_thumbs(folder)) for folder in project_dirs)


def clear_embeddings(project_dirs: Iterable[Path]) -> int:
    """Remove the embeddings the computations kept on the way (the next one starts from the beginning).

    Args:
        project_dirs: The project folders (one, to clear a single project).

    Returns:
        How many files were removed.
    """
    removed = 0
    for project_dir in project_dirs:
        for name in EMBEDDING_FOLDERS:
            folder = project_dir / name
            if linked(folder):
                continue
            files = count_files(folder)
            remove_tree(folder)
            removed += files - count_files(folder)
    return removed


def clear_exports(workspace: Path) -> int:
    """Remove the zips of the exports (Activity's "Download again" then asks to export again).

    A zip being downloaded (Windows keeps it open) stays.

    Args:
        workspace: The workspace folder.

    Returns:
        How many zips were removed.
    """
    folder = workspace / EXPORTS_DIR
    if not folder.is_dir() or linked(folder):
        return 0
    return _unlink(p for p in folder.iterdir() if p.is_file() and p.suffix.lower() == ZIP_SUFFIX)
