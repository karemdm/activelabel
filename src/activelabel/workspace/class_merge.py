"""Merging one class of a project into another (#1504).

The labels of the source class take the name of the target in every label type (image classes, boxes,
polygons, keypoints), an image that ends up with the same class twice keeps one image class, and the source
class and its color are removed. A backup of ``annotations.json`` is kept first. Each label keeps when and how
it was made, and the history of the images says the target class (#4245).

Saved models, training runs and pre-annotation runs are not rewritten: a model's class list is the order of
the outputs of its weights, and two outputs cannot take one name. They keep the source name in their own
class list, which is what the interface already shows as classes the project no longer has.
"""

from __future__ import annotations

from activelabel.labels.history import label_key, record_renames
from activelabel.labels.model import Label, annotations_lock, load_annotations, save_annotations
from activelabel.workspace.backups import make_backup
from activelabel.workspace.projects import ProjectStore


def _is_image_class(label: Label) -> bool:
    """Whether a label is a class of the whole image (no box, polygon or keypoints, no value).

    Args:
        label: The label.

    Returns:
        True for an image class of a classification project.
    """
    return label.bbox is None and label.polygons is None and label.keypoints is None and label.value is None


def merge_project_classes(
    store: ProjectStore, project_id: int, source: str, target: str
) -> dict[str, object]:
    """Merge ``source`` into ``target``: labels, class list and colors, after a backup.

    Args:
        store: The projects.
        project_id: The project.
        source: The class that goes away.
        target: The class that stays and receives its labels.

    Returns:
        ``{"backup": name of the backup ("" when there was no ground truth), "moved": labels that took the
        target name, "duplicates": image classes dropped because the image had the target already}``.
    """
    project_dir = store.dir(project_id)
    moved = duplicates = 0
    backup = ""
    with annotations_lock(project_dir):
        found = load_annotations(project_dir)
        if found is not None:
            backup = make_backup(project_dir, "classes")
            keys: dict[str, dict[str, str]] = {}
            for image, labels in found.images.items():
                kept: list[Label] = []
                for lb in labels:
                    if lb.label == source:
                        old = label_key(lb)
                        lb.label = target
                        keys.setdefault(image, {})[old] = label_key(lb)
                        moved += 1
                    if (
                        lb.label == target
                        and _is_image_class(lb)
                        and any(
                            k.label == target and _is_image_class(k) and k.score == lb.score for k in kept
                        )
                    ):
                        duplicates += 1
                        continue
                    kept.append(lb)
                found.images[image] = kept
            found.classes = [c for c in found.classes if c != source]
            save_annotations(project_dir, found)
            record_renames(project_dir, keys, {source: target})  # the stamps follow the labels (#4245)
        project = store.get(project_id)
        store.update(
            project_id,
            classes=[c for c in project.classes if c != source],
            class_colors={c: v for c, v in project.class_colors.items() if c != source},
        )
    return {"backup": backup, "moved": moved, "duplicates": duplicates}
