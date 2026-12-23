"""Training on tiles of large photos (#331): the dataset version cut before the worker reads it.

With ``tile_size`` above 0 (a setting of every detection and instance segmentation model, off by default)
the runner hands the worker tiles instead of photos (:func:`cut`): each photo of the spec is cut with the
grid of inference (``workers/tiles.py``, :func:`~activelabel.training.workers.tiles.tile_grid`), the crops
are written to the run's temporary folder and each object is clipped to its tile. A box keeps the part
inside the tile; a polygon is clipped to it (Sutherland-Hodgman). An object with less than
``tile_min_visible`` of its area inside a tile is left out of that tile (a sliver teaches nothing), and so is
a piece less than ``MIN_PIXELS`` wide or high.

Training tiles: every tile with an object, and as many tiles without one (at least one per photo), drawn
with the run's seed, so the model also sees background without drowning in it. Validation and test tiles:
all of them, so the metrics also count false detections on the background; they are metrics of tiles, while
evaluating the saved model (``curation/evaluation_job.py``) measures whole photos predicted by tiles.

The worker trains on tiles like on any photo. The run records what was done (``tiling`` in ``run.json``:
size, overlap, smallest visible share, photos and tiles per part) and a model saved from it keeps it on its
card, where pre-annotation and evaluation take their default tiles from.
"""

from __future__ import annotations

import random
from collections.abc import Callable
from pathlib import Path
from typing import Any

from PIL import Image, ImageOps

from activelabel.core.errors import CodedError
from activelabel.training.workers.tiles import Tile, tile_grid

#: Pixels a piece of an object must have on each side to stay in a tile.
MIN_PIXELS = 1.0
#: Parts of a dataset version, in the order they are cut.
PARTS = ("train", "val", "test")
#: Parts whose tiles without objects are thinned out (the others keep every tile).
THINNED = ("train",)
JPEG_QUALITY = 95

Point = tuple[float, float]


def settings(params: dict[str, Any]) -> dict[str, Any] | None:
    """The tile settings of a run, from its hyperparameters.

    Args:
        params: the effective hyperparameters (``tile_size``, ``tile_overlap``, ``tile_min_visible``).

    Returns:
        ``{"size", "overlap", "min_visible"}``, or None when the run trains on whole photos.
    """
    size = int(params.get("tile_size") or 0)
    if size <= 0:
        return None
    return {
        "size": size,
        "overlap": float(params.get("tile_overlap", 0.2)),
        "min_visible": float(params.get("tile_min_visible", 0.25)),
    }


def clip_box(bbox: list[float], width: int, height: int, tile: Tile) -> tuple[list[float], float] | None:
    """A box clipped to a tile.

    Args:
        bbox: ``[x, y, w, h]`` relative to the photo.
        width: photo width in pixels.
        height: photo height in pixels.
        tile: ``(x0, y0, x1, y1)`` in photo pixels.

    Returns:
        The clipped box ``[x, y, w, h]`` relative to the tile and the share of the box inside it, or None
        when less than ``MIN_PIXELS`` of it is inside on a side.
    """
    x, y, w, h = (float(v) for v in bbox[:4])
    x1, y1, x2, y2 = x * width, y * height, (x + w) * width, (y + h) * height
    tx0, ty0, tx1, ty1 = tile
    cx1, cy1, cx2, cy2 = max(x1, tx0), max(y1, ty0), min(x2, tx1), min(y2, ty1)
    area = (x2 - x1) * (y2 - y1)
    if cx2 - cx1 < MIN_PIXELS or cy2 - cy1 < MIN_PIXELS or area <= 0:
        return None
    tw, th = tx1 - tx0, ty1 - ty0
    box = [(cx1 - tx0) / tw, (cy1 - ty0) / th, (cx2 - cx1) / tw, (cy2 - cy1) / th]
    return box, (cx2 - cx1) * (cy2 - cy1) / area


def _clip_side(
    points: list[Point], inside: Callable[[Point], bool], cross: Callable[[Point, Point], Point]
) -> list[Point]:
    """One step of Sutherland-Hodgman: a ring clipped by one side of the tile.

    Args:
        points: the ring.
        inside: whether a point is on the kept side.
        cross: where the segment between two points crosses the side.

    Returns:
        The clipped ring (possibly empty).
    """
    out: list[Point] = []
    for i, current in enumerate(points):
        previous = points[i - 1]
        if inside(current):
            if not inside(previous):
                out.append(cross(previous, current))
            out.append(current)
        elif inside(previous):
            out.append(cross(previous, current))
    return out


def _at_x(a: Point, b: Point, x: float) -> Point:
    """Where the segment ``a``-``b`` crosses the vertical line at ``x``.

    Args:
        a: one end.
        b: the other end (its ``x`` differs from ``a``'s).
        x: the line.

    Returns:
        The crossing point.
    """
    return x, a[1] + (b[1] - a[1]) * (x - a[0]) / (b[0] - a[0])


def _at_y(a: Point, b: Point, y: float) -> Point:
    """Where the segment ``a``-``b`` crosses the horizontal line at ``y``.

    Args:
        a: one end.
        b: the other end (its ``y`` differs from ``a``'s).
        y: the line.

    Returns:
        The crossing point.
    """
    return a[0] + (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]), y


def clip_ring(points: list[Point], tile: Tile) -> list[Point]:
    """A polygon ring clipped to a tile (Sutherland-Hodgman; the tile is convex).

    Args:
        points: the ring, in photo pixels.
        tile: ``(x0, y0, x1, y1)`` in photo pixels.

    Returns:
        The part of the ring inside the tile, in photo pixels (empty when none).
    """
    x0, y0, x1, y1 = tile
    ring = list(points)
    for inside, cross in (
        (lambda p: p[0] >= x0, lambda a, b: _at_x(a, b, x0)),
        (lambda p: p[0] <= x1, lambda a, b: _at_x(a, b, x1)),
        (lambda p: p[1] >= y0, lambda a, b: _at_y(a, b, y0)),
        (lambda p: p[1] <= y1, lambda a, b: _at_y(a, b, y1)),
    ):
        if not ring:
            break
        ring = _clip_side(ring, inside, cross)
    return ring


def ring_area(points: list[Point]) -> float:
    """Area of a polygon ring (shoelace formula).

    Args:
        points: the ring.

    Returns:
        The area, always positive or 0.
    """
    total = sum(a[0] * b[1] - b[0] * a[1] for a, b in zip(points, points[1:] + points[:1], strict=True))
    return abs(total) / 2.0


def clip_polygons(
    polygons: list[list[list[float]]], width: int, height: int, tile: Tile
) -> tuple[list[list[list[float]]], float] | None:
    """The rings of an object clipped to a tile.

    Args:
        polygons: rings of ``[x, y]`` points relative to the photo.
        width: photo width in pixels.
        height: photo height in pixels.
        tile: ``(x0, y0, x1, y1)`` in photo pixels.

    Returns:
        The rings left inside (relative to the tile, 3 points or more each) and the share of the object's
        area inside the tile, or None when nothing of it is left or its extent inside is less than
        ``MIN_PIXELS`` on a side.
    """
    tx0, ty0, tx1, ty1 = tile
    tw, th = tx1 - tx0, ty1 - ty0
    rings, whole, kept = [], 0.0, 0.0
    for ring in polygons:
        points = [(float(p[0]) * width, float(p[1]) * height) for p in ring]
        whole += ring_area(points)
        inside = clip_ring(points, tile)
        if len(inside) < 3 or ring_area(inside) <= 0:
            continue
        kept += ring_area(inside)
        rings.append([[(px - tx0) / tw, (py - ty0) / th] for px, py in inside])
    if not rings or whole <= 0:
        return None
    xs = [p[0] * tw for r in rings for p in r]
    ys = [p[1] * th for r in rings for p in r]
    if max(xs) - min(xs) < MIN_PIXELS or max(ys) - min(ys) < MIN_PIXELS:
        return None
    return rings, min(kept / whole, 1.0)


def tile_objects(
    objects: list[dict[str, Any]], width: int, height: int, tile: Tile, min_visible: float
) -> list[dict[str, Any]]:
    """The objects of a photo that a tile holds, clipped to it.

    Args:
        objects: the photo's objects in the spec (``label`` and ``bbox`` or ``polygons``).
        width: photo width in pixels.
        height: photo height in pixels.
        tile: ``(x0, y0, x1, y1)`` in photo pixels.
        min_visible: smallest share of an object that must be inside the tile.

    Returns:
        The objects of the tile, with their shape (and the holes left inside it) relative to it.
    """
    out = []
    for obj in objects:
        if obj.get("polygons"):
            rings = clip_polygons(obj["polygons"], width, height, tile)
            if rings is not None and rings[1] >= min_visible:
                holes = clip_polygons(obj.get("holes") or [], width, height, tile)
                kept = {k: v for k, v in obj.items() if k != "holes"}
                out.append({**kept, "polygons": rings[0], **({"holes": holes[0]} if holes else {})})
        elif obj.get("bbox"):
            box = clip_box(obj["bbox"], width, height, tile)
            if box is not None and box[1] >= min_visible:
                out.append({**obj, "bbox": box[0]})
    return out


def _kept(found: list[list[dict[str, Any]]], thin: bool, rng: random.Random) -> list[int]:
    """Which tiles of a photo the run keeps.

    Args:
        found: the objects of each tile.
        thin: keep only as many tiles without objects as tiles with (at least one); else every tile.
        rng: the random draw of the empty tiles kept.

    Returns:
        The indexes of the tiles kept, in grid order.
    """
    if not thin:
        return list(range(len(found)))
    full = [i for i, objects in enumerate(found) if objects]
    empty = [i for i, objects in enumerate(found) if not objects]
    picked = rng.sample(empty, min(len(empty), max(len(full), 1)))
    return sorted(full + picked)


def cut_photo(
    item: dict[str, Any], tiling: dict[str, Any], folder: Path, name: str, thin: bool, rng: random.Random
) -> list[dict[str, Any]]:
    """Cut one photo of the spec into tiles, write the tiles kept and give their items.

    Args:
        item: ``{"path", "objects"}`` of the photo.
        tiling: :func:`settings` of the run.
        folder: where the tiles are written.
        name: the start of the tiles' file names (unique per photo).
        thin: thin out the tiles without objects (the training part).
        rng: the random draw of the empty tiles kept.

    Returns:
        ``{"path", "objects"}`` per tile kept.

    Raises:
        CodedError: ``tiles_unreadable_image`` when the photo cannot be read.
    """
    try:
        with Image.open(item["path"]) as opened:
            # the labels are relative to the photo as shown (EXIF rotation applied)
            photo = (ImageOps.exif_transpose(opened) or opened).convert("RGB")
    except (OSError, ValueError):
        raise CodedError(
            "tiles_unreadable_image", f"The image {item['path']} could not be read to cut it into tiles."
        ) from None
    width, height = photo.size
    grid = tile_grid(width, height, tiling["size"], tiling["overlap"])
    found = [tile_objects(item.get("objects") or [], width, height, t, tiling["min_visible"]) for t in grid]
    jpeg = Path(item["path"]).suffix.lower() in (".jpg", ".jpeg")
    out = []
    for k in _kept(found, thin, rng):
        path = folder / f"{name}-{k:03d}{'.jpg' if jpeg else '.png'}"
        crop = photo.crop(grid[k])
        if jpeg:
            crop.save(path, quality=JPEG_QUALITY)
        else:
            crop.save(path)
        out.append({"path": str(path), "objects": found[k]})
    return out


def cut(spec: dict[str, Any], folder: Path, check: Callable[[], None] = lambda: None) -> dict[str, Any]:
    """The worker's spec with every photo replaced by its tiles (unchanged when the run has no tiles).

    Args:
        spec: the spec of :func:`~activelabel.training.runs.spec.build_spec` (``params``, ``parts``,
            ``seed``).
        folder: where the tiles are written (the run's temporary folder: removed when the run ends).
        check: called before each photo (raises to cancel).

    Returns:
        A new spec whose ``parts`` hold tiles, with ``tiling`` (the settings and the photos and tiles of each
        part); the spec itself when ``tile_size`` is 0.

    Raises:
        CodedError: ``tiles_unreadable_image``, or ``tiles_no_objects`` when no tile of the training or
            validation part keeps an object (the tiles are too small for them, or the smallest visible
            share too high).
    """
    tiling = settings(spec.get("params") or {})
    if tiling is None:
        return spec
    folder.mkdir(parents=True, exist_ok=True)
    parts: dict[str, list[dict[str, Any]]] = {}
    photos: dict[str, int] = {}
    for part in PARTS:
        items = list((spec.get("parts") or {}).get(part) or [])
        out: list[dict[str, Any]] = []
        for index, item in enumerate(items):
            check()
            rng = random.Random(f"{spec.get('seed', 0)}:{part}:{index}")
            out += cut_photo(item, tiling, folder, f"{part}-{index:06d}", part in THINNED, rng)
        parts[part], photos[part] = out, len(items)
    for part in ("train", "val"):
        if not any(i["objects"] for i in parts[part]):
            raise CodedError(
                "tiles_no_objects",
                f"After cutting the photos into tiles, the {part} part has no object left: use larger tiles "
                "or a smaller visible share.",
                part=part,
            )
    record = {**tiling, "photos": photos, "tiles": {p: len(parts[p]) for p in PARTS}}
    return {**spec, "parts": parts, "tiling": record}
