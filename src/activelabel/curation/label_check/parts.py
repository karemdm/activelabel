"""The part of the data split each image had for the model of a label check (#881).

A model has seen its ``train`` images while learning, so it has learnt their labels, right or wrong, and the
label check rates them too well. The row of each image therefore says what the image was for the model:
``train`` (learnt from), ``val`` (not learnt from, but used to choose the weights), ``test`` (kept apart) or
``outside`` (not in the data split version, for instance a later image). With a K-fold version a model made of
fold ``i`` has fold ``i`` as ``val`` and the other folds as ``train``; a model of ``all`` the folds has seen
every fold. A deleted version is read from its kept parts (:meth:`DatasetStore.read_kept`).
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from activelabel.datasets.store import DatasetNotFound, DatasetStore

TRAIN, VAL, TEST, OUTSIDE = "train", "val", "test", "outside"


def parts_of(project_dir: Path, card: dict[str, Any]) -> dict[str, str]:
    """The part of every image of the model's data split version.

    Args:
        project_dir: Folder of the project.
        card: The card of the saved model (``dataset``: the version, ``fold``: None, ``all`` or the fold).

    Returns:
        Image id to ``train``, ``val`` or ``test``; empty when the model has no version
        (or one deleted before its parts were kept).
    """
    try:
        data = DatasetStore(project_dir).read_kept(int(card["dataset"]))
    except (DatasetNotFound, KeyError, TypeError, ValueError):
        return {}
    parts, folds, fold = data.get("parts") or {}, data.get("folds"), card.get("fold")
    out: dict[str, str] = {}
    if folds is None:
        for part in (TRAIN, VAL, TEST):
            out.update(dict.fromkeys(parts.get(part, []), part))
        return out
    for n, ids in enumerate(folds):
        out.update(dict.fromkeys(ids, VAL if fold == n else TRAIN))
    out.update(dict.fromkeys(parts.get(TEST, []), TEST))
    return out


def label_parts(parts: dict[str, str], ids: list[str]) -> dict[str, str | None]:
    """The part of each scored image: ``outside`` for one not in the version, None when no part is known.

    Args:
        parts: What :func:`parts_of` gave.
        ids: The scored images.

    Returns:
        Image id to its part.
    """
    return {i: (parts.get(i, OUTSIDE) if parts else None) for i in ids}
