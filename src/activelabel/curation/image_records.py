"""Deleted images leave the results of the analyses (#3647).

The analyses keep one entry per image in the project's files: ``curation.json`` (the near-duplicate map, the
pairs with conflicting labels, the images kept by hand and the reviewed ones), ``uniqueness.json``
(``scores``), ``mistakenness.json`` (``scores`` of the label check), ``text_search.json`` (``scores``) and
``zero_shot.json`` (``predictions``). :func:`forget_images` takes deleted images out of all of them, so no
result keeps an image that is gone. The rounds of active learning keep their images: they record what a
person chose then.
"""

from __future__ import annotations

from collections.abc import Collection
from pathlib import Path
from typing import Any

from activelabel.core.storage import read_json, write_json
from activelabel.curation.label_check.job import STATE_FILE as LABEL_CHECK_FILE
from activelabel.curation.text_search.search import SEARCH_FILE, ZERO_SHOT_FILE
from activelabel.curation.uniqueness.scores import STATE_FILE as UNIQUENESS_FILE
from activelabel.images.curation_record import curation_path, locked
from activelabel.jobs.state_store import StateStore

#: The state files with a per-image map, and the key of that map.
PER_IMAGE = (
    (UNIQUENESS_FILE, "scores"),
    (LABEL_CHECK_FILE, "scores"),
    (SEARCH_FILE, "scores"),
    (ZERO_SHOT_FILE, "predictions"),
)


def without_pairs(pairs: Any, gone: Collection[str]) -> Any:
    """A map of image pairs without the pairs where either image is gone.

    Args:
        pairs: ``{image id: id of the image it repeats}`` (anything else is returned as it is).
        gone: The deleted images.

    Returns:
        The pairs left.
    """
    if not isinstance(pairs, dict):
        return pairs
    return {k: v for k, v in pairs.items() if k not in gone and v not in gone}


def _forget_in_curation(project_dir: Path, gone: Collection[str]) -> bool:
    """Take deleted images out of ``curation.json``.

    Args:
        project_dir: Folder of the project.
        gone: The deleted images.

    Returns:
        True when the file changed.
    """
    path = curation_path(project_dir)
    with locked(project_dir):  # an analysis or a review writing the file meanwhile waits
        data = read_json(path, {})
        if not isinstance(data, dict) or not data:
            return False
        pruned = dict(data)
        for key in ("duplicate_of", "label_conflicts"):
            if key in pruned:
                pruned[key] = without_pairs(pruned[key], gone)
        if isinstance(pruned.get("kept_by_hand"), list):
            pruned["kept_by_hand"] = [i for i in pruned["kept_by_hand"] if i not in gone]
        if isinstance(pruned.get("reviewed"), dict):
            pruned["reviewed"] = {i: v for i, v in pruned["reviewed"].items() if i not in gone}
        if pruned == data:
            return False
        write_json(path, pruned)
        return True


def _forget_in_state(project_dir: Path, file_name: str, key: str, gone: Collection[str]) -> bool:
    """Take deleted images out of the per-image map of one state file, under its lock.

    Args:
        project_dir: Folder of the project.
        file_name: The state file (``uniqueness.json``...).
        key: The key of its per-image map.
        gone: The deleted images.

    Returns:
        True when the file changed.
    """
    store = StateStore(project_dir, file_name)
    with store.lock:
        data = store.read()
        entries = data.get(key)
        if not isinstance(entries, dict) or not any(i in entries for i in gone):
            return False
        data[key] = {i: v for i, v in entries.items() if i not in gone}
        write_json(store.path, data, indent=None)
    return True


def forget_images(project_dir: Path, ids: Collection[str]) -> list[str]:
    """Take deleted images out of every analysis result of the project.

    Args:
        project_dir: Folder of the project.
        ids: The deleted images.

    Returns:
        The names of the files that changed.
    """
    gone = set(ids)
    if not gone:
        return []
    changed = [curation_path(project_dir).name] if _forget_in_curation(project_dir, gone) else []
    for file_name, key in PER_IMAGE:
        if _forget_in_state(project_dir, file_name, key, gone):
            changed.append(file_name)
    return changed
