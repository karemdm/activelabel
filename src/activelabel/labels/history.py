"""Who made each label, how and when, the history of the class of an image, its rejected suggestions (#4245).

As in Continuous Learning (``labeling/classes/records.py``: ``stamp_of``, ``with_history``;
``review.py``: ``rejected_classes``), kept apart from ``annotations.json`` in ``label_history.json`` of the
project folder, so the labels, their revision and every export stay as they were and an old project without
the file opens as before (nothing is shown until a label changes)::

    {"images": {"<image id>": {
        "stamps": {"<label key>": {"at": "...", "by": "confirmed", "via": "accept"}},
        "history": [{"class": "cat", "source": "human", "at": "...", "replaced_at": "...",
                     "replaced_by": "human", "replaced_via": "batch"}],
        "rejected": [{"class": "dog", "at": "...", "count": 2, "model": "m3", "forgotten_at": "..."}],
        "checked_at": "..."}}}

A stamp is kept under the key of the label's shape (:func:`activelabel.labels.provenance.shape_key`): a
label that comes back unchanged from CVAT or FiftyOne keeps its stamp, and a changed one gets a new stamp.
``via`` is how the change was made: ``accept`` and ``correct`` (a suggestion), ``batch``, ``undo``,
``import`` (a synchronization), ``interpolate`` (the boxes filled between the keyframes of a track, #4362);
none for a label a person made.
"""

from __future__ import annotations

import hashlib
from collections import Counter
from collections.abc import Iterable
from pathlib import Path
from typing import Any

from activelabel.core.storage import now, read_json, write_json
from activelabel.labels.model import Label, is_preannotation
from activelabel.labels.provenance import ACCEPTED_BATCH, CONFIRMED, CORRECTED, shape_key

FILE = "label_history.json"
HISTORY_MAX = 50  # classes kept in the history of one image, the newest
REJECTED_MAX = 50  # rejections kept per image, the newest
SOURCE_VIA = {CONFIRMED: "accept", CORRECTED: "correct", ACCEPTED_BATCH: "batch"}
VIAS = ("accept", "correct", "batch", "undo", "import", "interpolate", "follow")

Entry = dict[str, Any]


def history_path(project_dir: Path) -> Path:
    """Where the history of the labels of a project is kept.

    Args:
        project_dir: Folder of the project.

    Returns:
        The path of ``label_history.json``.
    """
    return Path(project_dir) / FILE


def load_history(project_dir: Path) -> dict[str, Entry]:
    """The entries of every image that has one.

    Args:
        project_dir: Folder of the project.

    Returns:
        ``{image id: entry}``; empty for a project that never had one.
    """
    data = read_json(history_path(project_dir), {})
    images = data.get("images") if isinstance(data, dict) else None
    return {str(k): v for k, v in images.items() if isinstance(v, dict)} if isinstance(images, dict) else {}


def label_key(label: Label) -> str:
    """The key of the stamp of a label: its shape without its origin, model and confidence.

    Args:
        label: A label.

    Returns:
        16 hexadecimal characters, the same for a label of the same class, shape and values.
    """
    return hashlib.sha1(shape_key(label).encode("utf-8"), usedforsecurity=False).hexdigest()[:16]


def _is_class(label: Label) -> bool:
    """Whether a label is the class of the whole image (no box, shape, points or value).

    Args:
        label: A label.

    Returns:
        True for a class of the image.
    """
    return all(x is None for x in (label.bbox, label.polygons, label.keypoints, label.value))


def _truth(labels: Iterable[Label]) -> list[Label]:
    """The labels of the ground truth (the suggestions left out).

    Args:
        labels: Labels of an image.

    Returns:
        Those that are not pre-annotations.
    """
    return [lb for lb in labels if not is_preannotation(lb)]


def _stamp(label: Label, at: str, via: str | None) -> Entry:
    """The stamp of a label made now: who (its origin), when and how.

    Args:
        label: The new label.
        at: When, ISO 8601 UTC.
        via: How the change was made, or None to read it from the origin of the label.

    Returns:
        ``{at, by}`` plus ``via`` when known.
    """
    how = via or SOURCE_VIA.get(label.source or "")
    stamp: Entry = {"at": at, "by": label.source or "human"}
    if how:
        stamp["via"] = how
    return stamp


def _stamps(
    entry: Entry,
    before: list[Label],
    after: list[Label],
    at: str,
    via: str | None,
    carried: dict[str, str] | None = None,
) -> dict[str, Entry]:
    """The stamps of the labels an image has after a change: kept for a label it had, new for the others.

    Args:
        entry: The entry of the image before the change.
        before: The labels before.
        after: The labels after.
        at: When the change happens.
        via: How it was made (None: from the origin of each label).
        carried: ``{new key: old key}`` of labels that came back unchanged from a tool with their geometry
            rounded: they keep the stamp of the old key.

    Returns:
        ``{label key: stamp}``; a label it had with no stamp (saved before #4245) stays without one.
    """
    old = entry.get("stamps") or {}
    had = {label_key(lb) for lb in _truth(before)}
    stamps: dict[str, Entry] = {}
    for label in _truth(after):
        key = label_key(label)
        if (carried or {}).get(key) in old:
            stamps[key] = old[(carried or {})[key]]
        elif key in had:
            if key in old:
                stamps[key] = old[key]
        else:
            stamps[key] = _stamp(label, at, via)
    return stamps


def _class_change(
    entry: Entry, before: list[Label], after: list[Label], at: str, via: str | None
) -> Entry | None:
    """The history item of a class an image loses (a class of the whole image only).

    Args:
        entry: The entry of the image before the change.
        before: The labels before.
        after: The labels after.
        at: When the change happens.
        via: How it was made.

    Returns:
        The class lost with its origin and when it was set, and who replaced it, when and how; None when the
        class of the image did not change or the image has shapes.
    """
    old = [lb for lb in _truth(before) if _is_class(lb)]
    new = [lb for lb in _truth(after) if _is_class(lb)]
    if len(old) != 1 or len(new) > 1 or (new and new[0].label == old[0].label):
        return None
    lost = old[0]
    item: Entry = {"class": lost.label, "source": lost.source or "human", "replaced_at": at}
    stamp = (entry.get("stamps") or {}).get(label_key(lost))
    if stamp:
        item["at"] = stamp["at"]
        if stamp.get("via"):
            item["via"] = stamp["via"]
    item["replaced_by"] = (new[0].source or "human") if new else "human"
    how = via or (SOURCE_VIA.get(new[0].source or "") if new else None)
    if how:
        item["replaced_via"] = how
    return item


def _rejections(before: list[Label], after: list[Label], at: str) -> list[Entry]:
    """The suggestions a change rejected, by class: those gone that no label of the class took the place of.

    Args:
        before: The labels before.
        after: The labels after.
        at: When the change happens.

    Returns:
        One ``{class, at, count, model}`` per class with suggestions rejected (``model`` when they had one).
    """
    offered = Counter(lb.label for lb in before if is_preannotation(lb))
    if not offered:
        return []
    left = Counter(lb.label for lb in after if is_preannotation(lb))
    taken = Counter(lb.label for lb in _truth(after)) - Counter(lb.label for lb in _truth(before))
    models = {lb.label: lb.model for lb in before if is_preannotation(lb) and lb.model}
    found: list[Entry] = []
    for name, count in offered.items():
        gone = count - left[name] - taken[name]
        if gone > 0:
            item: Entry = {"class": name, "at": at, "count": gone}
            if name in models:
                item["model"] = models[name]
            found.append(item)
    return found


def changed_entry(
    entry: Entry,
    before: list[Label],
    after: list[Label],
    at: str,
    via: str | None = None,
    checked: bool | None = None,
    carried: dict[str, str] | None = None,
) -> Entry:
    """The entry of an image after a change of its labels.

    Args:
        entry: The entry before (empty for an image that had none).
        before: The labels before.
        after: The labels after (empty: the image has none).
        at: When the change happens, ISO 8601 UTC.
        via: How it was made (``batch``, ``undo``, ``import``); None: from the origin of each label.
        checked: True: the image was marked complete (the Checked row); False: the mark was taken off;
            None: as it was, unless the class of the image changed (it is no longer checked).
        carried: Stamps kept by labels a tool brought back unchanged (see :func:`_stamps`).

    Returns:
        The new entry, with only the parts that have something (it may be empty).
    """
    new: Entry = {}
    stamps = _stamps(entry, before, after, at, via, carried)
    if stamps:
        new["stamps"] = stamps
    history = list(entry.get("history") or [])
    lost = _class_change(entry, before, after, at, via)
    if lost:
        history = [*history, lost][-HISTORY_MAX:]
    if history:
        new["history"] = history
    rejected = [*(entry.get("rejected") or []), *_rejections(before, after, at)][-REJECTED_MAX:]
    if rejected:
        new["rejected"] = rejected
    unchecked = checked is False or not _truth(after) or lost is not None  # a new class is not checked yet
    checked_at = at if checked else None if unchecked else entry.get("checked_at")
    if checked_at:
        new["checked_at"] = checked_at
    return new


def record_changes(
    project_dir: Path,
    changes: dict[str, tuple[list[Label], list[Label]]],
    via: str | None = None,
    checked: bool | None = None,
    carried: dict[str, dict[str, str]] | None = None,
) -> None:
    """Keep who changed the labels of some images, how and when (the caller holds the annotations lock).

    Args:
        project_dir: Folder of the project.
        changes: For each image, its labels before and after.
        via: How the change was made (see :func:`changed_entry`).
        checked: The complete mark of the images (see :func:`changed_entry`).
        carried: For each image, the stamps its labels brought back unchanged keep (see :func:`_stamps`).
    """
    if not changes:
        return
    images = load_history(project_dir)
    at = now()
    for image_id, (before, after) in changes.items():
        entry = changed_entry(
            images.get(image_id, {}), before, after, at, via, checked, (carried or {}).get(image_id)
        )
        if entry:
            images[image_id] = entry
        else:
            images.pop(image_id, None)
    write_json(history_path(project_dir), {"images": images}, indent=None)


def moved_keys(before: list[str], after: list[Label]) -> dict[str, str]:
    """The keys of the stamps of labels whose class was renamed in place (same labels, same order).

    Args:
        before: :func:`label_key` of each label before the rename.
        after: The labels after it.

    Returns:
        ``{old key: new key}`` for each label whose key changed.
    """
    return {old: new for old, new in zip(before, map(label_key, after), strict=True) if old != new}


def renamed_entry(entry: Entry, keys: dict[str, str], names: dict[str, str]) -> Entry:
    """The entry of an image after classes were renamed or merged: each stamp follows its label.

    Args:
        entry: The entry before.
        keys: ``{old label key: new label key}`` of the labels of the image that changed class.
        names: ``{old class: new class}``.

    Returns:
        The entry with the stamps under the new keys (when two labels became one, the stamp of the label that
        kept its class wins, otherwise the first) and the new class names in its history and rejections.
    """
    new: Entry = dict(entry)
    stamps: dict[str, Entry] = {}
    for key, stamp in (entry.get("stamps") or {}).items():
        to = keys.get(key, key)
        if to not in stamps or to == key:
            stamps[to] = stamp
    if stamps:
        new["stamps"] = stamps
    for part in ("history", "rejected"):
        if entry.get(part):
            new[part] = [
                {**item, "class": names.get(item.get("class"), item.get("class"))} for item in entry[part]
            ]
    return new


def record_renames(project_dir: Path, keys: dict[str, dict[str, str]], names: dict[str, str]) -> None:
    """Keep the stamps, history and rejections of the labels when classes are renamed or merged (#4245).

    The caller holds the annotations lock.

    Args:
        project_dir: Folder of the project.
        keys: For each image, ``{old label key: new label key}`` (see :func:`moved_keys`).
        names: ``{old class: new class}``.
    """
    images = load_history(project_dir)
    if not images or not names:
        return
    for image_id, entry in images.items():
        images[image_id] = renamed_entry(entry, keys.get(image_id, {}), names)
    write_json(history_path(project_dir), {"images": images}, indent=None)


def record_import(project_dir: Path, before: dict[str, list[Label]], after: dict[str, list[Label]]) -> None:
    """Stamp the labels a file import changed as imported (#4245); an image it left alone keeps its stamps.

    The caller holds the annotations lock.

    Args:
        project_dir: Folder of the project.
        before: The labels of each image before the import.
        after: The labels of each image after it.
    """
    changed = {
        i: (before.get(i, []), after.get(i, []))
        for i in {*before, *after}
        if before.get(i, []) != after.get(i, [])
    }
    record_changes(project_dir, changed, "import")


def forget_rejection(project_dir: Path, image_id: str, name: str) -> bool:
    """Take back the rejections of a class on an image (Info › Forget): the history still says both.

    Args:
        project_dir: Folder of the project.
        image_id: The image.
        name: The class.

    Returns:
        Whether a live rejection of the class was found.
    """
    images = load_history(project_dir)
    rejected = images.get(image_id, {}).get("rejected") or []
    live = [item for item in rejected if item.get("class") == name and not item.get("forgotten_at")]
    if not live:
        return False
    at = now()
    for item in live:
        item["forgotten_at"] = at
    write_json(history_path(project_dir), {"images": images}, indent=None)
    return True


def live_rejections(entry: Entry, labels: list[Label]) -> list[Entry]:
    """The rejections Info lists: one per class, not forgotten and not of a class the image now has.

    Args:
        entry: The entry of the image.
        labels: Its labels now.

    Returns:
        ``{class, at, count, model}`` per class, oldest first (``count``: the suggestions rejected in all).
    """
    present = {lb.label for lb in _truth(labels)}
    found: dict[str, Entry] = {}
    for item in entry.get("rejected") or []:
        name = item.get("class")
        if not isinstance(name, str) or item.get("forgotten_at") or name in present:
            continue
        count = int(item.get("count") or 1) + (found[name]["count"] if name in found else 0)
        found.pop(name, None)
        found[name] = {"class": name, "at": item.get("at"), "count": count, "model": item.get("model")}
    return list(found.values())


def image_history(entry: Entry | None, labels: list[Label]) -> Entry | None:
    """What a screen shows of the history of an image: each part only when there is something.

    Args:
        entry: The entry of the image (None: none).
        labels: Its labels now, in order.

    Returns:
        ``stamps`` (one per label, null for a suggestion or a label with none), ``history`` (oldest first),
        ``rejected`` (every rejection with its ``forgotten_at``, oldest first, for the history lines),
        ``live`` (:func:`live_rejections`) and ``checked_at``; None when there is nothing to show.
    """
    if not entry:
        return None
    stamps = entry.get("stamps") or {}
    found: Entry = {}
    listed = [None if is_preannotation(lb) else stamps.get(label_key(lb)) for lb in labels]
    if any(listed):
        found["stamps"] = listed
    for key in ("history", "rejected", "checked_at"):
        if entry.get(key):
            found[key] = entry[key]
    live = live_rejections(entry, labels)
    if live:
        found["live"] = live
    return found or None


def forget_images(project_dir: Path, image_ids: Iterable[str]) -> bool:
    """Drop the history of images deleted for good: stamps, changes and rejections (#4375).

    The caller holds the annotations lock, as for :func:`record_changes`.

    Args:
        project_dir: Folder of the project.
        image_ids: The images deleted.

    Returns:
        True when one of them had an entry.
    """
    images = load_history(project_dir)
    gone = set(image_ids) & images.keys()
    if not gone:
        return False
    for image_id in gone:
        del images[image_id]
    write_json(history_path(project_dir), {"images": images}, indent=None)
    return True
