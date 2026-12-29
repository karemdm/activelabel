"""Values worked out from the labels and the images of a project, made again only when one of them changes.

Counting the labels of a big project takes a pass over every image; the light routes (the summary of the
ground truth, the pool of active learning) ask for the same counts on every opening of a screen (#2142).
A value is kept while the shared annotation set of :func:`activelabel.labels.model.load_annotations_readonly`
is the same object (every save through :func:`activelabel.labels.model.save_annotations` replaces it, and a
change of the file on disk makes it read again) and ``images.json``, ``project.json`` and
``in_progress.json`` keep their time and size. Unlike :func:`activelabel.core.storage.cached_build`, a value
made right after a save is kept too: the save itself gives the new set.
"""

from __future__ import annotations

import threading
import weakref
from collections import OrderedDict
from collections.abc import Callable
from pathlib import Path
from typing import Any

from activelabel.core.storage import PROJECT_FILE, file_stamp
from activelabel.labels.model import AnnotationSet, load_annotations_readonly

MAX_KEPT = 64  # values kept (the last used)
#: The other files the values are made from (besides the labels).
#: ``in_progress.json``: the images in progress (``activelabel.annotations.in_progress``, #3671).
SOURCES = ("images.json", PROJECT_FILE, "in_progress.json")
_LOCK = threading.Lock()
# (project folder, name) -> (weak reference to the set or None, stamps of SOURCES, value)
_KEPT: OrderedDict[tuple[Path, str], tuple[Any, tuple[Any, ...], Any]] = OrderedDict()


def _same_set(kept: Any, annotations: AnnotationSet | None) -> bool:
    """Whether a kept reference names the set read now.

    Args:
        kept: the weak reference kept with the value, or None for a project without labels.
        annotations: the shared set now, or None.

    Returns:
        True when both are None or the reference still points to the same object.
    """
    if kept is None or annotations is None:
        return kept is None and annotations is None
    return bool(kept() is annotations)


def derived[T](project_dir: Path, name: str, build: Callable[[AnnotationSet | None], T]) -> T:
    """What ``build`` makes of the labels of a project, made again only when the labels or images changed.

    The value is shared by every caller: treat it as read-only (or copy it).

    Args:
        project_dir: the project's folder.
        name: what the value is (two values of the same project are kept apart by it).
        build: makes the value from the shared annotation set (None when the project has no labels); it may
            read ``images.json`` and ``project.json`` too.

    Returns:
        The value.
    """
    key = (project_dir.resolve(), name)
    stamps = tuple(file_stamp(project_dir / source) for source in SOURCES)
    annotations = load_annotations_readonly(project_dir)
    with _LOCK:
        hit = _KEPT.get(key)
    if hit is not None and hit[1] == stamps and _same_set(hit[0], annotations):
        with _LOCK:
            if key in _KEPT:
                _KEPT.move_to_end(key)
        return hit[2]
    value = build(annotations)
    reference = weakref.ref(annotations) if annotations is not None else None
    with _LOCK:
        _KEPT[key] = (reference, stamps, value)
        _KEPT.move_to_end(key)
        while len(_KEPT) > MAX_KEPT:
            _KEPT.popitem(last=False)
    return value
