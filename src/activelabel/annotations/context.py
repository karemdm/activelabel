"""Shared state of one parse run: image lookup by name, problems, classes and geometry helpers."""

from __future__ import annotations

import math
from collections.abc import Iterable, Sequence
from typing import Any

from activelabel.annotations.models import PROBLEMS, ParseResult, Problem
from activelabel.annotations.target import VideoTarget
from activelabel.core.errors import CodedError
from activelabel.images.manifest import ImageRecord
from activelabel.labels.attributes import infer_specs, merge_specs
from activelabel.labels.model import Label, Point, clamp01

MAX_UNMATCHED_EXAMPLES = 20
EPS = 1e-6
#: How far (as a fraction of the image side) a box or point may lie outside the image before it is reported as
#: clipped: files rounded to a few decimals (a YOLO x of -0.00001) are not a problem. It is still clipped.
CLIP_TOLERANCE = 1e-4
#: The area (as a fraction of the image) under which a polygon ring counts as having none.
MIN_RING_AREA = 1e-12


def norm_name(name: str) -> str:
    """Name with ``/`` separators and no leading ``./`` or ``/``.

    Args:
        name: a file name or relative path as written in an annotation file.

    Returns:
        The name with ``/`` separators, without leading ``./`` or ``/``.
    """
    n = name.replace("\\", "/").strip()
    while n.startswith("./"):
        n = n[2:]
    return n.lstrip("/")


def stem_parts(name: str) -> list[str]:
    """Path parts of a name without the extension of the last part.

    Args:
        name: a file name or relative path.

    Returns:
        The path parts, the last one without its extension.
    """
    parts = [p for p in norm_name(name).split("/") if p]
    if parts and "." in parts[-1]:
        parts[-1] = parts[-1].rsplit(".", 1)[0]
    return parts


def bbox_of_points(points: Iterable[Sequence[float]]) -> list[float] | None:
    """``[x, y, w, h]`` around points (relative); None when there are none or the box is empty.

    Args:
        points: points with ``x`` and ``y`` first (relative coordinates); other values are ignored.

    Returns:
        ``[x, y, w, h]`` around the points, or None.
    """
    pts = list(points)
    if not pts:
        return None
    xs, ys = [p[0] for p in pts], [p[1] for p in pts]
    x0, y0, x1, y1 = min(xs), min(ys), max(xs), max(ys)
    if x1 - x0 <= EPS or y1 - y0 <= EPS:
        return None
    return [x0, y0, x1 - x0, y1 - y0]


def declared_size(
    ctx: ParseContext, rec: ImageRecord, width: object, height: object, name: str
) -> tuple[float, float]:
    """Size of an image as a file declares it, checked against the stored image.

    A missing, non-numeric, non-finite or non-positive value means "not declared": the stored size
    is used. A declared size that differs from the stored one is reported (``size_mismatch``).

    Args:
        ctx: parse context that records ``size_mismatch``.
        rec: the stored image.
        width: width as read from the file (may be missing or not a number).
        height: height as read from the file (may be missing or not a number).
        name: image name, shown as the example of the problem.

    Returns:
        ``(width, height)`` in pixels: the declared size, or the stored size when none is declared.
    """
    try:
        w, h = float(width), float(height)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return float(rec.width), float(rec.height)
    if not (math.isfinite(w) and math.isfinite(h)) or w <= 0 or h <= 0:
        return float(rec.width), float(rec.height)
    if (int(w), int(h)) != (rec.width, rec.height):
        ctx.problem("size_mismatch", f"{name}: {int(w)}x{int(h)} vs {rec.width}x{rec.height}")
    return w, h


def _clip_side(ring: list[Point], axis: int, bound: float, upper: bool) -> list[Point]:
    """One pass of Sutherland-Hodgman: the part of a ring on the image side of one border.

    Args:
        ring: relative ``[x, y]`` points.
        axis: 0 for a vertical border (x), 1 for a horizontal one (y).
        bound: where the border is (0 or 1).
        upper: True when the image side is below ``bound``, False when it is above.

    Returns:
        The points kept, with a new point where an edge crosses the border.
    """
    kept: list[Point] = []
    for index, current in enumerate(ring):
        previous = ring[index - 1]
        now_in = current[axis] <= bound if upper else current[axis] >= bound
        was_in = previous[axis] <= bound if upper else previous[axis] >= bound
        if now_in != was_in:
            t = (bound - previous[axis]) / (current[axis] - previous[axis])
            (x0, y0), (x1, y1) = previous, current
            cross = [x0 + t * (x1 - x0), y0 + t * (y1 - y0)]
            cross[axis] = bound
            kept.append(cross)
        if now_in:
            kept.append(list(current))
    return kept


def clip_to_image(ring: list[Point]) -> list[Point]:
    """The part of a polygon ring inside the image (the image is convex, so Sutherland-Hodgman is exact).

    Unlike moving each vertex to the border, the shape keeps its outline inside the image, and a ring that is
    all outside comes back without area (#4376).

    Args:
        ring: relative ``[x, y]`` points.

    Returns:
        The clipped ring, without repeated consecutive points; empty when nothing is inside.
    """
    for axis, bound, upper in ((0, 0.0, False), (0, 1.0, True), (1, 0.0, False), (1, 1.0, True)):
        if not ring:
            return []
        ring = _clip_side(ring, axis, bound, upper)
    clean = [[clamp01(x), clamp01(y)] for x, y in ring]
    return [p for i, p in enumerate(clean) if p != clean[i - 1]] if len(clean) > 1 else clean


def ring_area(ring: Sequence[Sequence[float]]) -> float:
    """Area of a ring (shoelace formula).

    Args:
        ring: ``[x, y]`` points.

    Returns:
        The area, positive or 0.
    """
    twice = sum(a[0] * b[1] - b[0] * a[1] for a, b in zip(ring, [*ring[1:], *ring[:1]], strict=True))
    return abs(twice) / 2


def _index(index: dict[str, list[ImageRecord]], key: str, rec: ImageRecord) -> None:
    """Add ``rec`` under ``key``, once (two names of one image must not make the lookup ambiguous).

    Args:
        index: The lookup table, key to the images with that key.
        key: The key.
        rec: The image.
    """
    found = index.setdefault(key, [])
    if rec not in found:
        found.append(rec)


class ParseContext:
    """Collects labels, classes and problems while a format parser runs."""

    def __init__(
        self,
        fmt: str,
        images: list[ImageRecord],
        target: VideoTarget | None = None,
        excluded: list[ImageRecord] | None = None,
    ) -> None:
        """Index the images by name and start empty results.

        Args:
            fmt: annotation format name, copied to the result.
            images: image records the annotations are matched to.
            target: the video task, for the formats that match by frame number; None for images.
            excluded: excluded images: an entry that matches only one of these is reported as
                ``excluded_image_entries`` instead of being counted as unmatched.
        """
        self.fmt = fmt
        self.images = images
        self.target = target
        self.labels: dict[str, list[Label]] = {}
        self.classes: list[str] = []
        self.class_ids: dict[str, int] = {}
        self.files: list[str] = []
        self.keypoint_names: list[str] = []
        self.keypoint_skeleton: list[list[int]] = []
        self.keypoint_flip_pairs: list[list[int]] | None = None
        self.attributes: list[dict[str, Any]] = []
        self.unmatched: list[str] = []
        self.unmatched_count = 0
        self._problems: dict[str, Problem] = {}
        self._class_seen: set[str] = set()
        self._claimed: set[str] = set()
        self._exact: dict[str, list[ImageRecord]] = {}
        self._lower: dict[str, list[ImageRecord]] = {}
        self._base: dict[str, list[ImageRecord]] = {}
        self._stem_suffix: dict[str, list[ImageRecord]] = {}
        self._excluded = ParseContext(fmt, excluded) if excluded else None
        for rec in images:
            for name in (rec.name, *rec.aliases):  # a repeated upload is also known by its other names
                n = norm_name(name)
                _index(self._exact, n, rec)
                _index(self._lower, n.lower(), rec)
                _index(self._base, n.rsplit("/", 1)[-1].lower(), rec)
                parts = stem_parts(name)
                for k in range(len(parts)):
                    _index(self._stem_suffix, "/".join(parts[k:]).lower(), rec)

    # -- problems and classes ------------------------------------------------
    def problem(self, code: str, example: str | None = None, n: int = 1) -> None:
        """Record a problem (aggregated by code).

        Args:
            code: key of ``PROBLEMS``.
            example: text shown as an example (up to 5 distinct ones are kept); None for none.
            n: how many occurrences to count.
        """
        level, message = PROBLEMS[code]
        prob = self._problems.setdefault(code, Problem(level, code, message))
        prob.add(example, n)

    def add_class(self, name: str, file_id: int | None = None) -> None:
        """Remember a class name (first seen first) and, when the file declares it, the id the file gives it.

        Args:
            name: class name.
            file_id: the id of the class in the file (YOLO class index, COCO ``category_id``), or None.
        """
        if file_id is not None:
            self.class_ids.setdefault(name, file_id)
        if name not in self._class_seen:
            self._class_seen.add(name)
            self.classes.append(name)

    def set_keypoints(
        self,
        names: list[str],
        skeleton: list[list[int]] | None = None,
        flip_pairs: list[list[int]] | None = None,
    ) -> None:
        """Remember the keypoint schema a file declares (the first one declared stays).

        Args:
            names: the point names, in the order of the points.
            skeleton: 0-based point pairs joined by a line.
            flip_pairs: 0-based left/right point pairs, or None when the file has none.
        """
        if not self.keypoint_names and names:
            self.keypoint_names = list(names)
            self.keypoint_skeleton = [list(e) for e in skeleton or []]
            self.keypoint_flip_pairs = None if flip_pairs is None else [list(p) for p in flip_pairs]

    def declare_attributes(self, specs: Iterable[dict[str, Any]]) -> None:
        """Remember label attributes a file declares (an attribute declared again only gains classes).

        Args:
            specs: checked attributes (see :func:`activelabel.labels.attributes.check_attribute`).
        """
        try:
            self.attributes = merge_specs(self.attributes, specs)
        except CodedError:  # more attributes than a project can have: the first ones stay
            pass

    def _found_attributes(self) -> list[dict[str, Any]]:
        """The declared attributes plus those the values of undeclared names suggest.

        Returns:
            The attributes as ``project.json`` keeps them (see :attr:`ParseResult.attributes`).
        """
        declared = {str(a["name"]).lower() for a in self.attributes}
        found: dict[str, dict[str, list[Any]]] = {}
        for items in self.labels.values():
            for lb in items:
                for name, value in (lb.attributes or {}).items():
                    if name.lower() not in declared:
                        found.setdefault(name, {}).setdefault(lb.label, []).append(value)
        if not found:
            return self.attributes
        try:
            return merge_specs(self.attributes, infer_specs(found))
        except CodedError:
            return self.attributes

    # -- image lookup ----------------------------------------------------------
    def _find(self, name: str) -> tuple[ImageRecord | None, bool]:
        """Look a name up in the image indexes.

        Args:
            name: image name to find.

        Returns:
            ``(record, ambiguous)``: the record when exactly one image matches at the first level that finds
            any, ``(None, True)`` when that level finds several, ``(None, False)`` when none matches.
        """
        n = norm_name(name)
        base = n.rsplit("/", 1)[-1].lower()
        for index, key in ((self._exact, n), (self._lower, n.lower()), (self._base, base)):
            found = index.get(key)
            if found:
                return (found[0], False) if len(found) == 1 else (None, True)
        return None, False

    def match(self, *names: str, example: str | None = None) -> ImageRecord | None:
        """Image for the first of ``names`` that matches.

        For each name the lookup tries the exact relative name, then the same ignoring case, then the file
        name alone ignoring case; a lookup that finds several images is ambiguous and counts as no match.
        Records an unmatched or ambiguous problem when no name matches.

        Args:
            names: candidate names, tried in order.
            example: text shown in the problem when nothing matches; the first name when None.

        Returns:
            The matching image record, or None.
        """
        ambiguous = False
        for name in names:
            rec, amb = self._find(name)
            if rec is not None:
                return rec
            ambiguous = ambiguous or amb
        shown = example or (names[0] if names else "")
        if ambiguous:
            self.problem("ambiguous_image_name", shown)
        elif self._excluded is not None and any(self._excluded._find(n)[0] for n in names):
            self.problem("excluded_image_entries", shown)
        else:
            self.unmatch(shown)
        return None

    def _find_stem(self, parts: list[str]) -> tuple[ImageRecord | None, bool]:
        """Look a label file path up in the stem index.

        Args:
            parts: path parts of the label file without extension (see ``stem_parts``).

        Returns:
            ``(record, ambiguous)``, as :meth:`_find`.
        """
        swapped = list(parts)
        for i in range(len(swapped) - 2, -1, -1):
            if swapped[i].lower() == "labels":
                swapped[i] = "images"
                break
        ambiguous = False
        for variant in (swapped, parts):
            for k in range(len(variant)):
                found = self._stem_suffix.get("/".join(variant[k:]).lower())
                if found:
                    if len(found) == 1:
                        return found[0], False
                    ambiguous = True
                    break
        return None, ambiguous

    def match_stem(self, parts: list[str], example: str) -> ImageRecord | None:
        """Image for a label file path without extension (YOLO): ``labels/`` -> ``images/`` and suffixes.

        Args:
            parts: path parts of the label file without extension (see ``stem_parts``).
            example: label file name, shown in the problem when nothing matches.

        Returns:
            The matching image record, or None.
        """
        rec, ambiguous = self._find_stem(parts)
        if rec is not None:
            return rec
        if ambiguous:
            self.problem("ambiguous_image_name", example)
        elif self._excluded is not None and self._excluded._find_stem(parts)[0] is not None:
            self.problem("excluded_image_entries", example)
        else:
            self.unmatch(example)
        return None

    def unmatch(self, name: str) -> None:
        """Count an annotation entry without an image.

        Args:
            name: entry name; up to 20 distinct ones are kept as examples.
        """
        self.unmatched_count += 1
        if len(self.unmatched) < MAX_UNMATCHED_EXAMPLES and name not in self.unmatched:
            self.unmatched.append(name)
        self.problem("unmatched_entries", name)

    def at_frame(self, frame: int, example: str | None = None, n: int = 1) -> ImageRecord | None:
        """Image of the video task at this frame; an unused frame is counted (``n`` labels) and skipped.

        Args:
            frame: video frame index.
            example: text shown in the problem; ``frame <n>`` when None.
            n: how many labels are lost when the frame is not used.

        Returns:
            The image record of that frame, or None.
        """
        rec = self.target.frames.get(frame) if self.target else None
        if rec is None:
            self.problem("frames_not_in_task", example or f"frame {frame}", n)
        return rec

    def claim(self, rec: ImageRecord, example: str | None = None) -> bool:
        """Start an entry for an image; False (and a problem) when it already has one.

        Args:
            rec: the image the entry is for.
            example: text shown in the problem; the image name when None.

        Returns:
            True when the entry was started, False when the image already had one.
        """
        if rec.id in self._claimed:
            self.problem("duplicate_image_entry", example or rec.name)
            return False
        self._claimed.add(rec.id)
        self.labels.setdefault(rec.id, [])
        return True

    def add_label(self, rec: ImageRecord, label: Label) -> None:
        """Add a label to an image and remember its class.

        Args:
            rec: the image the label belongs to.
            label: the label, with relative geometry.
        """
        self.labels.setdefault(rec.id, []).append(label)
        self.add_class(label.label)

    # -- geometry ---------------------------------------------------------------
    def box(
        self, x: float, y: float, w: float, h: float, width: float, height: float, where: str
    ) -> list[float] | None:
        """Relative ``[x, y, w, h]`` from absolute values (use width=height=1 for relative input).

        Overflow is clipped and reported (``box_clipped``) when it is more than :data:`CLIP_TOLERANCE`; boxes
        without area are dropped and reported once (``box_degenerate``), and so are the ones entirely outside
        the image (``box_outside``).

        Args:
            x: left edge.
            y: top edge.
            w: box width.
            h: box height.
            width: image width in the unit of x and w.
            height: image height in the unit of y and h.
            where: image name, shown as the example of any problem.

        Returns:
            The relative ``[x, y, w, h]``, or None when the numbers are unusable or the box has no area.
        """
        if not all(math.isfinite(v) for v in (x, y, w, h)) or width <= 0 or height <= 0:
            self.problem("invalid_annotation", where)
            return None
        x0, y0, x1, y1 = x / width, y / height, (x + w) / width, (y + h) / height
        if x1 - x0 <= EPS or y1 - y0 <= EPS:
            self.problem("box_degenerate", where)
            return None
        cx0, cy0, cx1, cy1 = clamp01(x0), clamp01(y0), clamp01(x1), clamp01(y1)
        if cx1 - cx0 <= EPS or cy1 - cy0 <= EPS:  # entirely outside the image: dropped, not clipped
            self.problem("box_outside", where)
            return None
        if x0 < -CLIP_TOLERANCE or y0 < -CLIP_TOLERANCE or x1 > 1 + CLIP_TOLERANCE or y1 > 1 + CLIP_TOLERANCE:
            self.problem("box_clipped", where)
        return [cx0, cy0, cx1 - cx0, cy1 - cy0]

    @staticmethod
    def _outside(x: float, y: float) -> bool:
        """Whether a relative position lies outside the image.

        Args:
            x: relative horizontal position.
            y: relative vertical position.

        Returns:
            True when it is outside ``[0, 1]`` by more than :data:`CLIP_TOLERANCE`.
        """
        return not (-CLIP_TOLERANCE <= x <= 1 + CLIP_TOLERANCE and -CLIP_TOLERANCE <= y <= 1 + CLIP_TOLERANCE)

    def ring(
        self, points: Sequence[Sequence[float]], width: float, height: float, where: str
    ) -> list[Point] | None:
        """Relative polygon ring from absolute points; None (with a problem) when unusable.

        A ring that reaches outside the image is clipped to it and reported (``geometry_clipped``); a
        ring without area is dropped (``polygon_degenerate``), and so is one entirely outside
        (``polygon_outside``), as boxes are.

        Args:
            points: polygon ``(x, y)`` points in absolute units.
            width: image width.
            height: image height.
            where: image name, shown as the example of any problem.

        Returns:
            The relative ``[x, y]`` points, or None.
        """
        if len(points) < 3:
            self.problem("polygon_too_few_points", where)
            return None
        if width <= 0 or height <= 0 or not all(math.isfinite(v) for p in points for v in p[:2]):
            self.problem("invalid_annotation", where)
            return None
        ring = [[p[0] / width, p[1] / height] for p in points]
        if ring_area(ring) <= MIN_RING_AREA:
            self.problem("polygon_degenerate", where)
            return None
        if all(0 <= v <= 1 for p in ring for v in p):
            return ring
        clipped = clip_to_image(ring)
        if len(clipped) < 3 or ring_area(clipped) <= MIN_RING_AREA:  # entirely outside: dropped, not clipped
            self.problem("polygon_outside", where)
            return None
        if any(self._outside(x, y) for x, y in ring):
            self.problem("geometry_clipped", where)
        return clipped

    def point(
        self, x: float, y: float, v: float, width: float, height: float, where: str
    ) -> list[float] | None:
        """Relative keypoint ``[x, y, v]``; None when the numbers are not finite.

        A point outside the image is moved to its border and reported (``geometry_clipped``).

        Args:
            x: horizontal position.
            y: vertical position.
            v: visibility (0 not labeled, 1 hidden, 2 visible); the integer part is kept.
            width: image width in the unit of x.
            height: image height in the unit of y.
            where: image name, shown as the example of any problem.

        Returns:
            The relative ``[x, y, v]``, or None when a number is not finite.
        """
        if not all(math.isfinite(t) for t in (x, y, v)) or width <= 0 or height <= 0:
            self.problem("invalid_annotation", where)
            return None
        rx, ry = x / width, y / height
        if self._outside(rx, ry):
            self.problem("geometry_clipped", where)
        return [clamp01(rx), clamp01(ry), float(int(v))]

    def result(self) -> ParseResult:
        """Final result of the run.

        Returns:
            A ``ParseResult`` with everything collected so far.
        """
        return ParseResult(
            format=self.fmt,
            labels=self.labels,
            classes=self.classes,
            class_ids=self.class_ids,
            files=self.files,
            images_total=len(self.images),
            unmatched_count=self.unmatched_count,
            unmatched=self.unmatched,
            problems=list(self._problems.values()),
            keypoint_names=self.keypoint_names,
            keypoint_skeleton=self.keypoint_skeleton,
            keypoint_flip_pairs=self.keypoint_flip_pairs,
            attributes=self._found_attributes(),
        )
