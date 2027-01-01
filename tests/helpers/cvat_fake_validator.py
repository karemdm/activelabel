"""The strict checks of labels and annotations that ``FakeCvatServer`` applies, as CVAT does."""

from __future__ import annotations

import copy
import io
import json
import math
import re
from dataclasses import dataclass
from typing import Any

from PIL import Image

HOST = "cvat.test"
SHAPE_TYPES = ("rectangle", "polygon", "polyline", "points", "ellipse", "cuboid", "mask", "skeleton")
LABEL_TYPES = (
    "any",
    "rectangle",
    "polygon",
    "polyline",
    "points",
    "ellipse",
    "cuboid",
    "mask",
    "skeleton",
    "tag",
)
SOURCES = ("manual", "auto", "semi-auto", "file")
SHAPE_FIELDS = {
    "type",
    "frame",
    "label_id",
    "points",
    "rotation",
    "occluded",
    "outside",
    "z_order",
    "group",
    "source",
    "attributes",
    "elements",
}
TAG_FIELDS = {"frame", "label_id", "group", "source", "attributes"}
TRACK_FIELDS = {"frame", "label_id", "group", "source", "shapes", "attributes", "elements"}
TRACKED_FIELDS = {
    "type",
    "frame",
    "points",
    "rotation",
    "occluded",
    "outside",
    "z_order",
    "attributes",
    "keyframe",
}
ELEMENT_FIELDS = {
    "type",
    "frame",
    "label_id",
    "points",
    "occluded",
    "outside",
    "z_order",
    "source",
    "attributes",
}
ANNOTATION_KEYS = {"version", "tags", "shapes", "tracks"}
SPEC_FIELDS = {"id", "name", "mutable", "input_type", "default_value", "values"}
INPUT_TYPES = {"text", "number", "checkbox", "select", "radio"}
POINT_COUNT = {"rectangle": 4, "ellipse": 4, "cuboid": 16}
POINT_MIN = {"polygon": 6, "polyline": 4, "points": 2, "mask": 5}
LABEL_FIELDS = {"id", "name", "color", "type", "attributes", "sublabels", "svg", "has_parent"}
SUBLABEL_FIELDS = {"id", "name", "color", "type", "attributes", "has_parent"}  # no svg, no sublabels


class BadRequest(Exception):
    """A validation problem: the server answers 400 with this text."""


@dataclass
class Request:
    """One request the server received.

    Attributes:
        method: HTTP method.
        path: the path without the query string.
        params: query parameters (from ``params=`` and from the URL).
        body: the JSON body (None when there was none).
    """

    method: str
    path: str
    params: dict[str, Any]
    body: Any = None


class Response:
    """The part of ``requests.Response`` the adapter reads."""

    def __init__(self, status: int = 200, body: Any = None, raw: bytes | None = None) -> None:
        self.status_code = status
        self._body = body
        self.content = raw if raw is not None else (b"" if body is None else b"x")
        self.text = "" if body is None else json.dumps(body)

    def json(self) -> Any:
        """The JSON body.

        Returns:
            The decoded body.

        Raises:
            ValueError: the answer has no JSON body.
        """
        if self._body is None:
            raise ValueError("no JSON body")
        return self._body


def _number(value: Any, what: str) -> float:
    """A finite number (not a bool or a string).

    Args:
        value: the value to check.
        what: where it is, for the error text.

    Returns:
        The value as a float.

    Raises:
        BadRequest: not a finite number.
    """
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise BadRequest(f"{what}: expected a finite number, got {value!r}")
    return float(value)


def unknown_fields(raw: dict[str, Any], allowed: set[str], what: str) -> None:
    """Refuse fields CVAT's serializer does not have.

    Args:
        raw: the object received.
        allowed: its legal field names.
        what: where it is, for the error text.

    Raises:
        BadRequest: there are unknown fields.
    """
    extra = sorted(set(raw) - allowed)
    if extra:
        raise BadRequest(f"{what}: unknown field(s) {extra}")


def job_file_mapping(data: dict[str, Any], segment_size: int, files: list[str]) -> list[list[str]] | None:
    """Take CVAT's ``job_file_mapping`` out of the form fields ``job_file_mapping[j][k]`` of a data upload.

    Checked as CVAT does: not with ``segment_size``, another ``sorting_method`` or a frame selection;
    every file once, each one uploaded.

    Args:
        data: the form fields (the mapping fields are removed from it).
        segment_size: the ``segment_size`` of the task.
        files: the names of the uploaded files.

    Returns:
        The files of each job, in order; None when the upload has no mapping.

    Raises:
        BadRequest: the mapping cannot be used.
    """
    cells: dict[tuple[int, int], str] = {}
    for key in [k for k in data if k.startswith("job_file_mapping")]:
        hit = re.fullmatch(r"job_file_mapping\[(\d+)\]\[(\d+)\]", key)
        if hit is None:
            raise BadRequest(f"data: unexpected field {key}")
        cells[(int(hit[1]), int(hit[2]))] = str(data.pop(key))
    if not cells:
        return None
    if segment_size:
        raise BadRequest("data: job_file_mapping cannot be used with segment_size")
    if data.get("sorting_method", "lexicographical") != "lexicographical":
        raise BadRequest("data: job_file_mapping cannot be used with sorting_method")
    if any(data.get(k) not in (None, "") for k in ("start_frame", "stop_frame", "frame_filter")):
        raise BadRequest("data: job_file_mapping cannot be used with frame selection options")
    jobs: dict[int, list[str]] = {}
    for j, k in sorted(cells):
        jobs.setdefault(j, []).append(cells[(j, k)])
    mapping = list(jobs.values())
    every = [name for job in mapping for name in job]
    if len(set(every)) != len(every) or not set(every) <= set(files):
        raise BadRequest("data: job_file_mapping names each uploaded file at most once")
    return mapping


def base_name(name: str) -> str:
    """The name CVAT keeps of an uploaded file: Django drops the folders of the file name.

    Args:
        name: the file name of the upload.

    Returns:
        The name without folders.
    """
    return name.replace("\\", "/").rsplit("/", 1)[-1]


def mapping_order(frames: list[dict[str, Any]], mapping: list[list[str]]) -> list[int]:
    """Where each file of a ``job_file_mapping`` is among the uploaded frames (the task keeps its order).

    Args:
        frames: the uploaded frames (``name`` each), in upload order.
        mapping: the files of each job.

    Returns:
        The upload position of each frame of the task, in task order.
    """
    position = {str(fr["name"]): n for n, fr in enumerate(frames)}
    return [position[name] for job in mapping for name in job]


def png(width: int, height: int) -> bytes:
    """A small PNG of the given size.

    Args:
        width: pixels.
        height: pixels.

    Returns:
        The file bytes.
    """
    out = io.BytesIO()
    Image.new("RGB", (width, height), (90, 90, 90)).save(out, format="PNG")
    return out.getvalue()


def stored_svg(svg: Any, sublabels: list[dict[str, Any]]) -> str:
    """The drawing of a skeleton label as CVAT stores it: each ``data-label-name`` becomes the sublabel id.

    Args:
        svg: the ``svg`` sent (None or "" for none).
        sublabels: the sublabels just created (``id``, ``name``).

    Returns:
        The stored ``svg``.

    Raises:
        BadRequest: ``svg`` is not a text.
    """
    if not isinstance(svg, str | None):
        raise BadRequest("label: svg must be a string")
    out = svg or ""
    for sub in sublabels:
        out = out.replace(f'data-label-name="{sub["name"]}"', f'data-label-id="{sub["id"]}"')
    return out


def listed_label(label: dict[str, Any]) -> dict[str, Any]:
    """A top-level label as ``GET /api/labels?project_id=`` shows it: the parts of a skeleton nested only.

    CVAT lists no sublabel as a row of its own; each one comes inside its skeleton's ``sublabels``
    (``id``, ``name``, ``color``, ``type``, ``attributes``, ``has_parent``), without a ``parent_id``.

    Args:
        label: a top-level label of the server.

    Returns:
        A copy of it, ready to be listed.
    """
    keep = ("id", "name", "color", "type", "attributes")
    subs = [
        {**{k: copy.deepcopy(s[k]) for k in keep}, "has_parent": True} for s in label.get("sublabels") or []
    ]
    return {**copy.deepcopy({k: v for k, v in label.items() if k != "sublabels"}), "sublabels": subs}


def drop_label(labels: dict[int, dict[str, Any]], lid: int) -> Response:
    """``DELETE /api/labels/{id}``: the label goes, with the sublabels of a skeleton.

    Args:
        labels: every label of the server by id (changed here).
        lid: the label to delete.

    Returns:
        204, or 404 for an unknown label.
    """
    label = labels.pop(lid, None)
    if label is None:
        return Response(404, {"detail": "Not found."})
    for sub in label.get("sublabels") or []:
        labels.pop(sub["id"], None)
    return Response(204)


def _check_points(kind: str, points: Any, what: str) -> list[float]:
    """Validate the flat point list of a shape of ``kind``.

    Args:
        kind: the shape type.
        points: the ``points`` value.
        what: where it is, for the error text.

    Returns:
        The points as floats.

    Raises:
        BadRequest: wrong type, wrong count or non-numeric.
    """
    if not isinstance(points, list):
        raise BadRequest(f"{what}: points must be a list")
    pts = [_number(p, f"{what}.points") for p in points]
    if kind == "skeleton":
        if pts:
            raise BadRequest(f"{what}: a skeleton has no points of its own (its parts are in elements)")
        return pts
    if kind in POINT_COUNT and len(pts) != POINT_COUNT[kind]:
        raise BadRequest(f"{what}: a {kind} needs {POINT_COUNT[kind]} numbers, got {len(pts)}")
    if kind in POINT_MIN:
        if len(pts) < POINT_MIN[kind]:
            raise BadRequest(f"{what}: a {kind} needs at least {POINT_MIN[kind]} numbers, got {len(pts)}")
        if kind != "mask" and len(pts) % 2:
            raise BadRequest(f"{what}: a {kind} needs an even number of coordinates, got {len(pts)}")
    return pts


def check_spec(attr: Any, label: str, taken: set[str]) -> None:
    """Validate one attribute spec of a label (as ``POST``/``PATCH`` of a project sends it).

    Args:
        attr: the spec received.
        label: the name of the label, for the error text.
        taken: the lower-case names of the attributes the label already has (the new name is added).

    Raises:
        BadRequest: unknown fields, a bad ``input_type``, ``mutable``, ``values`` or ``default_value``,
            or a name the label already has.
    """
    what = f"label '{label}' attribute"
    if not isinstance(attr, dict):
        raise BadRequest(f"{what}: a spec is an object")
    unknown_fields(attr, SPEC_FIELDS, what)
    for needed in ("name", "mutable", "input_type", "default_value", "values"):
        if needed not in attr:
            raise BadRequest(f"{what}: missing {needed}")
    name = attr["name"]
    if not isinstance(name, str) or not name:
        raise BadRequest(f"{what}: name is required")
    if name.lower() in taken:
        raise BadRequest(f"{what}: the label already has an attribute named '{name}'")
    taken.add(name.lower())
    kind, values, default = attr["input_type"], attr["values"], attr["default_value"]
    if not isinstance(attr["mutable"], bool) or kind not in INPUT_TYPES:
        raise BadRequest(f"{what} '{name}': mutable is a boolean and input_type one of {sorted(INPUT_TYPES)}")
    if not isinstance(values, list) or not all(isinstance(v, str) for v in values):
        raise BadRequest(f"{what} '{name}': values is a list of strings")
    if not isinstance(default, str):
        raise BadRequest(f"{what} '{name}': default_value is a string")
    if kind == "number":
        if len(values) != 3 or any(not _is_number(v) for v in values) or float(values[2]) <= 0:
            raise BadRequest(f"{what} '{name}': a number has values [min, max, step]")
        if not _in_range(default, values):
            raise BadRequest(f"{what} '{name}': the default is not a number in its range")
    elif kind in ("select", "radio") and (not values or default not in values):
        raise BadRequest(f"{what} '{name}': the default must be one of the values")
    elif kind == "checkbox" and (default not in ("true", "false") or values != [default]):
        raise BadRequest(f"{what} '{name}': a checkbox has the default as its only value")


def _is_number(text: str) -> bool:
    """Whether a text is a finite number.

    Args:
        text: the text.

    Returns:
        True when it parses to a finite float.
    """
    try:
        return math.isfinite(float(text))
    except ValueError:
        return False


def _in_range(text: str, values: list[str]) -> bool:
    """Whether a text is a number within ``[min, max]`` of a number attribute.

    Args:
        text: the value.
        values: the spec's ``[min, max, step]``.

    Returns:
        True when it is.
    """
    return _is_number(text) and float(values[0]) <= float(text) <= float(values[1])


def _check_value(spec: dict[str, Any], value: str, what: str) -> None:
    """Check the value of an attribute against the spec's ``input_type``.

    Args:
        spec: the attribute spec.
        value: the value (text).
        what: where it is, for the error text.

    Raises:
        BadRequest: the value does not fit the spec.
    """
    kind, values = spec.get("input_type", "text"), spec.get("values", [])
    ok = (
        value in ("true", "false")
        if kind == "checkbox"
        else value in values
        if kind in ("select", "radio")
        else _in_range(value, values)
        if kind == "number"
        else True
    )
    if not ok:
        raise BadRequest(f"{what}: {value!r} is not a valid {kind} value for '{spec.get('name')}'")


class Validator:
    """Checks and normalizes annotation objects against one task (and optionally one job's frames)."""

    def __init__(self, labels: dict[int, dict[str, Any]], size: int, frames: range, ids_ok: bool) -> None:
        """Create the validator.

        Args:
            labels: the labels of the task by id (sublabels included).
            size: number of frames of the task.
            frames: the task frames the request may touch (the whole task or one job).
            ids_ok: whether ``id`` is a legal field (PATCH update / delete).
        """
        self.labels = labels
        self.size = size
        self.frames = frames
        self.ids_ok = ids_ok

    def _fields(self, raw: dict[str, Any], allowed: set[str], what: str) -> None:
        unknown_fields(raw, allowed | ({"id"} if self.ids_ok else set()), what)

    def frame(self, value: Any, what: str) -> int:
        """Check a frame number.

        Args:
            value: the frame.
            what: where it is, for the error text.

        Returns:
            The frame.

        Raises:
            BadRequest: not an integer or outside the task (or the job).
        """
        if isinstance(value, bool) or not isinstance(value, int):
            raise BadRequest(f"{what}: frame must be an integer")
        if not 0 <= value < self.size:
            raise BadRequest(f"{what}: frame {value} is outside the task (0..{self.size - 1})")
        if value not in self.frames:
            raise BadRequest(
                f"{what}: frame {value} is outside the job ({self.frames.start}..{self.frames.stop - 1})"
            )
        return value

    def label(self, value: Any, what: str, kind: str | None) -> dict[str, Any]:
        """Check a label id (and that the label allows ``kind``).

        Args:
            value: the label id.
            what: where it is, for the error text.
            kind: the shape type to place with it, ``"tag"`` for a tag, None to skip the type check.

        Returns:
            The label.

        Raises:
            BadRequest: unknown label or a type the label does not allow.
        """
        label = self.labels.get(value) if isinstance(value, int) and not isinstance(value, bool) else None
        if label is None:
            raise BadRequest(f"{what}: label_id {value!r} is not a label of this task")
        if kind is not None and label["type"] != "any" and label["type"] != kind:
            raise BadRequest(f"{what}: a '{label['type']}' label cannot have a '{kind}'")
        return label

    def attributes(
        self, value: Any, label: dict[str, Any], what: str, mutable: bool | None = None
    ) -> list[dict[str, Any]]:
        """Check the attribute values against the specs of the label.

        Args:
            value: the ``attributes`` list.
            label: the label of the object.
            what: where it is, for the error text.
            mutable: for a track (False) or one of its keyframes (True): only attributes with that
                ``mutable`` flag may be given; None (plain shapes, tags) allows every attribute.

        Returns:
            The attribute values.

        Raises:
            BadRequest: bad shape of the list, a spec that belongs to another label, a value that does not
                fit its spec or an attribute on the wrong level of a track.
        """
        if not isinstance(value, list):
            raise BadRequest(f"{what}: attributes must be a list")
        specs = {a["id"]: a for a in label.get("attributes", [])}
        for item in value:
            if not isinstance(item, dict) or set(item) != {"spec_id", "value"}:
                raise BadRequest(f"{what}: an attribute is {{spec_id, value}}")
            if item["spec_id"] not in specs:
                raise BadRequest(
                    f"{what}: spec_id {item['spec_id']!r} is not an attribute of label {label['id']}"
                )
            if not isinstance(item["value"], str):
                raise BadRequest(f"{what}: attribute values are strings")
            spec = specs[item["spec_id"]]
            _check_value(spec, item["value"], what)
            if mutable is not None and bool(spec.get("mutable", True)) != mutable:
                level = "keyframes" if mutable else "the track"
                raise BadRequest(f"{what}: attribute '{spec.get('name')}' does not belong to {level}")
        return copy.deepcopy(value)

    def _common(self, raw: dict[str, Any], what: str) -> tuple[bool, int, int, str]:
        occluded = raw.get("occluded", False)
        z_order = raw.get("z_order", 0)
        group = raw.get("group", 0)
        source = raw.get("source", "manual")
        if not isinstance(occluded, bool):
            raise BadRequest(f"{what}: occluded must be a boolean")
        if isinstance(z_order, bool) or not isinstance(z_order, int):
            raise BadRequest(f"{what}: z_order must be an integer")
        if isinstance(group, bool) or not isinstance(group, int) or group < 0:
            raise BadRequest(f"{what}: group must be a non-negative integer")
        if source not in SOURCES:
            raise BadRequest(f"{what}: source must be one of {SOURCES}")
        return occluded, z_order, group, source

    def _rotation(self, raw: dict[str, Any], kind: str, what: str) -> float:
        rotation = _number(raw.get("rotation", 0), f"{what}.rotation")
        if not 0 <= rotation < 360:
            raise BadRequest(f"{what}: rotation must be in [0, 360)")
        if rotation and kind not in ("rectangle", "ellipse"):
            raise BadRequest(f"{what}: only rectangles and ellipses can be rotated")
        return rotation

    def shape(self, raw: Any, what: str) -> dict[str, Any]:
        """Validate and normalize one shape (with defaults filled in, as CVAT returns it).

        Args:
            raw: the shape received.
            what: where it is, for the error text.

        Returns:
            The normalized shape.

        Raises:
            BadRequest: anything CVAT would refuse.
        """
        if not isinstance(raw, dict):
            raise BadRequest(f"{what}: a shape is an object")
        self._fields(raw, SHAPE_FIELDS, what)
        for needed in ("type", "frame", "label_id", "points"):
            if needed not in raw:
                raise BadRequest(f"{what}: missing {needed}")
        kind = raw["type"]
        if kind not in SHAPE_TYPES:
            raise BadRequest(f"{what}: unknown shape type {kind!r}")
        frame = self.frame(raw["frame"], what)
        label = self.label(raw["label_id"], what, kind)
        occluded, z_order, group, source = self._common(raw, what)
        outside = raw.get("outside", False)
        if not isinstance(outside, bool):
            raise BadRequest(f"{what}: outside must be a boolean")
        out: dict[str, Any] = {
            "type": kind,
            "frame": frame,
            "label_id": label["id"],
            "points": _check_points(kind, raw["points"], what),
            "rotation": self._rotation(raw, kind, what),
            "occluded": occluded,
            "outside": outside,
            "z_order": z_order,
            "group": group,
            "source": source,
            "attributes": self.attributes(raw.get("attributes", []), label, what),
            "elements": self.elements(raw.get("elements", []), label, kind, frame, what),
        }
        if "id" in raw:
            out["id"] = raw["id"]
        return out

    def elements(
        self, raw: Any, label: dict[str, Any], kind: str, frame: int | None, what: str
    ) -> list[dict[str, Any]]:
        """Validate the parts of a skeleton (and refuse parts on any other shape).

        Args:
            raw: the ``elements`` list.
            label: the label of the skeleton.
            kind: the type of the parent shape.
            frame: the frame of the parent shape (None for a track).
            what: where it is, for the error text.

        Returns:
            The normalized parts.

        Raises:
            BadRequest: parts on a non-skeleton, or parts that do not fit the sublabels.
        """
        if not isinstance(raw, list):
            raise BadRequest(f"{what}: elements must be a list")
        if kind != "skeleton":
            if raw:
                raise BadRequest(f"{what}: only a skeleton has elements")
            return []
        if not raw:
            raise BadRequest(f"{what}: a skeleton needs its elements")
        subs = {s["id"] for s in label.get("sublabels", [])}
        parts: list[dict[str, Any]] = []
        for n, part in enumerate(raw):
            where = f"{what}.elements[{n}]"
            if not isinstance(part, dict):
                raise BadRequest(f"{where}: an element is an object")
            self._fields(part, ELEMENT_FIELDS | {"shapes", "group"}, where)
            if part.get("label_id") not in subs:
                raise BadRequest(
                    f"{where}: label_id {part.get('label_id')!r} is not a sublabel of the skeleton"
                )
            if "shapes" in part:  # an element of a track
                parts.append(self._track_element(part, where))
                continue
            sub = self.labels[part["label_id"]]
            shape = self.shape(
                {"type": "points", "frame": frame, **{k: v for k, v in part.items() if k != "type"}}, where
            )
            shape["label_id"] = sub["id"]
            parts.append(shape)
        return parts

    def _track_element(self, part: dict[str, Any], where: str) -> dict[str, Any]:
        sub = self.labels[part["label_id"]]
        shapes = self.tracked_shapes(part["shapes"], sub, "points", where)
        return {"label_id": sub["id"], "shapes": shapes, "attributes": [], "group": 0, "source": "manual"}

    def tag(self, raw: Any, what: str) -> dict[str, Any]:
        """Validate and normalize one tag.

        Args:
            raw: the tag received.
            what: where it is, for the error text.

        Returns:
            The normalized tag.

        Raises:
            BadRequest: anything CVAT would refuse.
        """
        if not isinstance(raw, dict):
            raise BadRequest(f"{what}: a tag is an object")
        self._fields(raw, TAG_FIELDS, what)
        for needed in ("frame", "label_id"):
            if needed not in raw:
                raise BadRequest(f"{what}: missing {needed}")
        frame = self.frame(raw["frame"], what)
        label = self.label(raw["label_id"], what, "tag")
        _, _, group, source = self._common(raw, what)
        out = {
            "frame": frame,
            "label_id": label["id"],
            "group": group,
            "source": source,
            "attributes": self.attributes(raw.get("attributes", []), label, what),
        }
        if "id" in raw:
            out["id"] = raw["id"]
        return out

    def tracked_shapes(
        self, raw: Any, label: dict[str, Any], kind: str | None, what: str
    ) -> list[dict[str, Any]]:
        """Validate the keyframes of a track.

        Args:
            raw: the ``shapes`` list of the track.
            label: the label of the track.
            kind: the shape type all keyframes must have (None: the type of the first one).
            what: where it is, for the error text.

        Returns:
            The normalized keyframes, in frame order.

        Raises:
            BadRequest: empty, mixed types, repeated or out-of-range frames, bad geometry.
        """
        if not isinstance(raw, list) or not raw:
            raise BadRequest(f"{what}: a track needs at least one shape")
        out: list[dict[str, Any]] = []
        seen: set[int] = set()
        for n, item in enumerate(raw):
            where = f"{what}.shapes[{n}]"
            if not isinstance(item, dict):
                raise BadRequest(f"{where}: a tracked shape is an object")
            self._fields(item, TRACKED_FIELDS, where)
            for needed in ("type", "frame", "points"):
                if needed not in item:
                    raise BadRequest(f"{where}: missing {needed}")
            kind = kind or item["type"]
            if item["type"] != kind or kind not in SHAPE_TYPES:
                raise BadRequest(f"{where}: every shape of a track has the same type ({kind})")
            frame = self.frame(item["frame"], where)
            if frame in seen:
                raise BadRequest(f"{where}: two keyframes on frame {frame}")
            seen.add(frame)
            occluded, z_order, _, _ = self._common(item, where)
            outside = item.get("outside", False)
            if not isinstance(outside, bool):
                raise BadRequest(f"{where}: outside must be a boolean")
            shape = {
                "type": kind,
                "frame": frame,
                "points": _check_points(kind, item["points"], where),
                "rotation": self._rotation(item, kind, where),
                "occluded": occluded,
                "outside": outside,
                "z_order": z_order,
                "attributes": self.attributes(item.get("attributes", []), label, where, True),
            }
            if "keyframe" in item:
                shape["keyframe"] = bool(item["keyframe"])
            if "id" in item:
                shape["id"] = item["id"]
            out.append(shape)
        return sorted(out, key=lambda s: s["frame"])

    def track(self, raw: Any, what: str) -> dict[str, Any]:
        """Validate and normalize one track.

        Args:
            raw: the track received.
            what: where it is, for the error text.

        Returns:
            The normalized track.

        Raises:
            BadRequest: anything CVAT would refuse.
        """
        if not isinstance(raw, dict):
            raise BadRequest(f"{what}: a track is an object")
        self._fields(raw, TRACK_FIELDS, what)
        for needed in ("frame", "label_id", "shapes"):
            if needed not in raw:
                raise BadRequest(f"{what}: missing {needed}")
        first = self.frame(raw["frame"], what)
        label = self.label(raw["label_id"], what, None)
        shapes = self.tracked_shapes(raw["shapes"], label, None, what)
        if label["type"] not in ("any", shapes[0]["type"]):
            raise BadRequest(f"{what}: a '{label['type']}' label cannot have a '{shapes[0]['type']}' track")
        if first != shapes[0]["frame"]:
            raise BadRequest(
                f"{what}: frame {first} is not the frame of the first keyframe {shapes[0]['frame']}"
            )
        _, _, group, source = self._common(raw, what)
        out = {
            "frame": first,
            "label_id": label["id"],
            "group": group,
            "source": source,
            "shapes": shapes,
            "attributes": self.attributes(raw.get("attributes", []), label, what, False),
            "elements": [],
        }
        if shapes[0]["type"] == "skeleton":
            out["elements"] = self.elements(raw.get("elements", []), label, "skeleton", None, what)
        elif raw.get("elements"):
            raise BadRequest(f"{what}: only a skeleton has elements")
        if "id" in raw:
            out["id"] = raw["id"]
        return out
