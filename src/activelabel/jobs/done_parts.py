"""What a long job already did per image, kept in parts so a job cut short goes on from it (#3437).

A job that goes through many images (a batch prediction, an evaluation) writes what it got for each image
into ``part-*.json`` files of a folder of its own at least every :data:`PART_SECONDS`, and when it is
canceled.
A part holds the signature of the job (what makes two runs give the same answer for an image: the model and
its settings), the answer of each image it settled and the images that could not be read::

    {"signature": "<hash>", "done": {"<item id>": <answer>}, "unreadable": ["<item id>"]}

Started again with the same signature, the job reads the parts and gives the worker only the images left; a
part of another signature (other settings) is never read. The owner of the folder removes it when the job
finishes.
"""

from __future__ import annotations

import hashlib
import json
import logging
import uuid
from pathlib import Path
from typing import Any

from activelabel.core.storage import write_text

LOG = logging.getLogger(__name__)
PART_SECONDS = 15.0  # longest time the answers of settled images wait before they are kept (#3437)


def signature(*parts: Any) -> str:
    """What makes two runs of a job give the same answer for an image.

    Args:
        *parts: The values that decide the answers (JSON values: the model, its settings...).

    Returns:
        A short hash of them.
    """
    text = json.dumps(list(parts), sort_keys=True)
    return hashlib.sha1(text.encode("utf-8")).hexdigest()[:16]  # noqa: S324 - a cache key, not security


def save(folder: Path, sig: str, done: dict[str, Any], unreadable: list[str]) -> None:
    """Keep the answers of some images (and the images that could not be read) in a part of their own.

    Args:
        folder: The folder of the parts of the job.
        sig: The signature of the job (:func:`signature`).
        done: The answer of each settled image, by item id (any JSON value).
        unreadable: Ids of the images that could not be read.
    """
    if not done and not unreadable:
        return
    folder.mkdir(parents=True, exist_ok=True)
    part = {"signature": sig, "done": done, "unreadable": unreadable}
    write_text(folder / f"part-{uuid.uuid4().hex}.json", json.dumps(part))


def kept(folder: Path, sig: str) -> tuple[dict[str, Any], set[str]]:
    """What the parts of a job with this signature hold.

    A damaged part, or one of another signature, is skipped: its images are done again.

    Args:
        folder: The folder of the parts of the job.
        sig: The signature of the job now.

    Returns:
        ``(done, unreadable)``: the answer of each settled image by item id, and the ids of the unreadable
        ones.
    """
    done: dict[str, Any] = {}
    unreadable: set[str] = set()
    for path in sorted(folder.glob("part-*.json")):
        try:
            part = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            LOG.warning("Skipped the damaged part %s", path, exc_info=True)
            continue
        if not isinstance(part, dict) or part.get("signature") != sig:
            continue
        done.update(part.get("done") or {})
        unreadable.update(str(i) for i in part.get("unreadable") or [])
    return done, unreadable


def count(folder: Path, sig: str) -> int:
    """How many images the parts of a job with this signature settled (done or unreadable).

    Args:
        folder: The folder of the parts of the job.
        sig: The signature of the job.

    Returns:
        The number of images.
    """
    done, unreadable = kept(folder, sig)
    return len(set(done) | unreadable)
