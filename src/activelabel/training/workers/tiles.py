"""Tiles (slices) of a large photo (#331): small objects keep their pixels instead of vanishing in a resize.

``predict.py`` cuts the photo into overlapping square tiles (:func:`tile_grid`), runs the model on each one,
takes the boxes back to the photo (:func:`shift_detections`), optionally adds the answer on the whole photo
(:func:`whole_photo`) and merges everything (:func:`merge`). The training cuts its dataset version with the
same grid (``activelabel/training/inference/tiling.py``).

The grid: tiles of ``size`` pixels advancing by ``size * (1 - overlap)``; the last tile of a row or column
is moved back so it ends on the edge of the photo (every tile is whole, none sticks out). A photo no larger
than a tile on a side has one tile on that side, as large as the photo.

The merge is class-aware (across classes only with ``class_agnostic_nms``), best score first. An object on
the border of two tiles is seen whole by one and cut by the other: a box that touches a side of its tile
that is inside the photo is *cut* (within ``EDGE`` pixels). Whole boxes go first and are compared by IoU;
a cut box is compared by the intersection over the smaller box (a piece lies inside the whole box). A
piece of an object kept whole is dropped; two pieces of an object no tile saw whole become one box, their
union. Masks stay in their tile until the end (:func:`paste`): only the objects kept are drawn on the
photo.

Coordinates are photo pixels, continuous from 0 to the width; a tile is ``(x0, y0, x1, y1)``. Standalone
like the workers, with numpy only, so ActiveLabel itself uses the grid too.
"""

from __future__ import annotations

from typing import Any

import numpy as np

#: Kinds of model whose answers can be cut and merged by tiles (keypoints and the others cannot).
TILE_KINDS = ("detection", "instance")
#: Pixels from a side of its tile within which a box counts as cut by that side.
EDGE = 2.0
#: Longest side, in pixels, of the masks the workers send.
MAX_MASK_SIDE = 512

Tile = tuple[int, int, int, int]


def _starts(length: int, size: int, overlap: float) -> list[int]:
    """Where the tiles of one side of the photo begin.

    Args:
        length: the side of the photo, in pixels.
        size: the side of a tile, in pixels.
        overlap: the share of a tile the next one covers again (0 to below 1).

    Returns:
        The first pixel of each tile, from 0; the last tile ends on the edge.
    """
    if length <= size:
        return [0]
    step = max(1, round(size * (1.0 - overlap)))
    return [*range(0, length - size, step), length - size]


def tile_grid(width: int, height: int, size: int, overlap: float) -> list[Tile]:
    """The tiles that cover a photo, row by row.

    Args:
        width: photo width in pixels.
        height: photo height in pixels.
        size: side of a tile in pixels.
        overlap: share of a tile the next one covers again (0 to below 1).

    Returns:
        ``(x0, y0, x1, y1)`` of each tile.
    """
    xs, ys = _starts(width, size, overlap), _starts(height, size, overlap)
    return [(x, y, min(x + size, width), min(y + size, height)) for y in ys for x in xs]


def mask_step(width: int, height: int) -> int:
    """Subsampling step that brings the longer side of a mask to :data:`MAX_MASK_SIDE`.

    Args:
        width: image width in pixels.
        height: image height in pixels.

    Returns:
        The step, at least 1.
    """
    return max(1, -(-max(width, height) // MAX_MASK_SIDE))


def is_cut(box: list[float], tile: Tile, width: int, height: int) -> bool:
    """Whether a box touches a side of its tile that is inside the photo (the tile cut the object).

    Args:
        box: ``[x1, y1, x2, y2]`` in photo pixels.
        tile: the tile the box was found in.
        width: photo width in pixels.
        height: photo height in pixels.

    Returns:
        True when the box lies within ``EDGE`` of an inner side of the tile.
    """
    x0, y0, x1, y1 = tile
    return (
        (x0 > 0 and box[0] <= x0 + EDGE)
        or (y0 > 0 and box[1] <= y0 + EDGE)
        or (x1 < width and box[2] >= x1 - EDGE)
        or (y1 < height and box[3] >= y1 - EDGE)
    )


def shift_detections(
    found: dict[str, Any], tile: Tile, width: int, height: int, floor: float = 0.0
) -> dict[str, Any]:
    """A detector's answer on one tile, taken to the photo.

    Args:
        found: ``boxes`` (tile pixels), ``labels``, ``scores`` and ``masks`` (None or one array per box,
            subsampled like a mask of the tile) of the tile, as ``predict.detect`` gives them.
        tile: where the tile is in the photo.
        width: photo width in pixels.
        height: photo height in pixels.
        floor: detections with a lower score are dropped here (they could never be kept).

    Returns:
        ``boxes`` in photo pixels, ``labels``, ``scores``, ``cut`` (per box, :func:`is_cut`) and ``masks``
        (per box, a list of ``(mask, tile)`` pieces for :func:`paste`, or None).
    """
    x0, y0 = tile[0], tile[1]
    masks = found.get("masks")
    out: dict[str, Any] = {"boxes": [], "labels": [], "scores": [], "cut": [], "masks": None}
    pieces: list[Any] = []
    for i, (box, label, score) in enumerate(
        zip(found["boxes"], found["labels"], found["scores"], strict=True)
    ):
        if float(score) < floor:
            continue
        moved = [float(box[0]) + x0, float(box[1]) + y0, float(box[2]) + x0, float(box[3]) + y0]
        out["boxes"].append(moved)
        out["labels"].append(int(label))
        out["scores"].append(float(score))
        out["cut"].append(is_cut(moved, tile, width, height))
        if masks is not None:
            pieces.append([(masks[i], tile)])
    if masks is not None:
        out["masks"] = pieces
    return out


def whole_photo(found: dict[str, Any], width: int, height: int, floor: float = 0.0) -> dict[str, Any]:
    """A detector's answer on the whole photo, in the form :func:`merge` takes (nothing is cut).

    Args:
        found: the answer on the photo, as ``predict.detect`` gives it.
        width: photo width in pixels.
        height: photo height in pixels.
        floor: detections with a lower score are dropped.

    Returns:
        The same fields as :func:`shift_detections`.
    """
    return shift_detections(found, (0, 0, width, height), width, height, floor)


def _area(box: list[float]) -> float:
    """Area of a box.

    Args:
        box: ``[x1, y1, x2, y2]``.

    Returns:
        The area (0 for an empty box).
    """
    return max(box[2] - box[0], 0.0) * max(box[3] - box[1], 0.0)


def overlap(box: list[float], other: list[float], pieces: bool) -> float:
    """How much two boxes are one object: IoU, or the intersection over the smaller box for pieces.

    Args:
        box: ``[x1, y1, x2, y2]``.
        other: ``[x1, y1, x2, y2]``.
        pieces: one of them was cut by its tile (compare by the smaller box).

    Returns:
        The overlap, from 0 to 1.
    """
    inter = _area(
        [max(box[0], other[0]), max(box[1], other[1]), min(box[2], other[2]), min(box[3], other[3])]
    )
    if pieces:
        smaller = min(_area(box), _area(other))
        return inter / smaller if smaller > 0 else 0.0
    union = _area(box) + _area(other) - inter
    return inter / union if union > 0 else 0.0


def merge(views: list[dict[str, Any]], iou: float, agnostic: bool = False) -> dict[str, Any]:
    """The answers of every tile (and of the whole photo) as one answer on the photo.

    Args:
        views: per tile, the output of :func:`shift_detections` (or :func:`whole_photo`).
        iou: overlap from which two boxes are one object (the run's NMS IoU). Boxes cut by different
            tiles are compared by the intersection over the smaller box; boxes of the same tile by IoU.
        agnostic: boxes of different classes can also be one object.

    Returns:
        ``boxes``, ``labels``, ``scores``, ``keypoints`` (None) and ``masks`` (per object, its pieces, or
        None), whole objects first, each group by score.
    """
    found = [(n, i) for n, v in enumerate(views) for i in range(len(v["scores"]))]
    found.sort(key=lambda f: (bool(views[f[0]]["cut"][f[1]]), -float(views[f[0]]["scores"][f[1]])))
    has_masks = bool(views) and all(v.get("masks") is not None for v in views)
    kept: list[dict[str, Any]] = []
    for n, i in found:
        view = views[n]
        box, label, cut = list(view["boxes"][i]), int(view["labels"][i]), bool(view["cut"][i])
        match = None
        for other in kept:
            # pieces of one object come from different tiles; inside one tile it is the usual NMS by IoU
            pieces = (cut or other["cut"]) and n not in other["views"]
            if (agnostic or other["label"] == label) and overlap(box, other["box"], pieces) > iou:
                match = other
                break
        if match is None:
            kept.append(
                {
                    "box": box,
                    "label": label,
                    "score": float(view["scores"][i]),
                    "cut": cut,
                    "pieces": list(view["masks"][i]) if has_masks else [],
                    "views": {n},
                }
            )
        elif cut and match["cut"] and n not in match["views"]:  # pieces of an object no tile saw whole
            old = match["box"]
            match["box"] = [
                min(old[0], box[0]),
                min(old[1], box[1]),
                max(old[2], box[2]),
                max(old[3], box[3]),
            ]
            match["views"].add(n)
            if has_masks:
                match["pieces"].extend(view["masks"][i])
    return {
        "boxes": [k["box"] for k in kept],
        "labels": [k["label"] for k in kept],
        "scores": [k["score"] for k in kept],
        "keypoints": None,
        "masks": [k["pieces"] for k in kept] if has_masks else None,
    }


def paste(pieces: list[tuple[Any, Tile]], width: int, height: int) -> Any:
    """The mask of one object on the photo, from its pieces in their tiles (nearest pixel).

    Args:
        pieces: ``(mask, tile)`` pairs: a boolean mask subsampled like a mask of the tile
            (:func:`mask_step` of the tile's size), and where the tile is.
        width: photo width in pixels.
        height: photo height in pixels.

    Returns:
        A boolean array subsampled like a mask of the photo; a pixel is inside when a piece has it.
    """
    step = mask_step(width, height)
    rows, cols = np.arange(-(-height // step)) * step, np.arange(-(-width // step)) * step
    out = np.zeros((len(rows), len(cols)), dtype=bool)
    for mask, (x0, y0, x1, y1) in pieces:
        piece = np.asarray(mask, dtype=bool)
        if piece.ndim != 2 or not piece.size:
            continue
        inner = mask_step(x1 - x0, y1 - y0)
        ry = np.flatnonzero((rows >= y0) & (rows < y1))
        rx = np.flatnonzero((cols >= x0) & (cols < x1))
        ty = np.minimum((rows[ry] - y0) // inner, piece.shape[0] - 1)
        tx = np.minimum((cols[rx] - x0) // inner, piece.shape[1] - 1)
        out[np.ix_(ry, rx)] |= piece[np.ix_(ty, tx)]
    return out
