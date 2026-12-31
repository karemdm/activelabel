"""Which images a model can be evaluated on: never the ones it learned from (#1827).

A model is evaluated by default on the version it was trained on, also when that version was deleted (its
parts are kept in ``datasets/deleted/``, see :meth:`DatasetStore.read_kept`). On any other version the images
of its own training and validation parts are left out. A model whose version was deleted before the parts
were kept cannot be evaluated: nothing tells which images it saw.
"""

from __future__ import annotations

from typing import Any

from activelabel.core.errors import ConflictError
from activelabel.datasets.store import DatasetNotFound, DatasetStore
from activelabel.workspace.tasks_store import ImageTask


def own_version(datasets: DatasetStore, card: dict[str, Any]) -> int | None:
    """The version a model was trained on, when its parts are known (also when it was deleted).

    Args:
        datasets: The versions of the project.
        card: The card of the saved model.

    Returns:
        The version number; None for a model with no version in this project (public or imported).

    Raises:
        CodedError: ``evaluation_version_deleted`` when the version was deleted before its parts were kept.
    """
    trained = card.get("dataset")
    if not isinstance(trained, int):
        return None
    try:
        datasets.read_kept(trained)
    except DatasetNotFound:
        raise ConflictError(
            "evaluation_version_deleted",
            f"The data split version {trained} this model learned from was deleted, and with it the list of "
            "the images it saw: no part can be checked against them. Train the model again on an existing "
            "version to evaluate it.",
            version=trained,
        ) from None
    return trained


def learned_ids(datasets: DatasetStore, card: dict[str, Any]) -> set[str]:
    """The images a model may have learned from: every image of its version but those of the test part.

    Args:
        datasets: The versions of the project.
        card: The card of the saved model.

    Returns:
        The image ids; empty for a model with no version in this project.

    Raises:
        CodedError: ``evaluation_version_deleted`` (see :func:`own_version`).
    """
    trained = own_version(datasets, card)
    if trained is None:
        return set()
    return set(datasets.kept_image_ids(trained)) - set(datasets.kept_image_ids(trained, "test"))


def part_ids(
    datasets: DatasetStore, card: dict[str, Any], version: int, part: str, fold: int | None
) -> tuple[list[str], int]:
    """The images of a part a model is evaluated on, without the ones it learned from.

    Args:
        datasets: The versions of the project.
        card: The card of the saved model.
        version: The version to evaluate on (its own one may be deleted).
        part: ``train``, ``val`` or ``test``.
        fold: The fold of a K-fold version, or None.

    Returns:
        ``(image ids, how many were left out because the model learned from them)``.

    Raises:
        DatasetNotFound: the version does not exist (and is not the model's own deleted one).
        CodedError: ``evaluation_version_deleted`` (see :func:`own_version`); ``evaluation_all_learned`` when
            the model learned from every image of the part; a part or fold that does not fit the version.
    """
    trained = own_version(datasets, card)
    if version == trained:
        return datasets.kept_image_ids(version, part, fold), 0
    ids = datasets.image_ids(version, part, fold)
    learned = learned_ids(datasets, card)
    kept = [i for i in ids if i not in learned]
    if ids and not kept:
        raise ConflictError(
            "evaluation_all_learned",
            f"This model learned from every image of this part of version {version}: choose a part with new "
            "images.",
            version=version,
            part=part,
        )
    return kept, len(ids) - len(kept)


def task_ids(datasets: DatasetStore, card: dict[str, Any], task: ImageTask) -> tuple[list[str], int]:
    """The images of a task a model is evaluated on, without the ones it learned from (#4204).

    Args:
        datasets: The versions of the project.
        card: The card of the saved model.
        task: The task.

    Returns:
        ``(image ids, how many were left out because the model learned from them)``.

    Raises:
        CodedError: ``evaluation_version_deleted`` (see :func:`own_version`); ``evaluation_task_all_learned``
            when the model learned from every image of the task.
    """
    learned = learned_ids(datasets, card)
    kept = [i for i in task.images if i not in learned]
    if task.images and not kept:
        raise ConflictError(
            "evaluation_task_all_learned",
            f"This model learned from every image of the task {task.name}: choose a task with new images.",
            task=task.name,
        )
    return kept, len(task.images) - len(kept)
