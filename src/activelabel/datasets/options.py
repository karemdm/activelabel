"""The options of a split: what the user asks for, parsed and checked."""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any

from activelabel.core.errors import CodedError, NotFoundError
from activelabel.datasets.group_csv import MAX_FOLDER_LEVEL, check_size, parse_group_csv

PARTS = ("train", "val", "test")
DEFAULT_SPLIT = {"train": 70, "val": 20, "test": 10}
VIDEO_MODES = ("auto", "whole")
#: What else keeps images together (#609): nothing more than videos and near duplicates, the images of one
#: task, the images of one group of the similarity map, of one folder of the upload or of one group of a CSV
#: (#976).
GROUP_MODES = ("none", "task", "cluster", "folder", "csv")
MAX_GAP = 3600.0  # seconds
MAX_SEED = 2**32 - 1  # what numpy's generators accept
MAX_KFOLD = 10  # folds at most
MAX_KFOLD_TEST = 90  # with K-fold, at least 10 % of the images stay for the folds


@dataclass
class DatasetOptions:
    """What the person chose for a version.

    Attributes:
        tasks: ids of the tasks that go in (empty = every task).
        split: percentages ``{"train", "val", "test"}`` (whole numbers, sum 100).
        kfold: None, or K (2..10): K folds of the non-test part (``val`` is then not
            used, but must still be a valid percentage).
        background: include the active images marked as having no objects, as background (never for
            classification and regression).
        seed: seed of the random generator.
        videos: "auto" (a video that is too big to reach the requested proportions is cut into
            segments spread over the parts) or "whole" (a video always stays in one part).
        gap_seconds: least safety gap of a cut video: frames of a train part closer than this to a
            val/test segment of the same video (and val frames that close to a test segment) are left
            out of the version; the gap grows to one frame interval and to the time span of the video's
            near duplicates, up to a tenth of the video, then shrinks so it leaves out at most a tenth of
            the video's frames (0 = keep every frame).
        group_by: "none", "task" (the images of one task stay in one part) or "cluster" (the images of one
            group of the similarity map stay in one part; a video goes with the group of most of its
            frames), "folder" (the images of one folder of their original names stay in one part) or "csv"
            (the images given the same group by a CSV stay in one part). With a group mode videos are never
            cut.
        balance_map: balance the groups of the similarity map across the parts, as the classes are.
        folder_level: with ``folder``, how many folders of the original name make the group (1 = the first).
        group_csv: with ``csv``, image name -> group, as read from the CSV.
        base_version: the number of the version this one starts from (#975): its images keep their part or
            fold and only the new ones are distributed; None = a split from scratch.
        lock_test: with ``base_version``, the test part takes no new image.
    """

    tasks: list[int] = field(default_factory=list)
    split: dict[str, int] = field(default_factory=lambda: dict(DEFAULT_SPLIT))
    kfold: int | None = None
    background: bool = False
    seed: int = 42
    videos: str = "auto"
    gap_seconds: float = 0.5
    group_by: str = "none"
    balance_map: bool = False
    folder_level: int = 1
    group_csv: dict[str, str] = field(default_factory=dict)
    base_version: int | None = None
    lock_test: bool = True

    def as_dict(self) -> dict[str, Any]:
        """JSON-ready form.

        Returns:
            The options as a plain dict (the list and the dict are copies).
        """
        return {
            "tasks": list(self.tasks),
            "split": dict(self.split),
            "kfold": self.kfold,
            "background": self.background,
            "seed": self.seed,
            "videos": self.videos,
            "gap_seconds": self.gap_seconds,
            "group_by": self.group_by,
            "balance_map": self.balance_map,
            "folder_level": self.folder_level,
            "group_csv": dict(self.group_csv),
            "base_version": self.base_version,
            "lock_test": self.lock_test,
        }


def _whole(value: Any, what: str) -> int:
    """Check that a value is a whole number (a ``bool`` is not one).

    Args:
        value: the value to check.
        what: how to call the value in the error message.

    Returns:
        ``value`` itself, as an ``int``.

    Raises:
        CodedError: ``value`` is not an ``int``.
    """
    if isinstance(value, bool) or not isinstance(value, int):
        raise CodedError("not_whole_number", f"{what} must be a whole number.", what=what)
    return value


def _parse_split(data: dict[str, Any], kfold: int | None) -> dict[str, int]:
    """Validate the percentages of the parts.

    Args:
        data: The options given by the person.
        kfold: The number of folds (or ``None``); with folds the percentages need not add up to 100.

    Returns:
        The percentage of each part (a part left out takes its default).

    Raises:
        CodedError: unknown part, not a whole number, outside 0..100, parts left out so that the total is
            not 100, or (without folds) a total that is not 100 or an empty train part.
    """
    given = data.get("split") or {}
    unknown = sorted(set(given) - set(PARTS))
    if unknown:
        raise CodedError("split_unknown_part", f"Unknown part in the split: {unknown[0]}.", part=unknown[0])
    merged = {**DEFAULT_SPLIT, **given}
    split = {k: _whole(merged[k], f"The {k} percentage") for k in PARTS}
    if any(v < 0 or v > 100 for v in split.values()):
        raise CodedError("split_percentage_range", "Percentages must be between 0 and 100.")
    if kfold is not None:
        if split["test"] > MAX_KFOLD_TEST:  # the same limit as the interface (#636)
            raise CodedError(
                "kfold_test_too_big",
                f"With K-fold the test part can take at most {MAX_KFOLD_TEST} %.",
                max=MAX_KFOLD_TEST,
            )
        return split
    if sum(split.values()) != 100:
        left_out = [k for k in PARTS if k not in given]
        if given and left_out:
            raise CodedError(
                "split_incomplete",
                f"Give the percentage of every part (missing: {', '.join(left_out)}).",
                parts=left_out,
            )
        raise CodedError("split_sum", "The percentages must add up to 100.")
    if split["train"] <= 0:
        raise CodedError("split_train_empty", "The training part needs more than 0%.")
    return split


def _parse_kfold(data: dict[str, Any]) -> int | None:
    """Validate the number of folds.

    Args:
        data: The options given by the person.

    Returns:
        The number of folds, or ``None`` for a plain split.

    Raises:
        CodedError: not a whole number or outside 2..10.
    """
    kfold = data.get("kfold")
    if kfold is None:
        return None
    kfold = _whole(kfold, "K")
    if not 2 <= kfold <= MAX_KFOLD:
        raise CodedError("kfold_range", "K-fold needs between 2 and 10 folds.")
    return kfold


def _parse_seed(data: dict[str, Any]) -> int:
    """Validate the seed of the random generator.

    Args:
        data: The options given by the person.

    Returns:
        The seed.

    Raises:
        CodedError: not a whole number or outside ``0..MAX_SEED``.
    """
    seed = _whole(data.get("seed", 42), "The seed")
    if not 0 <= seed <= MAX_SEED:
        raise CodedError("seed_range", f"The seed must be between 0 and {MAX_SEED}.", max=MAX_SEED)
    return seed


def _parse_gap(data: dict[str, Any]) -> float:
    """Validate the safety gap around the val/test segments of a video.

    Args:
        data: The options given by the person.

    Returns:
        The gap in seconds.

    Raises:
        CodedError: not a finite number or outside ``0..MAX_GAP``.
    """
    gap = data.get("gap_seconds", 0.5)
    if isinstance(gap, bool) or not isinstance(gap, (int, float)) or not math.isfinite(gap):
        raise CodedError("gap_not_number", "The safety gap must be a number of seconds.")
    if not 0 <= gap <= MAX_GAP:
        raise CodedError(
            "gap_range", f"The safety gap must be between 0 and {MAX_GAP:g} seconds.", max=MAX_GAP
        )
    return float(gap)


def _parse_tasks(data: dict[str, Any], existing_tasks: list[int]) -> list[int]:
    """Validate the chosen tasks.

    Args:
        data: The options given by the person.
        existing_tasks: Ids of the tasks the project has.

    Returns:
        The task ids without repeats, in the order given.

    Raises:
        CodedError: not a list, an id that is not a whole number, or a task that does not exist.
    """
    tasks = data.get("tasks") or []
    if not isinstance(tasks, list):
        raise CodedError("tasks_not_list", "Tasks must be a list of task ids.")
    tasks = [_whole(t, "A task id") for t in tasks]
    missing = [t for t in tasks if t not in existing_tasks]
    if missing:
        raise NotFoundError("task_not_found", f"Task {missing[0]} does not exist.", task=missing[0])
    return list(dict.fromkeys(tasks))


def _parse_grouping(data: dict[str, Any]) -> tuple[str, bool]:
    """Validate what keeps images together and whether the groups of the map are balanced.

    Args:
        data: The options given by the person.

    Returns:
        ``(group_by, balance_map)``.

    Raises:
        CodedError: an unknown group mode, ``balance_map`` not a boolean, or both the map groups kept
            together and balanced across the parts (they contradict each other).
    """
    group_by = data.get("group_by", "none")
    if group_by not in GROUP_MODES:
        raise CodedError("group_by_mode", 'Group by must be "none", "task", "cluster", "folder" or "csv".')
    balance_map = data.get("balance_map", False)
    if not isinstance(balance_map, bool):
        raise CodedError("balance_map_not_bool", "Balance the map groups must be true or false.")
    if balance_map and group_by == "cluster":
        raise CodedError(
            "balance_map_with_cluster",
            "The groups of the map cannot stay in one part and be spread over the parts at once.",
        )
    return group_by, balance_map


def summary_options(options: dict[str, Any]) -> dict[str, Any]:
    """The options as the API returns them: the pairs of a CSV of groups (up to 200 000) are only counted.

    A new version that starts from a saved one sends ``group_csv_version`` instead of the pairs (#1775).

    Args:
        options: the options of a version or of a preview (see :meth:`DatasetOptions.as_dict`).

    Returns:
        The options without ``group_csv``, with ``group_csv_images`` when the version has one.
    """
    out = {k: v for k, v in options.items() if k != "group_csv"}
    if options.get("group_csv"):
        out["group_csv_images"] = len(options["group_csv"])
    return out


def _parse_named_groups(data: dict[str, Any], group_by: str) -> tuple[int, dict[str, str]]:
    """Validate the folder level and the CSV of the groups the person defines (#976).

    Args:
        data: The options given by the person (``group_csv`` is the text of the CSV, or the pairs of a saved
            version).
        group_by: The validated group mode.

    Returns:
        ``(folder_level, group_csv)``; the CSV is kept only with the ``csv`` mode.

    Raises:
        CodedError: a folder level that is not a whole number in ``1..MAX_FOLDER_LEVEL``, a CSV missing with
            the ``csv`` mode, or a CSV that cannot be read or has too many rows (see :func:`parse_group_csv`).
    """
    level = _whole(data.get("folder_level", 1), "The folder level")
    if not 1 <= level <= MAX_FOLDER_LEVEL:
        raise CodedError(
            "folder_level_range",
            f"The folder level must be between 1 and {MAX_FOLDER_LEVEL}.",
            max=MAX_FOLDER_LEVEL,
        )
    if group_by != "csv":
        return level, {}
    given = data.get("group_csv") or ""
    if isinstance(given, dict):
        pairs = {str(k): str(v) for k, v in given.items() if str(k).strip() and str(v).strip()}
        if pairs:
            check_size(pairs)
            return level, pairs
        given = ""
    if not isinstance(given, str) or not given.strip():
        raise CodedError("group_csv_required", "Send a CSV with the group of each image.")
    return level, parse_group_csv(given)


def _parse_base(data: dict[str, Any]) -> tuple[int | None, bool]:
    """Validate the version a new one starts from and whether its test part is locked (#975).

    Args:
        data: The options given by the person.

    Returns:
        ``(base_version, lock_test)``.

    Raises:
        CodedError: a version number that is not a whole number above 0, or ``lock_test`` not a boolean.
    """
    number = data.get("base_version")
    if number is not None and _whole(number, "The version to start from") < 1:
        raise CodedError("base_version_range", "The version to start from must be 1 or more.")
    lock_test = data.get("lock_test", True)
    if not isinstance(lock_test, bool):
        raise CodedError("lock_test_not_bool", "Lock the test part must be true or false.")
    return number, lock_test


def parse_options(data: dict[str, Any] | None, existing_tasks: list[int]) -> DatasetOptions:
    """Validate the options given by a person (missing ones take the defaults).

    Args:
        data: The options as sent (``split``, ``kfold``, ``seed``, ``background``, ``videos``,
            ``gap_seconds``, ``tasks``, ``group_by``, ``balance_map``, ``folder_level``, ``group_csv``,
            ``base_version``, ``lock_test``), or ``None``.
        existing_tasks: Ids of the tasks the project has.

    Returns:
        The validated options.

    Raises:
        CodedError: any option invalid (see the ``_parse_*`` helpers), ``background`` not a boolean or
            an unknown ``videos`` mode.
    """
    data = data or {}
    kfold = _parse_kfold(data)
    split = _parse_split(data, kfold)
    seed = _parse_seed(data)
    background = data.get("background", False)
    if not isinstance(background, bool):
        raise CodedError("background_not_bool", "Background must be true or false.")
    videos = data.get("videos", "auto")
    if videos not in VIDEO_MODES:
        raise CodedError("videos_mode", 'Videos must be "auto" or "whole".')
    gap = _parse_gap(data)
    tasks = _parse_tasks(data, existing_tasks)
    group_by, balance_map = _parse_grouping(data)
    level, pairs = _parse_named_groups(data, group_by)
    number, lock_test = _parse_base(data)
    return DatasetOptions(
        tasks,
        split,
        kfold,
        background,
        seed,
        videos,
        gap,
        group_by,
        balance_map,
        level,
        pairs,
        number,
        lock_test,
    )
