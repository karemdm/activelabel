"""Groups drawn on the similarity map (#1290): a name, a colour, an outline and the images inside it.

A group keeps the ids of its images, not only its outline: the outline is in positions of the map it was drawn
on (its ``points_version``) and stops meaning anything when the map is computed again. Such a group reads as
``outdated`` until it is drawn again or kept by its images (``ids_only``, no outline). The images inside an
outline are worked out here, over every point of the map, with the even-odd rule (where the outline crosses
itself, the crossed area is outside).

The groups of a project are in ``<project>/map_groups.json``.
"""

from __future__ import annotations

import uuid
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

from activelabel.core.errors import CodedError
from activelabel.core.locks import folder_lock_registry
from activelabel.core.storage import known_fields, read_json, write_json

GROUPS_FILE = "map_groups.json"
MAX_GROUPS = 50  # per project
MAX_NAME = 60  # characters of a name
COLOURS = 8  # the --group-1..8 tokens of the interface
MIN_POINTS = 3  # corners of an outline
OK, OUTDATED, IDS_ONLY = "ok", "outdated", "ids_only"
_lock_for = folder_lock_registry()


class GroupNotFound(KeyError):
    """No drawn group with this id."""


class GroupNameTaken(CodedError):
    """Another group of the project has this name (HTTP 409)."""


@dataclass
class DrawnGroup:
    """One group drawn on the map.

    Attributes:
        id: Its id (stays when it is renamed or drawn again).
        name: Its name, unique in the project without regard to case.
        color_index: Its colour, 0 to 7.
        polygon: The corners of its outline, in positions of the map (0 to 1); empty for ``ids_only``.
        ids: The images inside it.
        points_version: The version of the map the outline was drawn on.
        status: ``ok`` or ``ids_only`` as stored (``outdated`` is worked out on reading).
    """

    id: str
    name: str
    color_index: int
    polygon: list[list[float]] = field(default_factory=list)
    ids: list[str] = field(default_factory=list)
    points_version: str = ""
    status: str = OK


def inside(polygon: list[list[float]], x: float, y: float) -> bool:
    """Whether a point is inside an outline, by the even-odd rule.

    Args:
        polygon: The corners of the outline.
        x: The point.
        y: The point.

    Returns:
        True inside (a ray from the point crosses the outline an odd number of times).
    """
    found = False
    j = len(polygon) - 1
    for i, (xi, yi) in enumerate(polygon):
        xj, yj = polygon[j]
        if (yi > y) != (yj > y) and x < (xj - xi) * (y - yi) / (yj - yi) + xi:
            found = not found
        j = i
    return found


def ids_inside(polygon: list[list[float]], points: dict[str, Any]) -> list[str]:
    """The images of the map inside an outline.

    Args:
        polygon: The corners of the outline.
        points: The points of the map (``ids`` and ``xy``).

    Returns:
        Their ids, in the order of the map.
    """
    pairs = zip(points.get("ids") or [], points.get("xy") or [], strict=False)
    return [str(i) for i, (x, y) in pairs if inside(polygon, float(x), float(y))]


def clean_name(name: str) -> str:
    """A name as it is kept.

    Args:
        name: The name typed.

    Returns:
        It without the spaces around it.

    Raises:
        CodedError: ``group_name_empty`` or ``group_name_long``.
    """
    name = (name or "").strip()
    if not name:
        raise CodedError("group_name_empty", "Give the group a name.")
    if len(name) > MAX_NAME:
        raise CodedError("group_name_long", "A group name has at most 60 characters.", max=MAX_NAME)
    return name


def clean_outline(polygon: list[list[float]]) -> list[list[float]]:
    """An outline as it is kept.

    Args:
        polygon: The corners sent.

    Returns:
        The corners as pairs of numbers.

    Raises:
        CodedError: ``group_outline_small`` below three corners.
    """
    corners = [[float(p[0]), float(p[1])] for p in polygon or [] if len(p) >= 2]
    if len(corners) < MIN_POINTS:
        raise CodedError("group_outline_small", "The outline needs at least 3 points.")
    return corners


def shown(group: DrawnGroup, version: str) -> dict[str, Any]:
    """A group as the interface reads it.

    Args:
        group: The stored group.
        version: The version of the points of the map now.

    Returns:
        Its fields with ``size``, and ``outdated`` as status when its outline is of another map.
    """
    status = OUTDATED if group.status == OK and group.points_version != version else group.status
    return {**asdict(group), "status": status, "size": len(group.ids)}


class GroupStore:
    """The drawn groups of one project."""

    def __init__(self, project_dir: Path) -> None:
        """Bind the store to a project folder.

        Args:
            project_dir: The folder of the project.
        """
        self.path = project_dir / GROUPS_FILE
        self.lock = _lock_for(project_dir)

    def load(self) -> list[DrawnGroup]:
        """The groups, in the order they were made.

        Returns:
            The stored groups.
        """
        data = read_json(self.path, {}) or {}
        return [DrawnGroup(**known_fields(DrawnGroup, g)) for g in data.get("groups") or []]

    def save(self, groups: list[DrawnGroup]) -> None:
        """Write the groups.

        Args:
            groups: Every group of the project.
        """
        write_json(self.path, {"groups": [asdict(g) for g in groups]})

    def listed(self, version: str, existing: set[str]) -> tuple[list[dict[str, Any]], int]:
        """The groups as the interface reads them, without the images that left the project.

        Args:
            version: The version of the points of the map now.
            existing: Ids of the images of the project (active or excluded).

        Returns:
            The groups (see :func:`shown`) and how many images were dropped from them (saved without them).
        """
        with self.lock:
            groups = self.load()
            gone = 0
            for group in groups:
                kept = [i for i in group.ids if i in existing]
                gone += len(group.ids) - len(kept)
                group.ids = kept
            if gone:
                self.save(groups)
            return [shown(g, version) for g in groups], gone

    def create(
        self, name: str, color_index: int, polygon: list[list[float]], points: dict[str, Any], version: str
    ) -> dict[str, Any]:
        """Add a group drawn on the map now.

        Args:
            name: Its name.
            color_index: Its colour, 0 to 7.
            polygon: Its outline.
            points: The points of the map (every one, not a sample).
            version: The version of those points.

        Returns:
            The new group (see :func:`shown`).

        Raises:
            CodedError: ``group_limit`` past 50 groups, ``group_outline_empty`` without an image inside, and
                errors of :func:`clean_name` and :func:`clean_outline`.
            GroupNameTaken: Another group has the name.
        """
        name = clean_name(name)
        corners = clean_outline(polygon)
        ids = ids_inside(corners, points)
        if not ids:
            raise CodedError("group_outline_empty", "No image inside the outline.")
        with self.lock:
            groups = self.load()
            if len(groups) >= MAX_GROUPS:
                raise CodedError("group_limit", "Limit of 50 groups per project.", max=MAX_GROUPS)
            _check_free(groups, name, "")
            group = DrawnGroup(uuid.uuid4().hex[:12], name, int(color_index) % COLOURS, corners, ids, version)
            self.save([*groups, group])
            return shown(group, version)

    def change(self, group_id: str, version: str, **fields: Any) -> dict[str, Any]:
        """Rename a group, change its colour, keep it by its images or draw its outline again.

        Args:
            group_id: The group.
            version: The version of the points of the map now.
            **fields: ``name``, ``color_index``, ``status="ids_only"`` (no outline, the images stay) or
                ``polygon`` with ``points`` (the outline on the map now: its images are worked out again).

        Returns:
            The group changed (see :func:`shown`).

        Raises:
            GroupNotFound: No group with this id.
            GroupNameTaken: Another group has the new name.
            CodedError: The errors of :func:`clean_name` and :func:`clean_outline`, and
                ``group_outline_empty``.
        """
        with self.lock:
            groups = self.load()
            group = _find(groups, group_id)
            if fields.get("name") is not None:
                name = clean_name(fields["name"])
                _check_free(groups, name, group_id)
                group.name = name
            if fields.get("color_index") is not None:
                group.color_index = int(fields["color_index"]) % COLOURS
            if fields.get("polygon") is not None:
                _redraw(group, clean_outline(fields["polygon"]), fields.get("points") or {}, version)
            elif fields.get("status") == IDS_ONLY:
                group.status, group.polygon = IDS_ONLY, []
            self.save(groups)
            return shown(group, version)

    def keep_all(self, version: str) -> int:
        """Keep every outdated group by its images.

        Args:
            version: The version of the points of the map now.

        Returns:
            How many groups changed.
        """
        with self.lock:
            groups = self.load()
            old = [g for g in groups if g.status == OK and g.points_version != version]
            for group in old:
                group.status, group.polygon = IDS_ONLY, []
            if old:
                self.save(groups)
            return len(old)

    def delete(self, group_id: str) -> bool:
        """Delete a group (the images stay as they are).

        Args:
            group_id: The group.

        Returns:
            False when there was no such group.
        """
        with self.lock:
            groups = self.load()
            left = [g for g in groups if g.id != group_id]
            if len(left) == len(groups):
                return False
            self.save(left)
            return True

    def get(self, group_id: str) -> DrawnGroup:
        """A group.

        Args:
            group_id: The group.

        Returns:
            The group.

        Raises:
            GroupNotFound: When it does not exist.
        """
        return _find(self.load(), group_id)

    def ids_of(self, group_id: str) -> set[str]:
        """The images of a group.

        Args:
            group_id: The group.

        Returns:
            Their ids (empty for a group that does not exist).
        """
        return next((set(g.ids) for g in self.load() if g.id == group_id), set())


def _find(groups: list[DrawnGroup], group_id: str) -> DrawnGroup:
    """The group with an id.

    Args:
        groups: The groups of the project.
        group_id: The id.

    Returns:
        The group.

    Raises:
        GroupNotFound: No group with this id.
    """
    for group in groups:
        if group.id == group_id:
            return group
    raise GroupNotFound(group_id)


def _check_free(groups: list[DrawnGroup], name: str, group_id: str) -> None:
    """Refuse a name another group has (case is not looked at).

    Args:
        groups: The groups of the project.
        name: The name wanted.
        group_id: The group that wants it (empty for a new one).

    Raises:
        GroupNameTaken: Another group has it.
    """
    if any(g.name.casefold() == name.casefold() and g.id != group_id for g in groups):
        raise GroupNameTaken("group_name_taken", "A group with this name already exists.", name=name)


def _redraw(group: DrawnGroup, corners: list[list[float]], points: dict[str, Any], version: str) -> None:
    """Give a group a new outline on the map now; its images are the ones inside.

    Args:
        group: The group.
        corners: The new outline.
        points: The points of the map now.
        version: Their version.

    Raises:
        CodedError: ``group_outline_empty`` without an image inside.
    """
    ids = ids_inside(corners, points)
    if not ids:
        raise CodedError("group_outline_empty", "No image inside the outline.")
    group.polygon, group.ids, group.points_version, group.status = corners, ids, version, OK
