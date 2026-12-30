"""The keypoint schema of a project: point names, left/right pairs and the skeleton (#315).

A pose label is a list of points by index (:data:`activelabel.labels.model.Keypoint`); this module is what
gives the indexes a meaning:

* **names**: one name per point, in the order of the points (``nose``, ``left_eye``...);
* **flip pairs**: ``[left, right]`` point indexes that swap places when the image is mirrored (``None`` when
  the pairs were never defined, ``[]`` when none of the points has a twin);
* **skeleton**: ``[a, b]`` point indexes joined by a line (the viewer draws them; COCO ``skeleton``, FiftyOne
  ``KeypointSkeleton``);
* **sigmas** (optional): the OKS tolerance of each point in the keypoint mAP (:func:`sigmas_for`).

Indexes are 0-based everywhere here and in ``project.json``; the COCO ``skeleton`` is 1-based, so
:func:`from_coco_skeleton` and :func:`skeleton_for_coco` convert. The functions are pure (no file is read).
"""

from __future__ import annotations

import html
import math
import re
from typing import Any

from activelabel.core.errors import CodedError
from activelabel.core.textcheck import has_control_characters

MAX_POINTS = 500
MAX_POINT_NAME = 100

_SIDES = {
    "left": "left",
    "l": "left",
    "esquerdo": "left",
    "esquerda": "left",
    "right": "right",
    "r": "right",
    "direito": "right",
    "direita": "right",
}
_SIDE_WORDS = "left|right|l|r|esquerdo|esquerda|direito|direita"
_SIDE_FIRST = re.compile(rf"^({_SIDE_WORDS})[ _.\-]+(.+)$")
_SIDE_LAST = re.compile(rf"^(.+)[ _.\-]+({_SIDE_WORDS})$")
_TAG = re.compile(r"<(circle|line)\b([^>]*)>")
_ATTRIBUTE = re.compile(r"([\w-]+)\s*=\s*\"([^\"]*)\"")


# The tolerance of each point in the keypoint similarity (OKS) of the keypoint mAP (#878): COCO's per-point
# sigmas for the 17 body points, otherwise one value for every point, about the mean of COCO's.
DEFAULT_SIGMA = 0.07
COCO_BODY = (
    "nose",
    "left_eye",
    "right_eye",
    "left_ear",
    "right_ear",
    "left_shoulder",
    "right_shoulder",
    "left_elbow",
    "right_elbow",
    "left_wrist",
    "right_wrist",
    "left_hip",
    "right_hip",
    "left_knee",
    "right_knee",
    "left_ankle",
    "right_ankle",
)
COCO_SIGMAS = (
    0.026,
    0.025,
    0.025,
    0.035,
    0.035,
    0.079,
    0.079,
    0.072,
    0.072,
    0.062,
    0.062,
    0.107,
    0.107,
    0.087,
    0.087,
    0.089,
    0.089,
)


def default_names(count: int) -> list[str]:
    """The names a file without them gets: ``kp1``, ``kp2``... (the ones the COCO export always used).

    Args:
        count: how many points.

    Returns:
        The names.
    """
    return [f"kp{k + 1}" for k in range(count)]


def check_names(names: Any) -> list[str]:
    """Check the point names: a list of distinct, non-empty texts without control characters.

    Args:
        names: the names as given.

    Returns:
        The names, stripped.

    Raises:
        CodedError: ``too_many_keypoints``, ``keypoint_name_invalid`` (not a text, empty or with control
            characters), ``keypoint_name_too_long`` or ``keypoint_name_repeated`` (ignoring case).
    """
    if not isinstance(names, list | tuple):
        raise CodedError("keypoint_name_invalid", "The point names must be a list of texts.", name="")
    if len(names) > MAX_POINTS:
        raise CodedError(
            "too_many_keypoints", f"Too many points (max {MAX_POINTS}).", max=MAX_POINTS, count=len(names)
        )
    clean: list[str] = []
    seen: set[str] = set()
    for raw in names:
        name = raw.strip() if isinstance(raw, str) else ""
        if not name or has_control_characters(name):
            raise CodedError(
                "keypoint_name_invalid",
                "A point name cannot be empty or have control characters.",
                name=str(raw)[:30],
            )
        if len(name) > MAX_POINT_NAME:
            raise CodedError(
                "keypoint_name_too_long",
                f"The point name '{name[:30]}...' is too long (max {MAX_POINT_NAME} characters).",
                max=MAX_POINT_NAME,
                name=name[:30],
            )
        if name.lower() in seen:
            raise CodedError(
                "keypoint_name_repeated", f"The point name '{name[:30]}' is used twice.", name=name[:30]
            )
        seen.add(name.lower())
        clean.append(name)
    return clean


def _index_pairs(value: Any, count: int, code: str, what: str, distinct: bool) -> list[list[int]]:
    """Check a list of ``[a, b]`` point indexes.

    Args:
        value: the list as given.
        count: how many points the project names; every index must be below it.
        code: the error code to raise.
        what: what the list is, for the English message.
        distinct: whether a point may be in one pair only (flip pairs) or in several (skeleton lines).

    Returns:
        The pairs as lists of two ints.

    Raises:
        CodedError: with ``code``: not a list of pairs of whole numbers below ``count``, a point joined to
            itself, a pair given twice, or (``distinct``) a point in two pairs.
    """
    message = f"The {what} must be a list of [a, b] point numbers, each below the number of points ({count})."
    if not isinstance(value, list | tuple):
        raise CodedError(code, message, count=count)
    seen: set[int] = set()
    lines: set[frozenset[int]] = set()
    out: list[list[int]] = []
    for pair in value:
        if (
            not isinstance(pair, list | tuple)
            or len(pair) != 2
            or any(isinstance(i, bool) or not isinstance(i, int) or not 0 <= i < count for i in pair)
            or pair[0] == pair[1]
        ):
            raise CodedError(code, message, count=count)
        key = frozenset(pair)
        if key in lines or (distinct and seen & key):
            raise CodedError(code, message, count=count)
        lines.add(key)
        seen.update(pair)
        out.append([int(pair[0]), int(pair[1])])
    return out


def check_flip_pairs(pairs: Any, count: int) -> list[list[int]] | None:
    """Check the left/right pairs (each point in one pair at most).

    Args:
        pairs: the pairs as given, or None when they are not defined.
        count: how many points the project names.

    Returns:
        The pairs, or None when they are not defined.

    Raises:
        CodedError: ``keypoint_pairs_invalid``.
    """
    if pairs is None:
        return None
    return _index_pairs(pairs, count, "keypoint_pairs_invalid", "left/right pairs", True)


def check_skeleton(edges: Any, count: int) -> list[list[int]]:
    """Check the skeleton lines.

    Args:
        edges: the lines as given.
        count: how many points the project names.

    Returns:
        The lines.

    Raises:
        CodedError: ``keypoint_skeleton_invalid``.
    """
    return _index_pairs(edges, count, "keypoint_skeleton_invalid", "skeleton lines", False)


def check_schema(
    names: Any, flip_pairs: Any, skeleton: Any
) -> tuple[list[str], list[list[int]] | None, list[list[int]]]:
    """Check a whole schema: the pairs and the lines may only name the points that the names list.

    Args:
        names: the point names as given.
        flip_pairs: the left/right pairs as given, or None when not defined.
        skeleton: the skeleton lines as given.

    Returns:
        ``(names, flip_pairs, skeleton)`` checked and cleaned.

    Raises:
        CodedError: see :func:`check_names`, :func:`check_flip_pairs` and :func:`check_skeleton`.
    """
    clean = check_names(names)
    return clean, check_flip_pairs(flip_pairs, len(clean)), check_skeleton(skeleton, len(clean))


def schema_for(stored: dict[str, Any] | None, points: int) -> dict[str, Any]:
    """The schema to use for labels with ``points`` points: the stored one when it describes that many points.

    A schema that names another number of points (the project was named before the labels changed) is not
    used: its indexes would point at the wrong keypoints.

    Args:
        stored: ``{"names", "flip_pairs", "skeleton"}`` of a project or a dataset version, or None.
        points: how many points the labels have.

    Returns:
        The stored schema when its names are ``points`` many; else the default names ``kp1``... with the pairs
        not defined and no skeleton.
    """
    if stored and len(stored.get("names") or []) == points:
        return {
            "names": list(stored["names"]),
            "flip_pairs": stored.get("flip_pairs"),
            "skeleton": stored.get("skeleton") or [],
        }
    return {"names": default_names(points), "flip_pairs": None, "skeleton": []}


def _plain(name: str) -> str:
    """A point name compared loosely: lower case, with spaces, dots and dashes as underscores.

    Args:
        name: the point name.

    Returns:
        The name in that form.
    """
    return re.sub(r"[ .\-]+", "_", name.strip().lower())


def sigmas_for(stored: dict[str, Any] | None, points: int) -> list[float]:
    """The OKS tolerance of each point (#878): the schema's ``sigmas``, COCO's for the body, else the default.

    A schema may keep an optional ``sigmas`` list (one positive number per point); one that does not fit the
    points is not used. Without it, a schema whose names are COCO's 17 body points (in COCO's order, compared
    without case, spaces or dashes) gets COCO's values, and any other gets :data:`DEFAULT_SIGMA` for every
    point, whatever the number of points.

    Args:
        stored: ``{"names", "flip_pairs", "skeleton", "sigmas"}`` of a project or a dataset version, or None.
        points: how many points the labels have.

    Returns:
        ``points`` tolerances.
    """
    own = (stored or {}).get("sigmas")
    if (
        isinstance(own, list)
        and len(own) == points
        and all(isinstance(s, int | float) and not isinstance(s, bool) and 0 < s <= 1 for s in own)
    ):
        return [float(s) for s in own]
    names = schema_for(stored, points)["names"]
    if tuple(_plain(n) for n in names) == COCO_BODY:
        return list(COCO_SIGMAS)
    return [DEFAULT_SIGMA] * points


def flip_idx(count: int, pairs: list[list[int]] | None) -> list[int]:
    """The permutation a horizontal flip applies to the points (YOLO ``flip_idx``).

    Args:
        count: how many points.
        pairs: the left/right pairs (None or empty: no point changes place).

    Returns:
        For each point, the index of the point that takes its place after the flip.
    """
    order = list(range(count))
    for a, b in pairs or []:
        if a < count and b < count:
            order[a], order[b] = b, a
    return order


def pairs_from_flip_idx(order: Any) -> list[list[int]] | None:
    """The left/right pairs of a YOLO ``flip_idx``.

    Args:
        order: the ``flip_idx`` value of a ``data.yaml``.

    Returns:
        The pairs ``[i, flip_idx[i]]`` with ``i`` below its twin; None when ``order`` is not a permutation of
        ``0..n-1`` made of swaps.
    """
    if not isinstance(order, list) or any(isinstance(i, bool) or not isinstance(i, int) for i in order):
        return None
    if sorted(order) != list(range(len(order))) or any(order[order[i]] != i for i in range(len(order))):
        return None
    return [[i, j] for i, j in enumerate(order) if i < j]


def infer_pairs(names: list[str]) -> list[list[int]]:
    """Left/right pairs the names suggest: ``left_eye``/``right_eye``, ``eye_l``/``eye_r``, ``olho_esquerdo``.

    Args:
        names: the point names.

    Returns:
        ``[left, right]`` for each name whose twin with the other side exists, by left index; empty when the
        names do not carry a side.
    """
    sides: dict[str, dict[str, int]] = {}
    for index, name in enumerate(names):
        low = name.strip().lower()
        found = _SIDE_FIRST.match(low)
        base, side = (found.group(2), found.group(1)) if found else (None, None)
        if base is None:
            found = _SIDE_LAST.match(low)
            base, side = (found.group(1), found.group(2)) if found else (None, None)
        if base is not None and side is not None:
            sides.setdefault(base, {}).setdefault(_SIDES[side], index)
    pairs = [[both["left"], both["right"]] for both in sides.values() if len(both) == 2]
    return sorted(pairs)


def from_coco_skeleton(skeleton: Any, count: int) -> list[list[int]]:
    """The skeleton lines of a COCO category (1-based) as 0-based pairs.

    Args:
        skeleton: the ``skeleton`` value of a COCO category.
        count: how many points the category has.

    Returns:
        The lines that name two different points of the category; others are left out.
    """
    out: list[list[int]] = []
    if not isinstance(skeleton, list):
        return out
    for pair in skeleton:
        if (
            isinstance(pair, list | tuple)
            and len(pair) == 2
            and all(isinstance(i, int) and not isinstance(i, bool) and 1 <= i <= count for i in pair)
            and pair[0] != pair[1]
        ):
            line = [pair[0] - 1, pair[1] - 1]
            if line not in out and line[::-1] not in out:
                out.append(line)
    return out


def skeleton_for_coco(edges: list[list[int]]) -> list[list[int]]:
    """The skeleton lines as a COCO ``skeleton`` (1-based).

    Args:
        edges: 0-based lines.

    Returns:
        The same lines with 1-based point numbers.
    """
    return [[a + 1, b + 1] for a, b in edges]


def _tags(svg: str) -> list[dict[str, str]]:
    """The ``circle`` and ``line`` elements of a CVAT skeleton drawing with their attributes.

    Args:
        svg: the ``svg`` text of a skeleton label (elements without a root).

    Returns:
        One dict per element: its attributes plus ``tag``.
    """
    return [{"tag": tag, **dict(_ATTRIBUTE.findall(attrs))} for tag, attrs in _TAG.findall(svg)]


def _node_label(tag: dict[str, str], by_id: dict[str, str]) -> str:
    """The point name of a circle of a CVAT skeleton drawing.

    The drawing sent names each point (``data-label-name``); CVAT stores it with the sublabel id instead
    (``data-label-id``).

    Args:
        tag: a ``circle`` element as :func:`_tags` gives it.
        by_id: the name of each sublabel by its id (as text).

    Returns:
        The point name, or ``""`` when the circle names none.
    """
    if "data-label-name" in tag:
        return html.unescape(tag["data-label-name"]).strip()
    return by_id.get(tag.get("data-label-id", ""), "")


def cvat_skeleton_svg(names: list[str], edges: list[list[int]]) -> str:
    """The drawing of a CVAT skeleton label: one circle per point and one line per edge (#4002).

    It is what :func:`cvat_schema` reads back: the points sit on a circle of a 100 x 100 canvas, each named
    by ``data-label-name`` (CVAT swaps it for the id of the sublabel it creates), and the lines join the
    ``data-node-id`` of their two points.

    Args:
        names: the point names, in order.
        edges: ``[a, b]`` 0-based point indexes joined by a line.

    Returns:
        The ``svg`` text of the label (elements without a root).
    """
    spots = [
        (50 + 40 * math.sin(2 * math.pi * k / len(names)), 50 - 40 * math.cos(2 * math.pi * k / len(names)))
        for k in range(len(names))
    ]
    lines = [
        f'<line x1="{spots[a][0]:.1f}" y1="{spots[a][1]:.1f}" x2="{spots[b][0]:.1f}" y2="{spots[b][1]:.1f}" '
        f'stroke="black" stroke-width="0.5" data-type="edge" data-node-from="{a + 1}" data-node-to="{b + 1}">'
        "</line>"
        for a, b in edges
        if 0 <= a < len(names) and 0 <= b < len(names) and a != b
    ]
    circles = [
        f'<circle r="1.5" cx="{x:.1f}" cy="{y:.1f}" stroke="black" fill="#b3b3b3" stroke-width="0.1" '
        f'data-type="element node" data-element-id="{k + 1}" data-node-id="{k + 1}" '
        f'data-label-name="{html.escape(name, quote=True)}"></circle>'
        for k, (name, (x, y)) in enumerate(zip(names, spots, strict=True))
    ]
    return "".join(lines + circles)


def cvat_schema(rows: list[dict[str, Any]]) -> tuple[list[str], list[list[int]]]:
    """Point names and skeleton lines from the labels of a CVAT project.

    The first skeleton label that has sublabels gives the schema: its sublabels, in the order of their ids
    (the order the sync reads and writes the points in), are the points, and the lines of its drawing
    (``svg``) are the skeleton.

    Args:
        rows: labels as ``GET /api/labels`` lists them (sublabels have a ``parent_id``).

    Returns:
        ``(names, edges)``; both empty when the project has no skeleton label.
    """
    ordered = sorted((r for r in rows if r.get("id") is not None), key=lambda r: int(r["id"]))
    for skeleton in (r for r in ordered if r.get("type") == "skeleton" and not r.get("parent_id")):
        parts = [r for r in ordered if r.get("parent_id") == skeleton["id"] and r.get("name")]
        if not parts:
            continue
        names = [str(r["name"]).strip() for r in parts]
        index = {name: i for i, name in enumerate(names)}
        tags = _tags(str(skeleton.get("svg") or ""))
        by_id = {str(r["id"]): str(r["name"]).strip() for r in parts}
        node_name = {t["data-node-id"]: _node_label(t, by_id) for t in tags if t["tag"] == "circle"}
        edges: list[list[int]] = []
        for t in tags:
            if t["tag"] != "line":
                continue
            a, b = (
                index.get(node_name.get(t.get(key, ""), "")) for key in ("data-node-from", "data-node-to")
            )
            if a is not None and b is not None and a != b and [a, b] not in edges and [b, a] not in edges:
                edges.append([a, b])
        return names, edges
    return [], []
