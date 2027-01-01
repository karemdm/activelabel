"""Project endpoints: list, create, read, change and delete (see docs/DESIGN.md)."""

from __future__ import annotations

from functools import partial
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Query
from pydantic import Field

from activelabel.annotations.project_changes import DecisionRequired, change_project
from activelabel.core.errors import CodedError
from activelabel.core.storage import DamagedFile
from activelabel.core.textcheck import message_of
from activelabel.labels.tasks import Task
from activelabel.training.models.store import ModelStore
from activelabel.web.api.workspace.history import forget_runs
from activelabel.web.api.workspace.project_templates import start_source
from activelabel.web.core.api_common import QUERY_ONLY_KNOWN, STATE, Body, OffsetQuery, project_files_free
from activelabel.web.core.delete_impact import busy_activity, delete_impact
from activelabel.web.core.errors import ApiError, bad_request, coded_error
from activelabel.web.core.export_jobs import drop_project_zips
from activelabel.web.core.project_list import MAX_PAGE, Sort, ordered, page_of
from activelabel.web.core.project_overview import (
    forget_overview,
    project_overview,
    project_overview_cached,
    save_overviews,
)
from activelabel.web.core.project_progress import project_progress
from activelabel.web.core.state import AppState
from activelabel.workspace.class_merge import merge_project_classes
from activelabel.workspace.projects import (
    Project,
    ProjectNotFound,
    check_class_spelling,
    check_classes,
    check_new_project_needs,
    clean_classes,
    label_code,
    label_word,
)
from activelabel.workspace.renames import rename_project_classes

router = APIRouter(prefix="/api")


# -- bodies -------------------------------------------------------------------
class NewProject(Body):
    """Body of POST /projects."""

    name: str
    description: str = ""
    task: Task
    classes: list[str] = Field(default_factory=list)
    keypoint_names: list[str] = Field(default_factory=list)
    keypoint_flip_pairs: list[list[int]] | None = None
    keypoint_skeleton: list[list[int]] = Field(default_factory=list)
    attributes: list[dict[str, Any]] = Field(default_factory=list)  # see activelabel.labels.attributes (#702)
    segmentation_mode: str | None = None  # instance (default) or semantic, segmentation projects only (#986)
    template: str | None = None  # start from a saved template (#4060): its type, classes, colors and schema
    classes_from: int | None = None  # or from the type, classes, colors and schema of another project


class ProjectChanges(Body):
    """Body of PATCH /projects/{id}; only the given fields change."""

    name: str | None = None
    description: str | None = None
    task: Task | None = None
    classes: list[str] | None = None
    keypoint_names: list[str] | None = None
    keypoint_flip_pairs: list[list[int]] | None = (
        None  # None given explicitly: the pairs are not defined (again)
    )
    keypoint_skeleton: list[list[int]] | None = None
    attributes: list[dict[str, Any]] | None = None
    segmentation_mode: str | None = None  # instance or semantic (#986)
    class_colors: dict[str, str] | None = None  # the color of each class (#1391)
    batch_teaches: bool | None = None  # the labels accepted in a batch train the models too (#4072)
    geometry_limits: dict[str, float | None] | None = None  # the thresholds of the geometry checks (#4079)
    annotations: Literal["convert", "discard"] | None = (
        None  # what to do with the ground truth on a task change
    )
    classes_action: Literal["remove_annotations"] | None = None  # when removed classes are still in use


class ClassRename(Body):
    """Body of POST /projects/{id}/classes/rename."""

    old: str
    new: str


class ClassMerge(Body):
    """Body of POST /projects/{id}/classes/merge."""

    source: str
    target: str


class DeleteProject(Body):
    """Body of DELETE /projects/{id}: the project name, typed again."""

    confirm_name: str = ""


# -- projects -----------------------------------------------------------------
@router.get("/projects", dependencies=[QUERY_ONLY_KNOWN])
def list_projects(  # noqa: PLR0913 - the filters of the list are query parameters
    q: str = "",
    task: str = "",
    sort: Sort = "updated",
    desc: bool | None = None,
    offset: OffsetQuery = 0,
    limit: Annotated[int | None, Query(ge=1, le=MAX_PAGE)] = None,
    brief: bool = False,
    state: AppState = STATE,
) -> Any:
    """The projects: all of them, or a page at a time with the totals the screen needs (#1956).

    Without ``limit`` and ``brief`` every project is listed with its counts, newest first. A project with a
    damaged file is still listed, with ``damaged`` (a readable message) and empty counts, so one bad file does
    not hide the others. With ``limit`` the answer is ``{items, total, all, tasks}``: the page (the classes
    cut to their first ones, with ``class_count``, and ``progress``: see :func:`project_progress`, None for a
    damaged project), the projects that pass ``q`` and ``task``, every project and the projects of each type.
    With ``brief`` every project is only its id, name, description, type and dates: nothing is counted, so it
    answers at once (the project switcher and the search use it).

    Args:
        q: Words that must all be in the name, description, type or ``#id`` of a project.
        task: Only the projects of this type of task.
        sort: ``updated``, ``created``, ``name``, ``images`` (active images) or ``annotated``.
        desc: Largest, latest or last first; by default every order but ``name``.
        offset: Projects left out before the page.
        limit: Projects in the page (at most 200).
        brief: Only the basic fields of every project.
        state: The shared state of the application.

    Returns:
        The list, the page or the brief list, as described.
    """
    readable, damaged = state.store.scan()  # one read of each project.json for both
    projects = {p.id: p for p in readable}
    if brief or limit is not None:
        bases = [p.as_dict() for p in projects.values()] + [
            _stand_in(i) for i in damaged if i not in projects
        ]
    if brief:
        return [{k: b.get(k) for k in BRIEF_FIELDS} for b in ordered(bases, "updated", True, lambda _b: 0)]
    if limit is not None:
        overview = partial(_overview_of, projects, damaged)
        descending = sort != "name" if desc is None else desc
        page = page_of(
            state,
            bases,
            overview,
            query=q,
            task=task,
            sort=sort,
            descending=descending,
            offset=offset,
            limit=limit,
        )
        for item in page[
            "items"
        ]:  # what the row shows of the last steps, so it reads nothing of its own (#2583)
            item["progress"] = (
                project_progress(state.store.dir(item["id"])) if item["id"] in projects else None
            )
        save_overviews(state, [*projects, *damaged])
        return page
    items = [_safe_overview(state, p) for p in projects.values()]
    items += [_damaged_overview(i, message) for i, message in damaged.items()]
    save_overviews(state, [*projects, *damaged])  # read after the next start, not made again (#3242)
    return sorted(items, key=lambda item: item["id"], reverse=True)


#: What the brief list of projects says of each one.
BRIEF_FIELDS = ("id", "name", "description", "task", "created", "updated")


def _stand_in(project_id: int) -> dict[str, Any]:
    """The fields of a project that cannot be read, as :func:`_damaged_overview` writes them.

    Args:
        project_id: Id of the project.

    Returns:
        The stand-in project.
    """
    return _damaged_overview(project_id, "")


def _overview_of(
    projects: dict[int, Project], damaged: dict[int, str], state: AppState, base: dict[str, Any]
) -> dict[str, Any]:
    """The overview of the project a list entry stands for.

    Args:
        projects: The readable projects, by id.
        damaged: The readable messages of the projects that cannot be read, by id.
        state: The shared state of the application.
        base: The list entry.

    Returns:
        The overview, or the stand-in with ``damaged`` set.
    """
    project = projects.get(base["id"])
    if project is None:
        return _damaged_overview(base["id"], damaged.get(base["id"], ""))
    return _safe_overview(state, project)


def _damaged_overview(project_id: int, message: str, project: Project | None = None) -> dict[str, Any]:
    """Stand-in for a project that cannot be read: right shape, empty counts, ``damaged`` set.

    Args:
        project_id: Id of the project.
        message: The readable message about the damaged file.
        project: The project, when it could still be read.

    Returns:
        A project overview with empty counts and ``damaged`` set.
    """
    base = (
        project.as_dict()
        if project
        else {
            "id": project_id,
            "name": f"Project {project_id}",
            "description": "",
            "task": Task.CLASSIFICATION.value,
            "classes": [],
            "created": "",
            "updated": "",
        }
    )
    counts = dict.fromkeys(
        (
            "images",
            "active",
            "excluded",
            "annotated",
            "preannotated",
            "labels",
            "with_issues",
            "analyzed",
            "tasks",
        ),
        0,
    )
    steps = {"images": "empty", "annotations": "none", "curation": "not_analyzed"}
    damaged: dict[str, Any] = {
        "origin": None,
        "notes_everywhere": [],
        "counts": counts,
        "steps": steps,
        "damaged": message,
    }
    return {**base, **damaged}


def _safe_overview(state: AppState, project: Project) -> dict[str, Any]:
    """The overview of a project, even when one of its files is damaged (kept until a file changes).

    Args:
        state: The shared state of the application.
        project: The project.

    Returns:
        The overview, or a stand-in with ``damaged`` set when a file of the project cannot be read.
    """
    try:
        return project_overview_cached(state, project)
    except DamagedFile as exc:
        return _damaged_overview(project.id, str(exc), project)


@router.post("/projects")
def create_project(body: NewProject, state: AppState = STATE) -> dict[str, Any]:
    """Create a project (the id is automatic).

    Args:
        body: Name, description, task, classes, keypoint schema, label attributes and, for a segmentation
            project, the ``segmentation_mode`` (``instance`` when absent) of the new project. A keypoints
            project needs point names and a regression project needs targets (its classes). With a
            ``template`` or ``classes_from`` (#4060), the type, classes, colors, attributes and schema come
            from it instead, and only the name and the description from the body.
        state: The shared state of the application.

    Returns:
        The project (see :func:`project_overview`).
    """
    source = start_source(state, body.template, body.classes_from)
    fields = source if source is not None else body.model_dump()
    task = Task(fields["task"])
    classes, points = list(fields["classes"]), list(fields["keypoint_names"])
    try:
        check_class_spelling(classes, task=task)
        check_new_project_needs(task, classes, points)
        project = state.store.create(
            body.name,
            body.description,
            task,
            classes,
            points,
            fields["keypoint_flip_pairs"],
            fields["keypoint_skeleton"],
            fields["attributes"],
            fields["segmentation_mode"],
        )
        if source is not None and source.get("class_colors"):  # the same colors as the template (#4060)
            project = state.store.update(project.id, class_colors=source["class_colors"])
    except DamagedFile:
        raise  # a damaged file is not the caller's mistake: answered by the error handler
    except ValueError as exc:
        raise bad_request(exc) from exc
    return project_overview(state, project)


@router.get("/project-types")
def project_types() -> dict[str, Any]:
    """Every task a project can have with what it supports, for the screens without a project yet (#1915).

    Returns:
        ``types``: one entry per task, in display order, with its ``task`` and ``capabilities``.
    """
    return {"types": [{"task": task.value, "capabilities": task.capabilities.as_dict()} for task in Task]}


@router.get("/projects/{project_id}")
def get_project(project_id: int, state: AppState = STATE) -> dict[str, Any]:
    """One project with counts and step status.

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        The project (see :func:`project_overview`).
    """
    return project_overview_cached(state, state.project(project_id))  # made again only on change (#2142)


@router.patch("/projects/{project_id}")
def update_project(project_id: int, body: ProjectChanges, state: AppState = STATE) -> dict[str, Any]:
    """Change name, description, task, classes, keypoint schema (names, pairs, skeleton) or label attributes.

    Changing the task of a project whose ground truth is of another task needs ``annotations``:
    ``convert`` (when possible) or ``discard`` (a backup copy is kept). Without it the answer is
    HTTP 409 with ``detail`` describing the options, and nothing changes.

    Removing classes that the ground truth still uses needs ``classes_action: "remove_annotations"``
    (a backup copy is kept); otherwise HTTP 409 ``classes_in_use``. Adding or reordering classes never
    needs a decision. The task decision is checked first; the class names are validated before both
    (``class_name_too_long``, ``class_name_invalid``, ``too_many_classes``).

    ``segmentation_mode`` (``instance`` or ``semantic``) changes how a segmentation project trains: to
    ``semantic`` is refused (HTTP 409 ``segmentation_mode_has_instance_models``) while the project has
    instance models; to ``instance`` is allowed and the answer has ``warnings`` with
    ``segmentation_mode_overlap`` (regions that touch become separate objects only after they are redrawn).

    The change waits for no running job (HTTP 409). Changing the task or the classes also waits for
    training, ONNX export and pre-annotation of the project (HTTP 409 ``busy_training``): they read both.
    It holds the annotations lock from reading
    ``annotations.json`` to writing it (backup included), so no other writer is lost.

    Args:
        project_id: Id of the project.
        body: The fields to change (name, description, task, classes, keypoint schema, label attributes and
            what to do with the annotations).
        state: The shared state of the application.

    Returns:
        The project (see :func:`project_overview`).
    """
    project = state.project(project_id)
    if body.classes is not None:
        try:
            task = body.task if body.task is not None else project.task
            check_class_spelling(body.classes, project.classes, task)
            check_classes(
                body.classes, task
            )  # the names are valid before the annotations that use them are asked about
        except ValueError as exc:
            raise bad_request(exc) from exc
    changes_labels = (
        (body.task is not None and body.task is not project.task)
        or (body.classes is not None and clean_classes(body.classes) != project.classes)
        or _mode_changes(project, body)
    )
    with state.idle(
        project_id, training=changes_labels
    ):  # a run or pre-annotation reads the type and classes
        _check_mode_change(state, project, body)
        return _update_project_locked(project_id, body, state)


def _mode_changes(project: Project, body: ProjectChanges) -> bool:
    """Whether a change asks for another segmentation mode than the project has.

    Args:
        project: The project as it is.
        body: The changes asked for.

    Returns:
        ``True`` when ``segmentation_mode`` is given and differs from the project's mode.
    """
    return bool(body.segmentation_mode) and body.segmentation_mode != project.effective_segmentation_mode()


def _check_mode_change(state: AppState, project: Project, body: ProjectChanges) -> None:
    """Refuse the change of a segmentation project to the semantic mode while it has instance models.

    A semantic project cannot train or use instance models, so they would be left without a project
    that can retrain them. The way out is to delete those models first.

    Args:
        state: The shared state of the application.
        project: The project as it is.
        body: The changes asked for.

    Raises:
        ApiError: 409 ``segmentation_mode_has_instance_models`` (params ``count``).
    """
    if body.segmentation_mode != "semantic" or project.effective_segmentation_mode() != "instance":
        return
    models = [m for m in ModelStore(state.store.dir(project.id)).list() if m.get("task_kind") == "instance"]
    if models:
        raise ApiError(
            409,
            "segmentation_mode_has_instance_models",
            f"This project has {len(models)} instance models: delete them before changing to semantic.",
            count=len(models),
            models=[m["number"] for m in models],
        )


def _decision_error(exc: CodedError) -> ApiError:
    """The API error of a refused change: 409 when a decision is missing, else 400.

    Args:
        exc: The error of :func:`~activelabel.annotations.project_changes.change_project`.

    Returns:
        The API error, with the code and params of ``exc``.
    """
    if isinstance(exc, DecisionRequired):
        return ApiError(409, exc.code, message_of(exc), **exc.params)
    return coded_error(exc)


def _update_project_locked(project_id: int, body: ProjectChanges, state: AppState) -> dict[str, Any]:
    """Change a project through the domain and describe the result (see :func:`update_project`).

    Args:
        project_id: Id of the project.
        body: The fields to change.
        state: The shared state of the application.

    Returns:
        The project (see :func:`project_overview`).
    """
    changes = body.model_dump(exclude_none=True, exclude={"annotations", "classes_action"})
    if "keypoint_flip_pairs" in body.model_fields_set:  # null is a value here: the pairs are not defined
        changes["keypoint_flip_pairs"] = body.keypoint_flip_pairs
    try:
        change = change_project(
            state.store,
            project_id,
            changes,
            task=body.task,
            classes=body.classes,
            annotations=body.annotations,
            classes_action=body.classes_action,
        )
    except CodedError as exc:
        raise _decision_error(exc) from exc
    except ValueError as exc:
        raise bad_request(exc) from exc
    overview = project_overview(state, change.project)
    if change.mode_to_instance:
        overview["warnings"] = [{"code": "segmentation_mode_overlap", "params": {}}]
    if change.annotations_result is not None:
        overview["annotations_result"] = change.annotations_result
    if change.classes_result is not None:
        overview["classes_result"] = change.classes_result
    return overview


@router.post("/projects/{project_id}/classes/rename")
def rename_class(project_id: int, body: ClassRename, state: AppState = STATE) -> dict[str, Any]:
    """Rename one class everywhere: the project, its labels, color, saved models and runs (#1391).

    A backup of the annotations is kept. It waits for running jobs and for training (HTTP 409).

    Args:
        project_id: Id of the project.
        body: The class and its new name.
        state: The shared state of the application.

    Returns:
        The project (see :func:`project_overview`).

    Raises:
        ApiError: 404 ``class_not_found``; 409 ``class_exists`` (another class has the name, apart from
            its letter case); 400 for a bad name.
    """
    new = body.new.strip()
    with state.jobs.admission(
        project_id
    ):  # checked and renamed as one step: two renames cannot take one name
        _check_rename(state.project(project_id), body.old, new)
        if new != body.old:
            with state.idle(project_id, training=True):
                rename_project_classes(state.store, project_id, [{"from": body.old, "to": new}])
    return project_overview(state, state.project(project_id))


def _check_rename(project: Project, old: str, new: str) -> None:
    """Refuse a class rename that cannot be done.

    Args:
        project: The project as it is now.
        old: The class to rename.
        new: Its new name, stripped.

    Raises:
        ApiError: 404 ``class_not_found``; 409 ``class_exists``; 400 ``class_name_empty`` or a bad name.
    """
    word = label_word(project.task)
    if old not in project.classes:
        raise ApiError(
            404,
            label_code("class_not_found", project.task),
            f"The {word} '{old[:30]}' does not exist.",
            name=old[:30],
        )
    try:
        check_classes([new], project.task)
        check_class_spelling([new], project.classes, project.task)
    except ValueError as exc:
        raise bad_request(exc) from exc
    if not new:
        raise ApiError(400, label_code("class_name_empty", project.task), f"Give the {word} a name.")
    taken = [c for c in project.classes if c != old and c.lower() == new.lower()]
    if taken:
        raise ApiError(
            409,
            label_code("class_exists", project.task),
            f"A {word} named '{taken[0][:30]}' already exists.",
            name=taken[0][:30],
        )


@router.post("/projects/{project_id}/classes/merge")
def merge_classes(project_id: int, body: ClassMerge, state: AppState = STATE) -> dict[str, Any]:
    """Merge one class into another: its labels take the target name, the source class goes (#1504).

    A backup of the annotations is kept; an image that ends up with the target as image class twice keeps one.
    Saved models and runs are not rewritten (see :mod:`activelabel.workspace.class_merge`). It waits for
    running jobs and for training (HTTP 409).

    Args:
        project_id: Id of the project.
        body: The class that goes away and the class that receives its labels.
        state: The shared state of the application.

    Returns:
        The project (see :func:`project_overview`) with ``merge``: ``{backup, moved, duplicates}``.

    Raises:
        ApiError: 404 ``class_not_found``; 400 ``class_merge_same`` when both are the same class.
    """
    with state.idle(project_id, training=True):  # checked and merged as one step (two merges at once)
        project = state.project(project_id)
        for name in (body.source, body.target):
            if name not in project.classes:
                raise ApiError(
                    404, "class_not_found", f"The class '{name[:30]}' does not exist.", name=name[:30]
                )
        if body.source == body.target:
            raise ApiError(400, "class_merge_same", "Choose another class to merge with.")
        result = merge_project_classes(state.store, project_id, body.source, body.target)
        return {**project_overview(state, state.project(project_id)), "merge": result}


@router.get("/projects/{project_id}/delete-impact")
def project_delete_impact(project_id: int, state: AppState = STATE) -> dict[str, Any]:
    """What deleting the project takes with it, and the activity that would refuse it (#1826).

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        The counts, the disk and ``busy``: see :func:`activelabel.web.core.delete_impact.delete_impact`.
    """
    return delete_impact(state, state.project(project_id))


@router.get("/projects/{project_id}/busy")
def project_busy(project_id: int, state: AppState = STATE) -> dict[str, Any]:
    """The activity that would refuse deleting a task or images (cheaper than the delete impact).

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        ``{busy}``: ``{kind}`` of the first queued or running activity, or None when the project is idle.
    """
    state.project(project_id)
    return {"busy": busy_activity(state, project_id)}


@router.delete("/projects/{project_id}")
def delete_project(
    project_id: int, body: DeleteProject | None = None, state: AppState = STATE
) -> dict[str, Any]:
    """Move a project to the trash, whole, and drop the zips of its exports. The name must be typed again.

    Nothing is removed from disk or from FiftyOne: ``POST /api/trash/{trash}/restore`` puts the project back
    as it was, ``DELETE /api/trash/{trash}`` deletes it for good (#1911).

    Args:
        project_id: Id of the project.
        body: The project name, typed again to confirm.
        state: The shared state of the application.

    Returns:
        ``{deleted: project_id, trash}``: ``trash`` names the copy in the trash (for Undo).

    Raises:
        ApiError: 404 ``project_not_found`` first, also when another request deleted the project meanwhile
            (a double click, two tabs: #989); 400 ``confirm_required`` without the name (also without a
            body); 400 ``name_mismatch``; 409 ``busy``;
            409 ``project_file_in_use`` (another program keeps a file open: nothing moved).
    """
    project = state.project(project_id)  # 404 before 400: an unknown project needs no confirmation
    if body is None or not body.confirm_name.strip():
        raise ApiError(400, "confirm_required", "Type the name of the project to confirm its deletion.")
    if body.confirm_name.strip() != project.name:
        raise ApiError(400, "name_mismatch", "The name does not match; nothing was deleted.")
    project_dir = state.store.dir(project_id)
    with state.idle(project_id, training=True):
        try:
            with project_files_free():
                copy = state.store.move_to_deleted(project_id)
        except ProjectNotFound:  # another request deleted it after the check above
            state.project(project_id)  # raises the same 404 as an unknown project
            raise
        drop_project_zips(state, project_id)  # its exports cannot be downloaded again (#1828)
    forget_overview(project_dir)  # what was kept in memory for the folder (a restore reads it again)
    forget_runs(project_dir)
    return {"deleted": project_id, "trash": copy.name}
