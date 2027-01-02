"""Small square masks of an object's rings less its holes (``labels/ring_mask.py``)."""

from activelabel.labels.ring_mask import ring_mask


def _square(a: float, b: float) -> list[list[float]]:
    """A square ring from ``(a, a)`` to ``(b, b)``."""
    return [[a, a], [b, a], [b, b], [a, b]]


def test_the_holes_are_cut_out_of_the_ring_around_them():
    mask = ring_mask([_square(0.1, 0.9)], [_square(0.3, 0.7)], 20)
    assert mask.dtype.name == "uint8" and mask[3, 3] == 255 and mask[10, 10] == 0


def test_an_island_in_a_hole_stays_and_keeps_the_hole_inside_it():
    """#4513: each ring loses only the holes that do not hold it."""
    rings = [_square(a / 20, b / 20) for a, b in ((0, 20), (4, 16), (8, 12))]
    holes = [_square(a / 20, b / 20) for a, b in ((2, 18), (6, 14))]
    mask = ring_mask(rings, holes, 20)
    assert mask[1, 1] and not mask[3, 3] and mask[5, 5] and not mask[7, 7] and mask[10, 10]


def test_short_rings_fill_nothing():
    assert not ring_mask([[[0.1, 0.1], [0.9, 0.9]]], None, 8).any()
    assert not ring_mask([], [_square(0.1, 0.9)], 8).any()
