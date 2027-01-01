"""Project templates (#4060): the type, classes and schema of a project, without its work.

A template is one file of the workspace, ``<workspace>/templates/<id>.json`` (ids ``t0001``, ``t0002``...). It
keeps what a project of the same kind starts with: the type (task), the classes in order with the colors given
to them, the label attributes, the keypoint schema and the segmentation mode. It never keeps images,
annotations, versions or models. A template uses the keys of ``project.json`` for what it shares with it, so
one reads next to the other. Continuous Learning: ``projects/templates.py`` (its templates also keep labeling
instructions, which an ActiveLabel project does not have).
"""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Any

from activelabel.core.errors import CodedError, ConflictError, NotFoundError
from activelabel.core.locks import folder_lock_registry
from activelabel.core.storage import DamagedFile, now, read_json, write_json
from activelabel.core.textcheck import has_control_characters
from activelabel.workspace.projects import MAX_DESCRIPTION, MAX_NAME, Project

LOG = logging.getLogger(__name__)
#: One lock per templates folder, shared by every store of it: a request builds its own store, and two saves
#: at once must not pick the same id or both pass the name check.
_lock_for = folder_lock_registry()

FOLDER = "templates"
#: What a template takes from a project: the keys of ``project.json`` a new project starts with.
FIELDS = (
    "task",
    "classes",
    "class_colors",
    "attributes",
    "keypoint_names",
    "keypoint_flip_pairs",
    "keypoint_skeleton",
    "segmentation_mode",
)


def draft_of(project: Project) -> dict[str, Any]:
    """What a template of a project holds, not saved (the preview, and "Classes of another project").

    Args:
        project: the project.

    Returns:
        The :data:`FIELDS` of the project (the task as its value), with ``name`` its name and an empty
        ``description``.
    """
    data = project.as_dict()
    return {"name": project.name, "description": "", **{key: data[key] for key in FIELDS}}


class TemplateStore:
    """The templates of a workspace, one JSON file each."""

    def __init__(self, workspace: Path) -> None:
        """Bind the store to a workspace.

        Args:
            workspace: the workspace folder (the templates go in its ``templates`` folder).
        """
        self.dir = Path(workspace) / FOLDER
        self._lock = _lock_for(self.dir)

    def _file(self, template_id: str) -> Path:
        """The file of a template.

        Args:
            template_id: the id (``t0001``).

        Returns:
            Its path.

        Raises:
            NotFoundError: ``template_not_found`` for an id that is not one of a template.
        """
        if not (len(template_id) == 5 and template_id[0] == "t" and template_id[1:].isdigit()):
            raise NotFoundError("template_not_found", "This template does not exist.")
        return self.dir / f"{template_id}.json"

    def list(self) -> list[dict[str, Any]]:
        """Every template, by name (a damaged file is left out and logged).

        Returns:
            The templates, as :meth:`get` gives them.
        """
        found = []
        for path in sorted(self.dir.glob("t*.json")) if self.dir.is_dir() else []:
            try:
                data = read_json(path)
            except DamagedFile:
                LOG.warning("Template %s is damaged and left out", path.name)
                continue
            if isinstance(data, dict) and isinstance(data.get("name"), str):
                found.append({**data, "id": path.stem})
        return sorted(found, key=lambda item: (item["name"].lower(), item["id"]))

    def get(self, template_id: str) -> dict[str, Any]:
        """One template.

        Args:
            template_id: the id.

        Returns:
            ``{id, name, description, created}`` and the :data:`FIELDS`.

        Raises:
            NotFoundError: ``template_not_found``.
        """
        data = read_json(self._file(template_id))
        if not isinstance(data, dict):
            raise NotFoundError("template_not_found", "This template does not exist.")
        return {**data, "id": template_id}

    def save(self, project: Project, name: str, description: str = "") -> dict[str, Any]:
        """Keep a project as a new template.

        Args:
            project: the project to take the template from.
            name: the name of the template, unique among the templates ignoring case.
            description: free text, may be empty.

        Returns:
            The template saved, as :meth:`get` gives it.

        Raises:
            CodedError: an empty or too long name, a too long description, control characters.
            ConflictError: ``template_name_taken``.
        """
        name, description = name.strip(), description.strip()
        check_text(name, description)
        with self._lock:
            templates = self.list()
            for other in templates:
                if other["name"].lower() == name.lower():
                    raise ConflictError(
                        "template_name_taken",
                        f"A template named '{other['name']}' already exists.",
                        name=other["name"],
                    )
            number = max([int(item["id"][1:]) for item in templates] + [0]) + 1
            while (self.dir / f"t{number:04d}.json").exists():  # a damaged file keeps its number
                number += 1
            template_id = f"t{number:04d}"
            data = {**draft_of(project), "name": name, "description": description, "created": now()}
            self.dir.mkdir(parents=True, exist_ok=True)
            write_json(self._file(template_id), data)
        return {**data, "id": template_id}

    def delete(self, template_id: str) -> None:
        """Remove a template; the projects made from it stay as they are.

        Args:
            template_id: the id.

        Raises:
            NotFoundError: ``template_not_found``.
        """
        path = self._file(template_id)
        with self._lock:
            if not path.exists():
                raise NotFoundError("template_not_found", "This template does not exist.")
            path.unlink()


def check_text(name: str, description: str) -> None:
    """Refuse a template name or description a project would refuse.

    Args:
        name: the name, stripped.
        description: the description, stripped.

    Raises:
        CodedError: an empty or too long name, a too long description, control characters.
    """
    if not name:
        raise CodedError("template_name_empty", "Give the template a name.")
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
        raise CodedError("control_characters", "The name and description cannot contain control characters.")
