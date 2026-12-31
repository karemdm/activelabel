"""Rounds of active learning: each batch of images a person chose to annotate.

Kept in ``<project>/active_learning.json``. A round keeps when it started, how its images were chosen
(pre-annotation run, model and its metric, strategy, diversity) and the images. What happened next is not
stored but read when the rounds are shown (:func:`progress`): how many of its images are annotated now, and
the model saved after it (the retraining) with its metric, so the person sees the model improve from round to
round.
"""

from __future__ import annotations

import builtins
from collections.abc import Iterable
from pathlib import Path
from typing import Any

from activelabel.core.locks import folder_lock_registry
from activelabel.core.storage import now, read_json, write_json

FILE = "active_learning.json"

_lock = folder_lock_registry()


class RoundStore:
    """The rounds of a project."""

    def __init__(self, project_dir: Path) -> None:
        """Point the store at ``<project_dir>/active_learning.json``.

        Args:
            project_dir: Folder of the project.
        """
        self.file = project_dir / FILE
        self._lock = _lock(self.file)

    def _read(self) -> dict[str, Any]:
        """The stored data.

        Returns:
            ``{"next": number of the next round, "rounds": [...]}`` (a fresh one when nothing is stored).
        """
        data = read_json(self.file)
        return dict(data) if isinstance(data, dict) else {"next": 1, "rounds": []}

    def list(self) -> builtins.list[dict[str, Any]]:
        """The rounds, newest first.

        Returns:
            Every round, by descending number.
        """
        return sorted(self._read()["rounds"], key=lambda r: r["number"], reverse=True)

    def create(self, images: builtins.list[str], **fields: Any) -> tuple[dict[str, Any], bool]:
        """Store a new round, unless the newest one has exactly these images (a second click).

        Args:
            images: The image ids chosen, in their order.
            **fields: How they were chosen (``run``, ``model``, ``strategy``, ``diversity``...).

        Returns:
            The round and whether it is new (False: the newest round, which has the same images).
        """
        with self._lock:
            data = self._read()
            last = max(data["rounds"], key=lambda r: r["number"], default=None)
            if last is not None and last.get("images") == images:
                return dict(last), False
            number = int(data.get("next", 1))
            entry = {"number": number, "created": now(), **fields, "images": list(images)}
            data["rounds"] = [*data["rounds"], entry]
            data["next"] = number + 1
            write_json(self.file, data)
        return entry, True


def useful_order(rounds: builtins.list[dict[str, Any]], todo: Iterable[str]) -> dict[str, Any]:
    """The "Most useful first" order of the annotator (#4075): the newest round, its images to annotate.

    A round kept before the reasons were stored gets them from how it was chosen: ``unsure`` with a run,
    ``variety`` without.

    Args:
        rounds: The rounds, newest first (:meth:`RoundStore.list`).
        todo: Ids of the images still to annotate.

    Returns:
        ``{"round", "items": [{"id", "reason"}]}`` in the order of the round; ``round`` None and no item when
        there is no round yet.
    """
    if not rounds:
        return {"round": None, "items": []}
    newest = rounds[0]
    images = [str(i) for i in newest.get("images") or []]
    stored = newest.get("reasons")
    reasons = stored if isinstance(stored, builtins.list) and len(stored) == len(images) else None
    fallback = "unsure" if newest.get("run") is not None else "variety"
    waiting = set(todo)
    items = [
        {"id": image_id, "reason": (reasons[k] if reasons else None) or fallback}
        for k, image_id in enumerate(images)
        if image_id in waiting
    ]
    return {"round": newest["number"], "items": items}


def progress(
    rounds: builtins.list[dict[str, Any]], done: Iterable[str], models: builtins.list[dict[str, Any]]
) -> builtins.list[dict[str, Any]]:
    """The rounds with what happened after each: images annotated since, and the model saved after it.

    The model of a round's retraining is the newest one saved after the round started and before the next
    round started (for the newest round: until now).

    Args:
        rounds: The rounds, newest first (:meth:`RoundStore.list`).
        done: Ids of the images annotated now (reviewed, with or without objects).
        models: The saved models (cards with ``number``, ``created``, ``metric`` and ``value``).

    Returns:
        Each round (newest first) without its image list, with ``size`` (its images), ``annotated`` (of them,
        annotated now) and ``after`` (``{"number", "metric", "value"}`` of the model saved after it, or None).
    """
    finished = set(done)
    ordered = sorted(models, key=lambda m: str(m.get("created") or ""))
    out = []
    following = None  # start of the round after this one
    for entry in rounds:
        started = str(entry.get("created") or "")
        saved = [
            m
            for m in ordered
            if str(m.get("created") or "") >= started and (following is None or str(m["created"]) < following)
        ]
        after = saved[-1] if saved else None
        images = entry.get("images") or []
        view = {k: v for k, v in entry.items() if k != "images"}
        view.update(
            size=len(images),
            annotated=sum(1 for i in images if i in finished),
            after=None
            if after is None
            else {"number": after["number"], "metric": after.get("metric"), "value": after.get("value")},
        )
        out.append(view)
        following = started
    return out
