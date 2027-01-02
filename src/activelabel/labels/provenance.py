"""Where a label of the ground truth came from, and whether it teaches a model (#4072).

The origin is kept in :attr:`activelabel.labels.model.Label.source`, as in Continuous Learning:

========================  ==================================================  ===========
``source``                how the label was made                              teaches
========================  ==================================================  ===========
None                      drawn or chosen by a person (or saved before)       yes
``confirmed``             a suggestion accepted one by one                    yes
``corrected``             a suggestion, or an accepted label, then changed    yes
``accepted_batch``        accepted with others at once, not checked           only when the project allows it
========================  ==================================================  ===========

A pre-annotation (a ``score`` or a ``model``) has no origin: it is not ground truth yet. A batch never
replaces a label a person made or reviewed: it only turns the pending suggestions into labels. A box that
interpolation filled between the keyframes of a track (``interpolated``, #4362) is an annotation, as in CVAT:
it teaches and goes into versions and exports (#4495), and keeps its mark until a person moves, resizes,
reclassifies or confirms it; a client never makes a box interpolated, it only takes a confirmation back (Undo,
#4496). On a frame where a track also has a box of a person, the box of the person wins
(:func:`person_boxes_win`).
"""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import replace

from activelabel.labels.model import Label, is_preannotation

CONFIRMED = "confirmed"
CORRECTED = "corrected"
ACCEPTED_BATCH = "accepted_batch"
LABEL_SOURCES: tuple[str, ...] = (CONFIRMED, CORRECTED, ACCEPTED_BATCH)


def shape_key(label: Label) -> str:
    """The label without its origin, its model and its confidence: what a person sees and may change.

    Args:
        label: a label.

    Returns:
        A key equal to the one of another label of the same class, shape, track, value, tags and attributes.
    """
    return repr(replace(label, source=None, model=None, score=None))


def settle_sources(stored: list[Label], incoming: list[Label]) -> list[Label]:
    """The new labels of an image with the origin each may keep (a client never makes an unchecked label).

    A label sent unchanged keeps the origin it has, whatever the client says, with one exception: a label
    accepted in a batch is confirmed as it is (``accepted_batch`` sent as ``confirmed``), and that
    confirmation can be undone (``confirmed`` sent back as ``accepted_batch``, #4174). Otherwise:

    - a suggestion of the image accepted as it is, sent with no origin or ``confirmed``, is ``confirmed``;
    - a label sent as ``accepted_batch``, ``confirmed`` or ``corrected`` that matches neither is ``corrected``
      (someone changed it: a client never makes an unchecked label);
    - any other label was made by a person (no origin), and a pre-annotation has none.

    A label stays ``interpolated`` only when it is sent with the mark and exactly as an interpolated label
    stored now: moved, resized, reclassified, or sent with ``interpolated: false`` (confirmed), it loses it.
    A box of a track stored exactly so without the mark may get it back: the Undo of its confirmation (#4496).

    Args:
        stored: the labels of the image as they are now.
        incoming: the new labels, in order.

    Returns:
        The new labels, with the origin settled (the others are returned as they are).
    """
    kept = {shape_key(lb): lb.source for lb in stored if not is_preannotation(lb)}
    suggested = {shape_key(lb) for lb in stored if is_preannotation(lb)}
    filled = {shape_key(lb) for lb in stored if lb.interpolated}
    filled |= {
        shape_key(replace(lb, interpolated=True))
        for lb in stored
        if lb.track is not None and lb.bbox is not None and not lb.interpolated and not is_preannotation(lb)
    }
    return [
        replace(
            label,
            source=_settled(label, kept, suggested),
            interpolated=True if label.interpolated and shape_key(label) in filled else None,
        )
        for label in incoming
    ]


def _settled(label: Label, kept: dict[str, str | None], suggested: set[str]) -> str | None:
    """The origin one new label keeps (see :func:`settle_sources`).

    Args:
        label: the new label.
        kept: the labels of the ground truth stored now (their shape), with their origin.
        suggested: the shapes of the pre-annotations stored now.

    Returns:
        ``confirmed``, ``corrected``, ``accepted_batch`` or None.
    """
    if is_preannotation(label):
        return None
    shape = shape_key(label)
    if shape in kept:
        return label.source if {kept[shape], label.source} == {ACCEPTED_BATCH, CONFIRMED} else kept[shape]
    if shape in suggested and label.source in (None, CONFIRMED):
        return CONFIRMED
    if label.source in (ACCEPTED_BATCH, CONFIRMED, CORRECTED):
        return CORRECTED
    return None


def teaches(labels: Iterable[Label], batch_teaches: bool) -> bool:
    """Whether the labels of an image may be learned from: none of them is an unchecked batch label.

    Args:
        labels: the labels of one image.
        batch_teaches: the project lets the labels accepted in a batch teach.

    Returns:
        False when a label is ``accepted_batch`` and the project keeps those out; True otherwise (a box filled
        between keyframes teaches, #4495).
    """
    return batch_teaches or all(lb.source != ACCEPTED_BATCH for lb in labels)


def person_boxes_win(labels: list[Label]) -> list[Label]:
    """The labels of a frame without the interpolated boxes of a track that also has a box of a person there.

    A box a person made or reviewed is never dropped: when a track has both on one frame, the box of the
    person is the one the version keeps (#4495).

    Args:
        labels: the labels of one image.

    Returns:
        The labels, in order, with those interpolated boxes taken away (the same list when there is none).
    """
    kept = {lb.track for lb in labels if lb.track is not None and not lb.interpolated}
    if not any(lb.interpolated and lb.track in kept for lb in labels):
        return labels
    return [lb for lb in labels if not (lb.interpolated and lb.track in kept)]
