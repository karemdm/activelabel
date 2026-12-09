"""Export a whole project as one zip, to take it to another workspace (#896).

The zip holds, at its root:

* ``format.json``: the format version of the stored data (the same file a workspace keeps, see
  :mod:`activelabel.workspace.migrations`), so the import can migrate an older package or refuse a newer one;
* ``package.json``: what the package is (``kind``, the project, what it contains, the counts);
* ``project/``: the project folder as it is on disk: ``project.json``, the image list, the images, the
  annotations, the tasks, the tags, the curation decisions, the dataset versions and the link to the remote
  tool, and, when asked, the saved models and the ended runs.

Never in the package: backups, temporary files, logs, analyses that can be made again (similarity map...),
the checkpoints of the runs, a run still waiting or running, and any credential (the address of the remote
tool goes, its user and its password never: those live in the system keyring).
"""

from __future__ import annotations

import json
import os
import zipfile
from collections.abc import Callable
from functools import partial
from pathlib import Path
from typing import Any

from activelabel import __version__
from activelabel.core.constants import FINISHED
from activelabel.core.storage import FORMAT_KEY, FORMAT_VERSION, now, read_json
from activelabel.images.manifest import Manifest
from activelabel.labels.model import annotations_lock, annotations_path
from activelabel.workspace.migrations import workspace_version

PACKAGE_KIND = "activelabel-project"
PACKAGE_FILE = "package.json"
FORMAT_FILE = "format.json"
ROOT = "project"
#: Files at the top of a project folder that go in the package.
FILES = (
    "project.json",
    "images.json",
    "videos.json",
    "tags.json",
    "annotations.json",
    "tasks.json",
    "links.json",
    "curation.json",
)
#: Folders of a project that always go in the package.
FOLDERS = ("images", "videos", "thumbs", "datasets")
#: Keys that never leave the workspace, at any depth of ``links.json``.
SECRET_KEYS = frozenset(
    {"password", "passwd", "token", "username", "user", "secret", "api_key", "access_key", "credentials"}
)
CHECKPOINT = "last.pt"
#: Receives ``(files written, files in all)``; it may raise to stop the export.
Progress = Callable[[int, int], None]


def _silent(done: int, total: int) -> None:
    """Progress of an export nobody follows.

    Args:
        done: files written.
        total: files in all.
    """


def scrub(data: Any) -> Any:
    """A copy of a stored value without the keys that hold a credential.

    Args:
        data: The value read from a JSON file.

    Returns:
        The same value, the dicts without the keys of :data:`SECRET_KEYS` at any depth.
    """
    if isinstance(data, dict):
        return {k: scrub(v) for k, v in data.items() if str(k).lower() not in SECRET_KEYS}
    if isinstance(data, list):
        return [scrub(v) for v in data]
    return data


def _no_skip(path: Path) -> bool:
    """Leave no file out.

    Args:
        path: A file.

    Returns:
        False.
    """
    return False


def _tree(folder: Path, skip: Callable[[Path], bool] = _no_skip) -> list[Path]:
    """The files under a folder (links are not followed), sorted.

    Args:
        folder: The folder.
        skip: Says which files to leave out.

    Returns:
        The files, empty when the folder does not exist.
    """
    found: list[Path] = []
    for here, dirs, names in os.walk(folder):
        dirs[:] = sorted(d for d in dirs if not (Path(here) / d).is_symlink())
        found += [p for n in sorted(names) if not (p := Path(here) / n).is_symlink() and not skip(p)]
    return found


def _is_hidden(models: Path, path: Path) -> bool:
    """Whether a file of the models folder is not a model's (``.deleting-*`` and the like).

    Args:
        models: The ``models`` folder of the project.
        path: A file under it.

    Returns:
        True when the first folder or file under ``models`` starts with a dot.
    """
    return path.relative_to(models).parts[0].startswith(".")


def _is_checkpoint(path: Path) -> bool:
    """Whether a file is the checkpoint of a run.

    Args:
        path: A file.

    Returns:
        True for ``last.pt``.
    """
    return path.name == CHECKPOINT


def _ended_runs(runs: Path) -> list[Path]:
    """The files of the runs that ended, without their checkpoints.

    Args:
        runs: The ``runs`` folder of the project.

    Returns:
        The files of ``runs/counter.json`` and of each run whose status says it ended.
    """
    files = [runs / "counter.json"] if (runs / "counter.json").is_file() else []
    for folder in sorted(p for p in runs.glob("r*") if p.is_dir()):
        if (read_json(folder / "run.json", {}) or {}).get("status") in FINISHED:
            files += _tree(folder, _is_checkpoint)
    return files


def project_files(project_dir: Path, models: bool = False, runs: bool = False) -> list[Path]:
    """The files of a project that go in a package.

    Args:
        project_dir: The project folder.
        models: Also the saved models (cards, weights and exports).
        runs: Also the runs that ended.

    Returns:
        The files, sorted within each part.
    """
    files = [project_dir / name for name in FILES if (project_dir / name).is_file()]
    for name in FOLDERS:
        files += _tree(project_dir / name)
    if models:
        files += _tree(project_dir / "models", partial(_is_hidden, project_dir / "models"))
    if runs:
        files += _ended_runs(project_dir / "runs")
    return files


def _manifest(project_dir: Path, models: bool, runs: bool, files: list[Path]) -> dict[str, Any]:
    """The ``package.json`` of a package.

    Args:
        project_dir: The project folder.
        models: Whether the saved models are in it.
        runs: Whether the runs are in it.
        files: The files it holds.

    Returns:
        The manifest.
    """
    project = read_json(project_dir / "project.json", {}) or {}
    return {
        "kind": PACKAGE_KIND,
        "created": now(),
        "activelabel_version": __version__,
        "project": {"name": project.get("name", ""), "task": project.get("task", "")},
        "contents": {"models": models, "runs": runs},
        "counts": {
            "images": len(Manifest(project_dir).all()),
            "files": len(files),
            "bytes": sum(p.stat().st_size for p in files),
        },
    }


def dump(data: Any) -> str:
    """JSON text of a value, readable.

    Args:
        data: The value.

    Returns:
        The text.
    """
    return json.dumps(data, indent=1, ensure_ascii=False)


def _add(archive: zipfile.ZipFile, project_dir: Path, path: Path) -> None:
    """Put one file of the project in the zip.

    Args:
        archive: The zip.
        project_dir: The project folder.
        path: The file.
    """
    name = f"{ROOT}/{path.relative_to(project_dir).as_posix()}"
    if path == project_dir / "links.json":
        archive.writestr(name, dump(scrub(read_json(path, {}))))
    elif path == annotations_path(project_dir):
        with annotations_lock(project_dir):  # a save in the middle of the copy would give half a file
            archive.write(path, name, zipfile.ZIP_DEFLATED)
    else:
        packed = zipfile.ZIP_DEFLATED if path.suffix in (".json", ".yaml", ".txt") else zipfile.ZIP_STORED
        archive.write(path, name, packed)


def export_project(
    project_dir: Path,
    workspace: Path,
    target: Path,
    models: bool = False,
    runs: bool = False,
    progress: Progress | None = None,
) -> dict[str, Any]:
    """Write a project as a package zip.

    Args:
        project_dir: The project folder.
        workspace: The workspace folder (its format version goes in the package).
        target: The zip to write; it is removed when the export fails or is stopped.
        models: Also the saved models.
        runs: Also the runs that ended.
        progress: Told ``(files written, files in all)``; it may raise to stop the export.

    Returns:
        The ``package.json`` written.

    Raises:
        OSError: A file could not be read or the zip could not be written.
    """
    report = progress or _silent
    files = project_files(project_dir, models, runs)
    manifest = _manifest(project_dir, models, runs, files)
    version = workspace_version(workspace) or FORMAT_VERSION
    try:
        with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as archive:
            archive.writestr(FORMAT_FILE, dump({FORMAT_KEY: version}))
            archive.writestr(PACKAGE_FILE, dump(manifest))
            report(0, len(files))
            for done, path in enumerate(files, start=1):
                _add(archive, project_dir, path)
                report(done, len(files))
    except BaseException:
        target.unlink(missing_ok=True)
        raise
    return manifest
