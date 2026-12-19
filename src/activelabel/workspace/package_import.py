"""Import a project package (see :mod:`activelabel.workspace.package_export`) as a new project (#896).

The package is read in steps, and nothing of the workspace changes until every check has passed:

1. it must be a zip with ``format.json`` and a ``package.json`` of the right ``kind``;
2. its format version is compared with the newest one this code knows: a newer package is refused
   (``package_newer``, this code would drop the fields it does not know), an older one is migrated;
3. every path in the zip is checked before anything is written (nothing outside ``project/``, no absolute
   path, drive, ``..`` or link) and the size it will take is checked against a limit and the free disk;
4. it is unpacked into a temporary folder shaped like a workspace, migrated there with
   :func:`activelabel.workspace.migrations.migrate`, and only then moved into the projects folder under a new
   id, as a project made with :meth:`~activelabel.workspace.projects.ProjectStore.create` (the id of the other
   workspace is never kept: ids collide between workspaces; the name gets a number when it is already used);
   The package must also be whole: ``project.json``, and the list of the images (``images.json``) and of the
   videos (``videos.json``) whenever it carries files of them, or those files would have no record
   (``package_incomplete``); a zip cut short or damaged is told apart from a file that is not a zip
   (``package_corrupt``).
5. before that move, the image and video paths stored in its lists are checked to stay inside the project
   folder (#1657) and the weights of its models to ask for no code (#1658), see
   :mod:`activelabel.workspace.package_paths`.
"""

from __future__ import annotations

import json
import shutil
import stat
import uuid
import zipfile
import zlib
from collections.abc import Callable
from pathlib import Path, PurePosixPath
from typing import Any

from activelabel.core.errors import CodedError
from activelabel.core.storage import FORMAT_KEY, read_json, write_json
from activelabel.workspace import migrations
from activelabel.workspace.package_export import FORMAT_FILE, PACKAGE_FILE, PACKAGE_KIND, ROOT
from activelabel.workspace.package_paths import check_stored_paths
from activelabel.workspace.projects import MAX_NAME, Project, ProjectStore

#: Most bytes a package may unpack to, and most files (a limit against a zip made to fill the disk).
MAX_UNPACKED_BYTES = 256 * 1024**3
MAX_FILES = 2_000_000
#: Receives ``(files unpacked, files in all)``; it may raise to stop the import.
Progress = Callable[[int, int], None]
TEMP = Path("tmp") / "imports"


def _silent(done: int, total: int) -> None:
    """Progress of an import nobody follows.

    Args:
        done: files unpacked.
        total: files in all.
    """


def _corrupt() -> CodedError:
    """The error of a zip that is cut short or damaged.

    Returns:
        A ``package_corrupt`` error.
    """
    return CodedError(
        "package_corrupt", "This package is incomplete or corrupted: download or export it again."
    )


def _json(archive: zipfile.ZipFile, name: str) -> dict[str, Any]:
    """A JSON object of the package.

    Args:
        archive: The zip.
        name: The member.

    Returns:
        The object.

    Raises:
        CodedError: ``package_invalid`` when it is missing, not JSON or not an object.
    """
    try:
        data = json.loads(archive.read(name).decode("utf-8"))
    except (KeyError, ValueError, zipfile.BadZipFile):
        raise CodedError("package_invalid", f"The package has no readable {name}.", file=name) from None
    if not isinstance(data, dict):
        raise CodedError("package_invalid", f"The package has no readable {name}.", file=name)
    return data


def read_manifest(archive: zipfile.ZipFile) -> dict[str, Any]:
    """The ``package.json`` of a package whose format this code can read.

    Args:
        archive: The zip.

    Returns:
        The manifest, with ``format_version`` of the package.

    Raises:
        CodedError: ``package_invalid`` (not a package of a project, or a format version that is not a
            number) or ``package_newer`` (the package was made by a newer version of ActiveLabel).
    """
    manifest = _json(archive, PACKAGE_FILE)
    version = _json(archive, FORMAT_FILE).get(FORMAT_KEY)
    if manifest.get("kind") != PACKAGE_KIND or not isinstance(version, int) or isinstance(version, bool):
        raise CodedError("package_invalid", "This file is not a project package of ActiveLabel.", file="")
    newest = max((m.version for m in migrations.MIGRATIONS), default=0)
    if version > newest:
        raise CodedError(
            "package_newer",
            f"This package has format {version}, newer than this version of ActiveLabel reads ({newest}): "
            "update ActiveLabel to open it. Nothing was changed.",
            version=version,
            supported=newest,
        )
    return {**manifest, FORMAT_KEY: version}


def _target(name: str) -> PurePosixPath | None:
    """Where a member goes inside the project, or None for the root files of the package.

    Args:
        name: The member's name.

    Returns:
        The path inside the project folder.

    Raises:
        CodedError: ``package_path_unsafe`` for a name that could leave the project folder.
    """
    text = name.replace("\\", "/")
    parts = [p for p in text.split("/") if p not in ("", ".")]
    if text.startswith("/") or (len(text) > 1 and text[1] == ":") or ".." in parts:
        raise CodedError("package_path_unsafe", f"Unsafe path in the package: {name[:100]}", name=name[:100])
    if parts[:1] != [ROOT]:
        if len(parts) == 1 and parts[0] in (FORMAT_FILE, PACKAGE_FILE):
            return None
        raise CodedError(
            "package_path_unsafe", f"Unexpected file in the package: {name[:100]}", name=name[:100]
        )
    return PurePosixPath(*parts[1:]) if len(parts) > 1 else None


def check_members(archive: zipfile.ZipFile, free_bytes: int) -> list[tuple[zipfile.ZipInfo, PurePosixPath]]:
    """Check every file of the zip before anything is written.

    Args:
        archive: The zip.
        free_bytes: The free space of the disk it will be unpacked to.

    Returns:
        The files to unpack, each with its path inside the project folder.

    Raises:
        CodedError: ``package_path_unsafe`` (a path outside the project folder, or a link),
            ``package_too_large`` (more than the limits) or ``not_enough_disk``.
    """
    members = []
    total = 0
    for info in archive.infolist():
        if info.is_dir():
            continue
        if stat.S_ISLNK(info.external_attr >> 16):
            raise CodedError(
                "package_path_unsafe",
                f"A link in the package: {info.filename[:100]}",
                name=info.filename[:100],
            )
        target = _target(info.filename)
        if target is None:
            continue
        members.append((info, target))
        total += info.file_size
    if len(members) > MAX_FILES or total > MAX_UNPACKED_BYTES:
        raise CodedError("package_too_large", "This package is larger than an import accepts.")
    if total > free_bytes:
        raise CodedError(
            "not_enough_disk",
            "There is not enough free disk space to unpack this package.",
            needed_mb=total // 1024**2,
            free_mb=max(free_bytes, 0) // 1024**2,
        )
    return members


def unpack(
    archive: zipfile.ZipFile,
    members: list[tuple[zipfile.ZipInfo, PurePosixPath]],
    folder: Path,
    progress: Progress,
) -> None:
    """Write the files of the package under a folder.

    Args:
        archive: The zip.
        members: What :func:`check_members` returned.
        folder: The project folder to fill.
        progress: Told ``(files unpacked, files in all)``.

    Raises:
        CodedError: ``package_corrupt`` when a file of the zip cannot be read back whole.
    """
    progress(0, len(members))
    for done, (info, target) in enumerate(members, start=1):
        path = folder.joinpath(*target.parts)
        path.parent.mkdir(parents=True, exist_ok=True)
        try:
            with archive.open(info) as source, path.open("wb") as out:
                shutil.copyfileobj(source, out, 1024 * 1024)
        except (zipfile.BadZipFile, zlib.error, EOFError, NotImplementedError):
            raise _corrupt() from None
        progress(done, len(members))


def check_required(members: list[tuple[zipfile.ZipInfo, PurePosixPath]]) -> None:
    """Refuse a package that lacks the files a project cannot do without, before anything is written.

    ``project.json`` is always needed. ``images.json`` is needed when the package carries image files and
    ``videos.json`` when it carries video files: without the list the files would be unregistered leftovers.

    Args:
        members: What :func:`check_members` returned.

    Raises:
        CodedError: ``package_incomplete`` with the names of the missing files in ``files``.
    """
    present = {m[1].as_posix() for m in members}
    top = {m[1].parts[0] for m in members if len(m[1].parts) > 1}
    needed = ["project.json"]
    needed += [f"{kind}.json" for kind in ("images", "videos") if kind in top]
    missing = [name for name in needed if name not in present]
    if missing:
        raise CodedError(
            "package_incomplete",
            f"This package is incomplete: it lacks {', '.join(missing)}. Nothing was changed.",
            files=", ".join(missing),
        )


def free_name(name: str, taken: set[str]) -> str:
    """The name for the imported project: the package's, or with a number when it is used.

    Args:
        name: The name in the package.
        taken: The names of the projects of the workspace, in lower case.

    Returns:
        ``name``, or ``name (2)``, ``name (3)``... (the name is cut so that the whole fits the limit).
    """
    candidate, number = name, 1
    while candidate.casefold() in taken:
        number += 1
        suffix = f" ({number})"
        candidate = f"{name[: MAX_NAME - len(suffix)].rstrip()}{suffix}"
    return candidate


def _create(store: ProjectStore, folder: Path) -> Project:
    """Make the project of an unpacked package, with a new id, and move its files in.

    Args:
        store: The projects of the workspace.
        folder: The unpacked and migrated project folder.

    Returns:
        The new project.

    Raises:
        CodedError: ``package_invalid`` when its ``project.json`` is missing or has no task.
    """
    data = read_json(folder / "project.json", None)
    try:
        old = Project.from_dict(data)
    except (TypeError, KeyError, ValueError):
        raise CodedError(
            "package_invalid", "The package has no readable project.json.", file="project.json"
        ) from None
    name = free_name(old.name, {p.name.casefold() for p in store.list()})
    project = store.create(
        name,
        old.description,
        old.task,
        old.classes,
        old.keypoint_names,
        old.keypoint_flip_pairs,
        old.keypoint_skeleton,
        old.attributes,
        old.segmentation_mode,
    )
    try:
        for entry in sorted(folder.iterdir()):
            if entry.name != "project.json":
                shutil.move(str(entry), store.dir(project.id) / entry.name)
    except BaseException:
        store.delete(project.id)  # no half project is left in the workspace
        raise
    return project


def _starts_like_zip(package: Path) -> bool:
    """Whether a file begins like a zip (so a zip that cannot be opened was cut short or damaged).

    Args:
        package: The file.

    Returns:
        True when it begins with the signature of a zip member.
    """
    try:
        with package.open("rb") as handle:
            return handle.read(4) == b"PK\x03\x04"
    except OSError:
        return False


def clear_imports(workspace: Path) -> None:
    """Remove what an import left behind when the server stopped in the middle of it.

    Args:
        workspace: The workspace folder.
    """
    shutil.rmtree(workspace / TEMP, ignore_errors=True)


def import_package(
    workspace: Path, store: ProjectStore, package: Path, free_bytes: int, progress: Progress | None = None
) -> Project:
    """Import a package as a new project.

    Args:
        workspace: The workspace folder (its ``tmp`` holds the unpacking).
        store: The projects of the workspace.
        package: The zip.
        free_bytes: The free space of the workspace's disk.
        progress: Told ``(files unpacked, files in all)``; it may raise to stop the import.

    Returns:
        The new project (new id; the name has a number when the package's is taken).

    Raises:
        CodedError: ``package_invalid``, ``package_incomplete``, ``package_corrupt``, ``package_newer``,
            ``package_path_unsafe``, ``package_too_large``, ``not_enough_disk`` or the refusal of a migration;
            nothing of the workspace is changed.
    """
    scratch = workspace / TEMP / uuid.uuid4().hex
    try:
        try:
            archive = zipfile.ZipFile(package)
        except (zipfile.BadZipFile, OSError):
            raise (
                _corrupt()
                if _starts_like_zip(package)
                else CodedError("package_invalid", "This file is not a zip.", file="")
            ) from None
        with archive:
            manifest = read_manifest(archive)
            members = check_members(archive, free_bytes)
            check_required(members)
            folder = scratch / "projects" / "1"
            folder.mkdir(parents=True)
            write_json(scratch / migrations.WORKSPACE_FILE, {FORMAT_KEY: manifest[FORMAT_KEY]})
            unpack(archive, members, folder, progress or _silent)
        migrations.migrate(scratch, migrations.MIGRATIONS)
        check_stored_paths(folder)
        return _create(store, folder)
    finally:
        shutil.rmtree(scratch, ignore_errors=True)
