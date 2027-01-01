"""Projects: name, description, automatic id, task and classes.

Each project is a folder ``<workspace>/projects/<id>/`` with ``project.json``. Ids are
never reused, even after a project is deleted.
"""

from __future__ import annotations

import builtins
import copy
import os
import re
import shutil
import threading
import uuid
from collections.abc import Sequence
from dataclasses import asdict, dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from activelabel.core.errors import CodedError, ConflictError, RecordNotFound
from activelabel.core.stamped_file import StampedFile
from activelabel.core.storage import (
    PROJECT_FILE,
    DamagedFile,
    file_stamp,
    known_fields,
    now,
    read_json,
    retry,
    write_json,
)
from activelabel.core.textcheck import has_control_characters
from activelabel.labels.attributes import AttributeSpec, check_attributes, specs_of
from activelabel.labels.geometry_checks import check_limits
from activelabel.labels.keypoints import check_schema
from activelabel.labels.tasks import Task

MAX_NAME = 100
MAX_DESCRIPTION = 2000
MAX_CLASS_NAME = 100
MAX_CLASSES = 1000
#: Ways a segmentation project is annotated and trained (#986): separate objects, or one region per class.
SEGMENTATION_MODES = ("instance", "semantic")
DEFAULT_SEGMENTATION_MODE = "instance"  # a project with no mode (made before it existed) is an instance one
KEYPOINT_FIELDS = frozenset({"keypoint_names", "keypoint_flip_pairs", "keypoint_skeleton"})
#: A class color: a slot of the palette of 12 (``cat-1`` to ``cat-12``) or a custom ``#rrggbb``.
CLASS_COLOR = re.compile(r"^(cat-([1-9]|1[0-2])|#[0-9a-fA-F]{6})$")
RESERVED_CLASS_NAMES = frozenset({"background", "__background__"})  # the detectors' own name for "no object"


class ProjectNotFound(RecordNotFound):
    """No project with this id."""

    KIND = ("project_not_found", "This project does not exist (it may have been deleted).")


@dataclass
class Project:
    """A project.

    Attributes:
        id: automatic, sequential, never reused.
        name: unique (ignoring case).
        description: free text.
        task: classification, detection, segmentation or keypoints.
        classes: class names, in order (the order is the class index in trained models).
        keypoint_names: the name of each point of a pose, in the order of the points (empty: not named).
        keypoint_flip_pairs: ``[left, right]`` point indexes that swap places when an image is mirrored; None
            when the pairs were never defined, an empty list when no point has a twin.
        keypoint_skeleton: ``[a, b]`` point indexes joined by a line (the viewer draws them).
        attributes: the label attributes (#702), as :func:`activelabel.labels.attributes.check_attributes`
            gives them (empty: none).
        segmentation_mode: ``instance`` or ``semantic`` for a segmentation project (``None`` in a file made
            before it existed: see :meth:`effective_segmentation_mode`), always ``None`` for another task.
        class_colors: the color a class was given in the settings (``{class: "cat-3" | "#rrggbb"}``); a class
            without one shows the palette color its name says ("red"), else the first slot left, in order.
        batch_teaches: the labels accepted in a batch and not checked (``accepted_batch``) train the models
            too (#4072); False keeps them out until a person checks them.
        yolo_names: the class names of the names file of the first YOLO dataset imported with one, by number
            (a class the person mapped written as the project's class), so a YOLO export keeps each class's
            number there (#4284); empty when none was imported.
        geometry_limits: the thresholds of the geometry checks set in the settings (#4079, the keys of
            :class:`activelabel.labels.geometry_checks.Limits`), only those that differ from the defaults;
            empty: every default.
        created: ISO time (UTC).
        updated: ISO time (UTC).
    """

    id: int
    name: str
    description: str
    task: Task
    classes: list[str] = field(default_factory=list)
    created: str = ""
    updated: str = ""
    keypoint_names: list[str] = field(default_factory=list)
    keypoint_flip_pairs: list[list[int]] | None = None
    keypoint_skeleton: list[list[int]] = field(default_factory=list)
    attributes: list[dict[str, Any]] = field(default_factory=list)
    segmentation_mode: str | None = None
    class_colors: dict[str, str] = field(default_factory=dict)
    batch_teaches: bool = False
    yolo_names: list[str] = field(default_factory=list)
    geometry_limits: dict[str, float] = field(default_factory=dict)

    def effective_segmentation_mode(self) -> str | None:
        """The mode of a segmentation project, with the default for one that has none stored.

        Returns:
            ``instance`` or ``semantic``; ``None`` when the project is not a segmentation one.
        """
        if self.task is not Task.SEGMENTATION:
            return None
        return self.segmentation_mode or DEFAULT_SEGMENTATION_MODE

    def attribute_specs(self) -> builtins.list[AttributeSpec]:
        """The label attributes of the project.

        Returns:
            One :class:`activelabel.labels.attributes.AttributeSpec` per attribute, in their order.
        """
        return specs_of(self.attributes)

    def keypoint_count(self) -> int | None:
        """How many points a pose of this project has: one per named point (#992).

        Returns:
            The number of point names of a pose project; None when the points are not named or the project
            is of another task (then the most common count among the labels is the expected one).
        """
        if self.task is not Task.KEYPOINTS or not self.keypoint_names:
            return None
        return len(self.keypoint_names)

    def keypoint_schema(self) -> dict[str, Any]:
        """The keypoint names, left/right pairs and skeleton, as the API and the dataset versions carry them.

        Returns:
            ``{"names", "flip_pairs", "skeleton"}`` (see :mod:`activelabel.labels.keypoints`).
        """
        return {
            "names": list(self.keypoint_names),
            "flip_pairs": None
            if self.keypoint_flip_pairs is None
            else [list(p) for p in self.keypoint_flip_pairs],
            "skeleton": [list(e) for e in self.keypoint_skeleton],
        }

    def as_dict(self) -> dict[str, Any]:
        """JSON-ready form.

        Returns:
            The project as the dict stored in ``project.json`` (the task as its value).
        """
        data = asdict(self)
        data["task"] = self.task.value
        return data

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> Project:
        """Inverse of :meth:`as_dict`.

        Args:
            data: the content of ``project.json`` (fields a newer version added are left out).

        Returns:
            The project.
        """
        return cls(**{**known_fields(cls, data), "task": Task(data["task"])})


def check_segmentation_mode(task: Task | str, mode: str | None) -> str | None:
    """Check the segmentation mode against the task and give the value to store.

    Args:
        task: the task of the project.
        mode: the mode given (``None`` or empty: none given).

    Returns:
        ``None`` for another task than segmentation; for segmentation the mode (``instance`` when none given).

    Raises:
        CodedError: ``segmentation_mode_invalid`` (param ``choices``) or ``segmentation_mode_wrong_task``
            (a mode given to a project that is not a segmentation one).
    """
    if Task(task) is not Task.SEGMENTATION:
        if mode:
            raise CodedError(
                "segmentation_mode_wrong_task",
                "The segmentation mode is only for segmentation projects.",
                task=Task(task).value,
            )
        return None
    if not mode:
        return DEFAULT_SEGMENTATION_MODE
    if mode not in SEGMENTATION_MODES:
        raise CodedError(
            "segmentation_mode_invalid",
            f"The segmentation mode must be one of: {', '.join(SEGMENTATION_MODES)}.",
            choices=list(SEGMENTATION_MODES),
        )
    return mode


def check_new_project_needs(task: Task | str, classes: Sequence[str], keypoint_names: Sequence[str]) -> None:
    """Refuse a new keypoints project without point names and a new regression project without targets.

    Args:
        task: the task of the project to create.
        classes: the class names, which are the targets of a regression project.
        keypoint_names: the point names of a pose.

    Raises:
        CodedError: ``keypoint_names_required`` or ``regression_targets_required``.
    """
    if Task(task) is Task.KEYPOINTS and not keypoint_names:
        raise CodedError("keypoint_names_required", "A keypoints project needs the names of its points.")
    if Task(task) is Task.REGRESSION and not classes:
        raise CodedError("regression_targets_required", "A regression project needs at least one target.")


def label_word(task: Task | str | None) -> str:
    """The word for the labels of a task in the English messages: targets for regression, classes otherwise.

    Args:
        task: The task of the project, or ``None`` when it is not known (classes).

    Returns:
        ``"target"`` or ``"class"``.
    """
    return "target" if task is not None and Task(task) is Task.REGRESSION else "class"


def label_code(code: str, task: Task | str | None) -> str:
    """The code of an error about the names of the labels, in the wording of the task.

    Args:
        code: The code for a class (``class_name_has_comma``, ``too_many_classes``, ...).
        task: The task of the project, or ``None`` when it is not known.

    Returns:
        The same code with ``target`` in place of ``class`` for a regression project (each has its own text).
    """
    return (
        code.replace("classes", "targets").replace("class", "target")
        if label_word(task) == "target"
        else code
    )


def check_classes(classes: list[str] | tuple[str, ...], task: Task | str | None = None) -> None:
    """Refuse class lists that are too long or have a name that is too long (or has control characters).

    Args:
        classes: the class names as typed (they are cleaned before the check).
        task: the task of the project, so that a regression project's errors say target, not class.

    Raises:
        CodedError: ``class_name_too_long``, ``class_name_invalid`` or ``too_many_classes``
            (``target_name_too_long``, ``target_name_invalid`` or ``too_many_targets`` for regression).
    """
    names = clean_classes(classes)
    word = label_word(task)
    if len(names) > MAX_CLASSES:
        raise CodedError(
            label_code("too_many_classes", task),
            f"Too many {word}s (max {MAX_CLASSES}).",
            max=MAX_CLASSES,
            count=len(names),
        )
    for name in names:
        if len(name) > MAX_CLASS_NAME:
            raise CodedError(
                label_code("class_name_too_long", task),
                f"The {word} name '{name[:30]}...' is too long (max {MAX_CLASS_NAME} characters).",
                max=MAX_CLASS_NAME,
                name=name[:30],
            )
        if has_control_characters(name):
            raise CodedError(
                label_code("class_name_invalid", task),
                f"{word.capitalize()} names cannot contain control characters.",
                name=name[:30],
            )


def clean_class_colors(colors: dict[str, str], classes: list[str] | tuple[str, ...]) -> dict[str, str]:
    """Check the colors given to classes and keep the ones of the classes the project has.

    Args:
        colors: ``{class: colour}`` as sent (a color is ``cat-1`` to ``cat-12`` or ``#rrggbb``).
        classes: the classes of the project; a color of another name is dropped, and one whose name differs
            only in letter case from a class goes to the class's spelling.

    Returns:
        ``{class: colour}`` for the classes that have one, in the order of ``classes``.

    Raises:
        CodedError: ``class_color_invalid`` (param ``name``).
    """
    spelling = {c.lower(): c for c in classes}
    found: dict[str, str] = {}
    for name, color in colors.items():
        if not isinstance(color, str) or not CLASS_COLOR.match(color):
            raise CodedError(
                "class_color_invalid", "A class color is cat-1 to cat-12 or #rrggbb.", name=name[:30]
            )
        if name.lower() in spelling:
            found[spelling[name.lower()]] = color.lower() if color.startswith("#") else color
    return {c: found[c] for c in classes if c in found}


def check_class_spelling(
    classes: list[str] | tuple[str, ...],
    existing: list[str] | tuple[str, ...] = (),
    task: Task | str | None = None,
) -> None:
    """Refuse a class name with a comma, or one the models keep for "no object".

    The list is separated by commas in the interface, so ``"a,b"`` sent to the API would be one class that the
    interface can never show again as one. Names that ``existing`` already has are left alone (a project made
    before this rule keeps its classes). A regression target has no background, so its name is never reserved.

    Args:
        classes: the class names as sent.
        existing: the names the project already has.
        task: the task of the project, so that a regression project's errors say target, not class.

    Raises:
        CodedError: ``class_name_has_comma`` or ``class_name_reserved``
            (``target_name_has_comma`` for a regression project).
    """
    kept = {name.strip().lower() for name in existing}
    word = label_word(task)
    for name in clean_classes(classes):
        if name.lower() in kept:
            continue
        if "," in name:
            raise CodedError(
                label_code("class_name_has_comma", task),
                f"A {word} name cannot contain a comma (one {word} per name).",
                name=name[:30],
            )
        if word == "class" and name.lower() in RESERVED_CLASS_NAMES:
            raise CodedError(
                "class_name_reserved",
                f"'{name[:30]}' is kept for the models' own background class.",
                name=name[:30],
            )


def clean_classes(classes: list[str] | tuple[str, ...]) -> list[str]:
    """Strip names, drop empty ones and repeated ones (keeps the first order).

    Args:
        classes: the class names as typed.

    Returns:
        The names without spaces around, empty ones, or repeats (ignoring case); the first spelling stays.
    """
    seen: dict[str, str] = {}  # lower case -> first spelling
    for name in classes:
        name = name.strip()
        if name:
            seen.setdefault(name.lower(), name)
    return list(seen.values())


TRASH_PREFIX = ".trash-"
#: The folder of the projects folder that keeps deleted projects until they are restored or deleted for good.
DELETED_DIR = ".deleted"
#: The name of a deleted project in :data:`DELETED_DIR`: ``<id>-<UTC stamp with microseconds>``.
DELETED_NAME = re.compile(r"^(?P<project>\d+)-(?P<stamp>\d{8}T\d{12})$")
STAMP_FORMAT = "%Y%m%dT%H%M%S%f"
#: File of the projects folder with what the list read of each ``project.json`` (:meth:`ProjectStore.scan`).
INDEX_FILE = "index.json"


class ProjectStore:
    """Projects on disk."""

    def __init__(self, root: Path) -> None:
        """Open the projects of a workspace.

        Args:
            root: the ``projects`` folder (created when the first project is).
        """
        self.root = root
        self._lock = threading.RLock()
        self._index = StampedFile(root / INDEX_FILE)  # what the list read of each project.json (#3242)

    def dir(self, project_id: int) -> Path:
        """Folder of a project.

        Args:
            project_id: the project.

        Returns:
            Its folder (it may not exist).
        """
        return self.root / str(project_id)

    def _file(self, project_id: int) -> Path:
        """The ``project.json`` of a project.

        Args:
            project_id: the project.

        Returns:
            Its path.
        """
        return self.dir(project_id) / PROJECT_FILE

    def _folders(self) -> dict[int, Path]:
        """Project folders by id (a folder counts even when its project.json is damaged).

        Returns:
            Folder per id; empty when there is no projects folder yet.
        """
        try:
            with os.scandir(self.root) as entries:  # the listing says what is a folder: no stat per entry
                return {int(e.name): Path(e.path) for e in entries if e.name.isdigit() and e.is_dir()}
        except FileNotFoundError:
            return {}

    def scan(self) -> tuple[list[Project], dict[int, str]]:
        """Every project read once: the readable ones and the damaged ones (the project list needs both).

        Returns:
            What :meth:`list` and :meth:`damaged` return, from one read of each ``project.json``.
        """
        projects: list[Project] = []
        damaged: dict[int, str] = {}
        folders = self._folders()
        for project_id, folder in folders.items():
            try:
                data = self._indexed(folder)
            except DamagedFile as exc:
                damaged[project_id] = str(exc)
                continue
            if data:
                projects.append(Project.from_dict(copy.deepcopy(data)))
        self._index.save([folder.name for folder in folders.values()])
        return sorted(projects, key=lambda p: p.id, reverse=True), damaged

    def _indexed(self, folder: Path) -> Any:
        """The content of a ``project.json``, from the index while the file keeps its stamp (#3242).

        After a start, opening 300 files took seconds on Windows; the index is one file read once.

        Args:
            folder: The project folder.

        Returns:
            The content (shared with the index: copy it before changing it), or None without the file.

        Raises:
            DamagedFile: the file cannot be read.
        """
        path = folder / PROJECT_FILE
        stamp = file_stamp(path)
        if stamp is None:
            return read_json(path)
        kept = self._index.get(folder.name, stamp)
        if kept is not None:
            return kept
        data = read_json(path)
        if data:
            self._index.put(folder.name, stamp, data, stamp[0])
        return data

    def list(self) -> list[Project]:
        """Every readable project, newest first (see :meth:`damaged` for the others).

        Returns:
            The projects, highest id first.
        """
        return self.scan()[0]

    def damaged(self) -> dict[int, str]:
        """Projects whose ``project.json`` cannot be read: ``{id: readable message}``.

        Returns:
            Message per project id.
        """
        return self.scan()[1]

    def get(self, project_id: int) -> Project:
        """One project.

        Args:
            project_id: the project.

        Returns:
            The project.

        Raises:
            ProjectNotFound: when it does not exist.
        """
        data = read_json(self._file(project_id))
        if not data:
            raise ProjectNotFound(project_id)
        return Project.from_dict(data)

    def _check(self, name: str, description: str, own_id: int | None = None) -> tuple[str, str]:
        """Validate a name and a description.

        Args:
            name: the project name as typed.
            description: the description as typed.
            own_id: the project being changed, which may keep its own name; None for a new project.

        Returns:
            The name and the description, stripped.

        Raises:
            CodedError: empty or too long name, too long description, control characters.
            ConflictError: ``project_name_taken``, another project has the name.
        """
        name, description = name.strip(), description.strip()
        if not name:
            raise CodedError("project_name_empty", "Give the project a name.")
        if len(name) > MAX_NAME:
            raise CodedError(
                "project_name_too_long", f"The name is too long (max {MAX_NAME} characters).", max=MAX_NAME
            )
        if len(description) > MAX_DESCRIPTION:
            raise CodedError(
                "description_too_long",
                f"The description is too long (max {MAX_DESCRIPTION} characters).",
                max=MAX_DESCRIPTION,
            )
        if has_control_characters(name) or has_control_characters(description, allow_newlines=True):
            raise CodedError(
                "control_characters", "The name and description cannot contain control characters."
            )
        for other in self.list():
            if other.id != own_id and other.name.lower() == name.lower():
                raise ConflictError(  # HTTP 409, like the other names already taken
                    "project_name_taken", f"A project named '{other.name}' already exists.", name=other.name
                )
        return name, description

    def create(
        self,
        name: str,
        description: str,
        task: Task | str,
        classes: builtins.list[str] | tuple[str, ...] = (),
        keypoint_names: Sequence[str] = (),
        keypoint_flip_pairs: Sequence[Sequence[int]] | None = None,
        keypoint_skeleton: Sequence[Sequence[int]] = (),
        attributes: Sequence[dict[str, Any]] = (),
        segmentation_mode: str | None = None,
    ) -> Project:
        """Create a project with the next free id.

        Args:
            name: unique, ignoring case.
            description: free text.
            task: the task, or its value (``detection``...).
            classes: the class names, in order.
            keypoint_names: the point names of a pose (see :mod:`activelabel.labels.keypoints`).
            keypoint_flip_pairs: the left/right point pairs, or None when not defined.
            keypoint_skeleton: the lines of the skeleton, as pairs of point indexes.
            attributes: the label attributes (see :mod:`activelabel.labels.attributes`).
            segmentation_mode: ``instance`` or ``semantic`` (segmentation only; ``instance`` when absent).

        Returns:
            The new project.

        Raises:
            CodedError: empty, too long or repeated name, a bad class list, a bad keypoint schema, bad
                attributes or a bad segmentation mode.
            ValueError: unknown task.
        """
        with self._lock:
            name, description = self._check(name, description)
            check_classes(classes, task)
            names, pairs, skeleton = check_schema(
                list(keypoint_names),
                None if keypoint_flip_pairs is None else list(keypoint_flip_pairs),
                list(keypoint_skeleton),
            )
            checked = check_attributes(attributes)
            mode = check_segmentation_mode(task, segmentation_mode)
            counter = self.root / "next_id.json"
            next_id = int(read_json(counter, 1))
            taken = [*self._folders(), *self.deleted_ids()]  # damaged and deleted projects keep their id
            project_id = max([next_id, *(i + 1 for i in taken)])
            stamp = now()
            project = Project(
                project_id,
                name,
                description,
                Task(task),
                clean_classes(classes),
                stamp,
                stamp,
                names,
                pairs,
                skeleton,
                checked,
                mode,
            )
            write_json(self._file(project_id), project.as_dict())
            write_json(counter, project_id + 1)
            return project

    def update(self, project_id: int, **changes: Any) -> Project:
        """Change name, description, task, classes, the keypoint schema or the label attributes.

        Args:
            project_id: the project.
            **changes: any of ``name``, ``description``, ``task``, ``classes``, ``keypoint_names``,
                ``keypoint_flip_pairs``, ``keypoint_skeleton``, ``attributes``, ``segmentation_mode``,
                ``class_colors``, ``batch_teaches``, ``yolo_names`` and ``geometry_limits``; the three
                keypoint fields are checked together with the ones that stay.

        Returns:
            The project after the change.

        Raises:
            ProjectNotFound: when it does not exist.
            CodedError: a bad keypoint schema, bad attributes or a bad segmentation mode.
            ValueError: invalid values or an unknown field.
        """
        allowed = {
            "name",
            "description",
            "task",
            "classes",
            "attributes",
            "segmentation_mode",
            "class_colors",
            "batch_teaches",
            "yolo_names",
            "geometry_limits",
            *KEYPOINT_FIELDS,
        }
        unknown = set(changes) - allowed
        if unknown:
            fields = ", ".join(sorted(unknown))
            raise CodedError(
                "project_fields_fixed", f"These fields cannot be changed: {fields}", fields=fields
            )
        with self._lock:
            project = self.get(project_id)
            name, description = self._check(
                changes.get("name", project.name), changes.get("description", project.description), project_id
            )
            project.name, project.description = name, description
            if "task" in changes:
                project.task = Task(changes["task"])
            if "classes" in changes:
                check_classes(changes["classes"], project.task)
                project.classes = clean_classes(changes["classes"])
            if "classes" in changes or "class_colors" in changes:
                project.class_colors = clean_class_colors(
                    changes.get("class_colors", project.class_colors), project.classes
                )
            if KEYPOINT_FIELDS & set(changes):
                project.keypoint_names, project.keypoint_flip_pairs, project.keypoint_skeleton = check_schema(
                    changes.get("keypoint_names", project.keypoint_names),
                    changes.get("keypoint_flip_pairs", project.keypoint_flip_pairs),
                    changes.get("keypoint_skeleton", project.keypoint_skeleton),
                )
            if "attributes" in changes:
                project.attributes = check_attributes(changes["attributes"])
            if "batch_teaches" in changes:
                project.batch_teaches = bool(changes["batch_teaches"])
            if "yolo_names" in changes:
                project.yolo_names = [str(name) for name in changes["yolo_names"]]
            if "geometry_limits" in changes:
                project.geometry_limits = check_limits(changes["geometry_limits"])
            if "task" in changes or "segmentation_mode" in changes:
                # leaving segmentation drops the mode; arriving at it (or keeping it) fills the default
                kept = project.segmentation_mode if project.task is Task.SEGMENTATION else None
                project.segmentation_mode = check_segmentation_mode(
                    project.task, changes.get("segmentation_mode") or kept
                )
            project.updated = now()
            write_json(self._file(project_id), project.as_dict())
            return project

    def touch(self, project_id: int) -> None:
        """Mark a project as changed now: the one place that moves its ``updated`` time for data changes.

        Args:
            project_id: the project; one that does not exist (anymore) is ignored.
        """
        with self._lock:
            try:
                project = self.get(project_id)
            except ProjectNotFound:
                return
            project.updated = now()
            write_json(self._file(project_id), project.as_dict())

    def delete(self, project_id: int) -> None:
        """Delete a project and all its files (images, annotations).

        The folder is first renamed to ``.trash-<id>-<random>`` (one step, so the project is either whole or
        gone) and then removed; files that Windows keeps open stay in the trash folder until
        :meth:`purge_trash` runs at the next start.

        Args:
            project_id: the project.

        Raises:
            ProjectNotFound: when it does not exist.
            PermissionError: the folder could not be renamed (the project is left untouched).
        """
        with self._lock:
            self.get(project_id)
            trash = self.root / f"{TRASH_PREFIX}{project_id}-{uuid.uuid4().hex}"
            retry(lambda: self.dir(project_id).rename(trash))
        shutil.rmtree(trash, ignore_errors=True)

    @property
    def deleted_dir(self) -> Path:
        """The folder of the deleted projects (see :meth:`move_to_deleted`).

        Returns:
            ``<projects>/.deleted`` (it may not exist).
        """
        return self.root / DELETED_DIR

    def deleted_ids(self) -> builtins.list[int]:
        """The ids of the projects waiting in :attr:`deleted_dir`.

        Returns:
            One id per deleted copy (a project deleted, restored and deleted again counts once).
        """
        if not self.deleted_dir.is_dir():
            return []
        found = (DELETED_NAME.match(f.name) for f in self.deleted_dir.iterdir() if f.is_dir())
        return sorted({int(m["project"]) for m in found if m})

    def move_to_deleted(self, project_id: int) -> Path:
        """Move a project, whole, to the deleted projects, from where :meth:`restore` puts it back.

        Args:
            project_id: the project.

        Returns:
            The folder it was moved to (``.deleted/<id>-<stamp>``).

        Raises:
            ProjectNotFound: when it does not exist.
            PermissionError: the folder could not be moved (the project is left untouched).
        """
        with self._lock:
            self.get(project_id)
            self.deleted_dir.mkdir(parents=True, exist_ok=True)
            stamp = datetime.now(UTC).strftime(STAMP_FORMAT)
            target = self.deleted_dir / f"{project_id}-{stamp}"
            retry(lambda: self.dir(project_id).rename(target))
            return target

    def restore(self, folder: Path, project_id: int, name: str | None = None) -> Project:
        """Put a deleted project back under its own id, by default with its own name.

        Args:
            folder: the deleted copy (a child of :attr:`deleted_dir`).
            project_id: the id the project had.
            name: the name to restore it under (when another project took its name), or None.

        Returns:
            The restored project.

        Raises:
            ProjectNotFound: when the copy has no readable ``project.json``.
            CodedError: ``project_in_list`` when a project with the id exists; the name checks of
                :meth:`create` (``project_name_taken`` when another project has the name).
            PermissionError: the folder could not be moved back.
        """
        with self._lock:
            data = read_json(folder / PROJECT_FILE)
            if not data:
                raise ProjectNotFound(project_id)
            if self.dir(project_id).exists():
                raise ConflictError("project_in_list", "A project with this id is already in the list.")
            project = Project.from_dict(data)
            project.name, project.description = self._check(name or project.name, project.description)
            retry(lambda: folder.rename(self.dir(project_id)))
            if project.name != data.get("name"):
                project.updated = now()
                write_json(self._file(project_id), project.as_dict())
            return project

    def purge_trash(self) -> None:
        """Remove what an earlier :meth:`delete` could not (folders ``.trash-*`` of the projects folder)."""
        if self.root.exists():
            for folder in self.root.glob(f"{TRASH_PREFIX}*"):
                shutil.rmtree(folder, ignore_errors=True)
