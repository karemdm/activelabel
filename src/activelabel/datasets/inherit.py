"""A new version made from a previous one (#975): the images of that version keep their part or fold.

Only the images that are new to the split are distributed. A group (video, near duplicates, task, map group,
folder or CSV group) that holds images of the previous version takes its new images to the part where most of
those images are; with the test part locked, new images never go to the test part (those of a group that
belongs there are left out of the version), so the test part stays the one of the previous version.

A video the previous version cut into segments stays cut (#4439): its new frames follow the segment nearest
to them (:func:`cut_slots`), and a frame between two segments of parts that a gap separates (the frames the
gap of the previous version left out) goes to the less protected side and is left out again as gap.
"""

from __future__ import annotations

from bisect import bisect_left
from collections import Counter
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from activelabel.core.constants import ACTIVE
from activelabel.core.errors import CodedError
from activelabel.datasets.groups import Group
from activelabel.datasets.options import PARTS, DatasetOptions
from activelabel.datasets.store import DatasetNotFound, DatasetStore
from activelabel.images.manifest import ImageRecord

#: When a group's old images are spread evenly, its new images go to the earliest of these slots.
SLOT_ORDER = ("train", "val", "test")

#: How protected a slot is against the frames next to it (the gap of a cut video): the folds are trained on.
GUARD = {"test": 2, "val": 1}


@dataclass
class Base:
    """The previous version a split starts from.

    Attributes:
        version: its number.
        slot_of: image id -> its part (``train``, ``val``, ``test``) or fold (``fold<n>``).
        lock_test: whether the test part takes no new image.
        fingerprint: the fingerprint of its parts and labels (a new version equal to it is warned of).
    """

    version: int
    slot_of: dict[str, str]
    lock_test: bool
    fingerprint: str = ""


def load_base(project_dir: Path, options: DatasetOptions) -> Base | None:
    """The previous version the options start from, checked against the options.

    Args:
        project_dir: folder of the project.
        options: the validated options of the new version.

    Returns:
        The base, or None when the options start from no version.

    Raises:
        CodedError: ``base_version_not_found`` (no such version) or ``base_version_mode`` (the version uses
            K-fold and the new one does not, the other way round, or another number of folds).
    """
    number = options.base_version
    if number is None:
        return None
    try:
        data = DatasetStore(project_dir).read(number)
    except DatasetNotFound:
        raise CodedError(
            "base_version_not_found", f"Version {number} does not exist.", version=number
        ) from None
    folds = data.get("folds")
    old_k = None if folds is None else len(folds)
    if old_k != options.kfold:
        raise CodedError(
            "base_version_mode",
            f"Version {number} is split another way: use the same kind of split or start from no version.",
            version=number,
            kfold=old_k or 0,
        )
    slot_of = {i: p for p in PARTS for i in (data.get("parts") or {}).get(p, [])}
    slot_of.update({i: f"fold{n}" for n, ids in enumerate(folds or []) for i in ids})
    return Base(number, slot_of, options.lock_test, str(data.get("fingerprint") or ""))


def _group_of(ids: list[str], classes_of: dict[str, set[str]]) -> Group:
    """A group of some images with the count of images per class.

    Args:
        ids: the image ids.
        classes_of: image id -> its classes.

    Returns:
        The group.
    """
    return Group(list(ids), Counter(c for i in ids for c in classes_of.get(i, ())))


def _slot_rank(slot: str) -> tuple[int, str]:
    """Where a slot comes in :data:`SLOT_ORDER` (folds after the parts, by number).

    Args:
        slot: a part or ``fold<n>``.

    Returns:
        A sort key.
    """
    return (SLOT_ORDER.index(slot), "") if slot in SLOT_ORDER else (len(SLOT_ORDER), slot.zfill(8))


def cut_slots(frames_of: dict[str, list[str]], base: Base) -> tuple[dict[str, str], dict[str, set[str]]]:
    """The slot of the new frames of the videos the previous version cut, and the frames of their gaps.

    A video is cut when its frames of the previous version are in two slots or more. A new frame between two
    frames of the same slot, or before the first or after the last one, takes the slot of the nearest of them
    (the earlier on a tie). A new frame between two slots that a gap separates (val or test against train or
    the folds, test against val) lies in the gap: it takes the less protected slot and is listed as gap, so
    the split leaves it out again (as the gap sides of the CL, ``projects/image_records.gap_sides``).

    Args:
        frames_of: video id -> its candidate frames, in time order.
        base: the previous version.

    Returns:
        New frame id -> its slot, and video id -> the new frames in its gaps, for every cut video.
    """
    slot_of: dict[str, str] = {}
    gap: dict[str, set[str]] = {}
    for video, ids in frames_of.items():
        old = [n for n, i in enumerate(ids) if i in base.slot_of]
        if len({base.slot_of[ids[n]] for n in old}) < 2:
            continue
        gap[video] = set()
        for n, i in enumerate(ids):
            if i in base.slot_of:
                continue
            at = bisect_left(old, n)  # the old frames just before and just after
            sides = [(abs(n - old[k]), base.slot_of[ids[old[k]]]) for k in (at - 1, at) if 0 <= k < len(old)]
            guards = {GUARD.get(slot, 0) for _, slot in sides}
            if len(guards) > 1:  # between two parts a gap separates: out again, on the less protected side
                slot_of[i] = min((slot for _, slot in sides), key=lambda slot: GUARD.get(slot, 0))
                gap[video].add(i)
            else:
                slot_of[i] = min(sides, key=lambda side: side[0])[1]  # the nearest (the earlier on a tie)
    return slot_of, gap


def pin_groups(
    groups: list[Group],
    base: Base,
    classes_of: dict[str, set[str]],
    cut: dict[str, str] | None = None,
) -> tuple[dict[str, list[Group]], list[Group], list[str]]:
    """Split the groups into those placed by the previous version and those left to distribute.

    Args:
        groups: every group of the split, in candidate order.
        base: the previous version.
        classes_of: image id -> its classes.
        cut: new frame id -> its slot, for the videos the previous version cut (:func:`cut_slots`).

    Returns:
        ``(slot -> pinned groups, free groups, new images left out)``. The old images of a group keep their
        slots; a new frame of a cut video takes its slot of ``cut``; the other new images join the slot of
        most of the old ones (the earliest of :data:`SLOT_ORDER` on a tie). A new image is left out when its
        slot is a locked test part.
    """
    cut = cut or {}
    pinned: dict[str, list[Group]] = {}
    free: list[Group] = []
    left_out: list[str] = []
    for g in groups:
        slots = Counter(base.slot_of.get(i) or cut[i] for i in g.images if i in base.slot_of or i in cut)
        if not slots:
            free.append(g)
            continue
        target = min(slots.items(), key=lambda kv: (-kv[1], _slot_rank(kv[0])))[0]
        by_slot: dict[str, list[str]] = {}
        for i in g.images:
            slot = base.slot_of.get(i) or cut.get(i, target)
            if i not in base.slot_of and slot == "test" and base.lock_test:
                left_out.append(i)
            else:
                by_slot.setdefault(slot, []).append(i)
        for slot, ids in by_slot.items():
            pinned.setdefault(slot, []).append(_group_of(ids, classes_of))
    return pinned, free, left_out


def _removed(
    base: Base, placed: set[str], left_out: set[str], records: dict[str, ImageRecord], chosen: set[str]
) -> dict[str, int]:
    """Why the images of the previous version that are not in the new one were left out.

    Args:
        base: the previous version.
        placed: the images of the new version.
        left_out: new images left out because their group sits in a locked test part.
        records: image id -> its record (every image of the project).
        chosen: the active images of the chosen tasks.

    Returns:
        ``{"excluded", "unlabelled", "other"}``: images excluded or deleted, images of the chosen tasks that
        have no usable label any more, and images of tasks no longer chosen.
    """
    out = {"excluded": 0, "unlabelled": 0, "other": 0}
    for i in base.slot_of:
        if i in placed or i in left_out:
            continue
        if i not in records or records[i].status != ACTIVE:
            out["excluded"] += 1
        elif i in chosen:
            out["unlabelled"] += 1
        else:
            out["other"] += 1
    return out


def inherit_report(
    base: Base,
    slots: dict[str, list[str]],
    left_out: list[str],
    records: dict[str, ImageRecord],
    chosen: set[str],
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """What the new version took from the previous one, and the warnings about it.

    Args:
        base: the previous version.
        slots: part or ``fold<n>`` -> the image ids of the new version.
        left_out: new images left out because their group sits in a locked test part.
        records: image id -> its record (every image of the project).
        chosen: the active images of the chosen tasks.

    Returns:
        The report ``{version, test_locked, same_test, slots: {slot: {kept, new}}, removed, left_out}`` and
        the warnings ``inherit_removed`` (the counts of ``removed``) and ``inherit_left_out`` (``images``).
    """
    placed = {i for ids in slots.values() for i in ids}
    removed = _removed(base, placed, set(left_out), records, chosen)
    old_test = {i for i, s in base.slot_of.items() if s == "test"}
    report = {
        "version": base.version,
        "test_locked": base.lock_test,
        "same_test": set(slots.get("test", [])) == old_test,
        "slots": {
            slot: {
                "kept": sum(i in base.slot_of for i in ids),
                "new": sum(i not in base.slot_of for i in ids),
            }
            for slot, ids in slots.items()
        },
        "removed": removed,
        "left_out": len(left_out),
    }
    warnings: list[dict[str, Any]] = []
    if sum(removed.values()):
        warnings.append({"code": "inherit_removed", "version": base.version, **removed})
    if left_out:
        warnings.append({"code": "inherit_left_out", "version": base.version, "images": len(left_out)})
    return report, warnings
