"""The saved views of a project dataset and the samples shown in the App."""

from __future__ import annotations

import re
from typing import Any

from activelabel.core.optional import F, fo, to_slug
from activelabel.fiftyone_bridge import sessions
from activelabel.fiftyone_bridge.edits import EXCLUDED_TAG, _write_project_labels, is_edited
from activelabel.fiftyone_bridge.fields import fields_of
from activelabel.images.curation_record import ISSUES, NEAR_DUPLICATE
from activelabel.images.manifest import EXCLUDED, Manifest
from activelabel.images.video import VideoStore
from activelabel.labels.model import Label
from activelabel.labels.tasks import Task
from activelabel.workspace.tasks_store import ImageTask, jobs

VIEW_ALL_ISSUES = "curation - quality issues"
VIEW_EXCLUDED = "curation - excluded"
VIEW_DUPLICATES = "curation - near duplicates"
TASK_VIEW_PREFIX = "task-"  # saved view of a task: ``task-<id>`` (stable; the name is its description)


def show_project_labels(dataset: fo.Dataset, image_id: str, task: Task, labels: list[Label]) -> bool:
    """Write the project labels of one image into its sample (they were edited in ActiveLabel).

    A sample that holds edits made in FiftyOne and not brought back yet (:func:`is_edited`) is left as it
    is: those edits and the project's are then both seen by the next comparison of an edit session.

    Args:
        dataset: the project's dataset.
        image_id: the image edited.
        task: task of the project.
        labels: the labels of the image in the project now.

    Returns:
        Whether the sample was rewritten (False also when the image has no sample).
    """
    found = list(dataset.match(F("image_id") == image_id).limit(1))
    sample = found[0] if found else None
    fields = fields_of(dataset)
    if sample is None or is_edited(sample, task, fields):
        return False
    _write_project_labels(sample, task, labels, fields)
    sample.save()
    return True


def _placement(project_dir: Any, tasks: list[ImageTask]) -> dict[str, dict[str, Any]]:
    """Task, job, position and video name of every image that is in a task.

    Args:
        project_dir: the project folder (to read the video names).
        tasks: the tasks of the project.

    Returns:
        ``{image_id: {task, task_name, job, position, video_name}}``.
    """
    try:
        names = {v.id: v.name for v in VideoStore(project_dir).list()}
    except Exception:  # noqa: BLE001 - no video store: the names stay empty
        names = {}
    out: dict[str, dict[str, Any]] = {}
    for task in tasks:
        job_of = {i: j.n for j in jobs(task) for i in j.image_ids}
        for position, image_id in enumerate(task.images, 1):
            out[image_id] = {
                "task": task.id,
                "task_name": task.name,
                "job": job_of.get(image_id),
                "position": position,
                "video_name": names.get(str((task.source or {}).get("video", ""))),
            }
    return out


def task_view_name(task_id: int) -> str:
    """Saved view name of a task (based on the id, so a rename does not change the URL).

    Args:
        task_id: id of the task.

    Returns:
        ``task-<id>``.
    """
    return f"{TASK_VIEW_PREFIX}{task_id}"


def task_view(dataset: fo.Dataset, task_id: int, job: int | None = None, *, video: bool | None = None) -> Any:
    """View of a task (or one of its jobs), in task order; frames of a video task grouped by video.

    Args:
        dataset: the project's dataset.
        task_id: id of the task.
        job: job number to keep only that job, or None for the whole task.
        video: whether the task is made from video; by default it is detected from the samples.

    Returns:
        The view.
    """
    view = dataset.match(F("task") == task_id)
    if job is not None:
        view = view.match(F("job") == job)
    if video is None:
        video = len(view.match(F("video") != None)) > 0  # noqa: E711
    if video:
        return view.group_by("video", order_by="frame_number")
    return view.sort_by("position")


def _save_views(dataset: fo.Dataset, tasks: list[ImageTask]) -> None:
    """Save the curation views and one view per task, and delete the views of deleted tasks.

    Args:
        dataset: the project's dataset.
        tasks: the tasks of the project.
    """
    views: dict[str, fo.DatasetView] = {
        VIEW_ALL_ISSUES: dataset.match(F("quality_issues").length() > 0),
        VIEW_EXCLUDED: dataset.match_tags(EXCLUDED_TAG),
        VIEW_DUPLICATES: dataset.match(F("duplicate_group") != None).sort_by("duplicate_group"),  # noqa: E711
    }
    for issue in ISSUES:
        if issue != NEAR_DUPLICATE:
            views[f"curation - {issue.replace('_', ' ')}"] = dataset.match(
                F("quality_issues").contains(issue)
            )
    for name, view in views.items():
        dataset.save_view(name, view, overwrite=True)
    wanted: set[str] = set()
    for task in tasks:
        name = task_view_name(task.id)
        wanted.add(name)
        view = task_view(dataset, task.id, video=bool((task.source or {}).get("video")))
        dataset.save_view(name, view, description=f"Task: {task.name}", overwrite=True)
    for old in dataset.list_saved_views():
        if old.startswith(TASK_VIEW_PREFIX) and old not in wanted:  # task deleted
            dataset.delete_saved_view(old)


def open_session_images(project_dir: Any) -> set[str]:
    """Images of open FiftyOne annotation sessions: an edited ``ground_truth`` of theirs is left as it is.

    Args:
        project_dir: the project folder.

    Returns:
        The image ids.
    """
    return sessions.protected_images(project_dir)


def _no_report(done: int, total: int) -> None:
    """Progress reporter that ignores what it is told (no one is watching).

    Args:
        done: items handled so far.
        total: items in all.
    """


def resolve_view(dataset: fo.Dataset, requested: str | None) -> str | None:
    """Saved view to open for a request.

    Accepts a saved view name, an issue name (``blurry``, ``near_duplicate``, with or without the
    ``curation - `` prefix) or None. Unknown names fall back to the view of all issues.

    Args:
        dataset: the project's dataset.
        requested: the name asked for, or None.

    Returns:
        The saved view name, or None when nothing was requested or no fallback view exists.
    """
    if not requested:
        return None
    saved = set(dataset.list_saved_views())
    if re.fullmatch(rf"{TASK_VIEW_PREFIX}\d+", requested) and requested in saved:
        return requested
    if requested in saved:
        return requested
    issue = requested.removeprefix("curation - ").strip()
    candidates = [VIEW_DUPLICATES] if issue == NEAR_DUPLICATE else [f"curation - {issue.replace('_', ' ')}"]
    for name in candidates:
        if name in saved:
            return name
    return VIEW_ALL_ISSUES if VIEW_ALL_ISSUES in saved else None


def _slug(dataset: fo.Dataset, view: str) -> str:
    """URL slug of a saved view (FiftyOne's own slug of its name when it is not listed).

    Args:
        dataset: the project's dataset.
        view: name of the saved view.

    Returns:
        The slug.
    """
    for info in dataset.list_saved_views(info=True):
        data = info if isinstance(info, dict) else info.to_dict()
        if data.get("name") == view and data.get("slug"):
            return str(data["slug"])
    return str(to_slug(view))


def pull_exclusions(dataset: fo.Dataset, manifest: Manifest, tag: str = "exclude") -> int:
    """Exclude the images the user tagged in the App, then remove the tag.

    Args:
        dataset: the project's dataset.
        manifest: images of the project.
        tag: the tag marking images to exclude.

    Returns:
        How many images were excluded (images already excluded do not count).
    """
    tagged = dataset.match_tags(tag)
    ids = [i for i in tagged.values("image_id") if i]
    changed = manifest.set_status(ids, EXCLUDED, "tagged in FiftyOne") if ids else 0
    if ids:
        tagged.tag_samples(EXCLUDED_TAG)
        tagged.untag_samples(tag)
    return changed
