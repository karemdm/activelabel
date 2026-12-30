"""HTTP API of pre-annotation: labels from a saved model, to be reviewed (see docs/PREANNOTATE.md)."""

from __future__ import annotations

from contextlib import nullcontext
from pathlib import Path
from typing import Any, NamedTuple

from fastapi import APIRouter, Depends, Query
from pydantic import Field

from activelabel.annotations import review
from activelabel.core.constants import UNFINISHED
from activelabel.core.errors import CodedError
from activelabel.labels.model import load_annotations_readonly
from activelabel.preannotate import marks, resume
from activelabel.preannotate import options as preannotate_options
from activelabel.preannotate import run as preannotate
from activelabel.training.catalog.public_models import get_public, suggested_confidence
from activelabel.training.catalog.registry import get_model
from activelabel.training.environment import devices, weights_cache
from activelabel.training.models.own_models import blocker, effective
from activelabel.training.models.store import ModelStore
from activelabel.web.api.model.run_detail import tail_lines
from activelabel.web.core.api_common import QUERY_ONLY_KNOWN, Body, page_window
from activelabel.web.core.errors import ApiError, bad_request
from activelabel.web.core.image_listing import filtered_ids
from activelabel.web.core.state import AppState, get_state

router = APIRouter(prefix="/api")
STATE = Depends(get_state)
RUNS_SHOWN = 50  # runs of the history returned by default, newest first
MAX_RUNS = 500  # the most runs one call returns


class StartBody(Body):
    """Body of POST /projects/{id}/preannotations."""

    model: int
    task: int | None = None  # None: every task (#1809)
    job: int | None = None  # a job (1-based) of the task; None: the whole task
    images: list[str] | None = None  # the images of a selection (the gallery's) instead of a task
    scope: str = "unlabeled"
    device: str = "auto"
    options: dict[str, Any] | None = None  # inference parameters (see preannotate_options); missing: defaults
    classes: list[str] | None = None  # classes to write; None: every class of the model the project has
    # open-vocabulary model (#625): the texts to look for, per class (a string or a list); None: the saved
    # ones (see preannotate_options.resolve_prompts)
    prompts: dict[str, str | list[str]] | None = None


class SelectionBody(Body):
    """Body of POST /projects/{id}/preannotations/selection: the images of a selection."""

    images: list[str]


class ReviewBody(Body):
    """Body of POST /projects/{id}/preannotations/accept and /reject.

    Attributes:
        task: the task whose pre-annotations are reviewed (every task when omitted).
        images: these images instead of a task (for example one image of the Images screen, or the
            gallery's selection).
        classes: only the pre-annotations of these classes (regression: of these targets); every one when
            omitted.
        job: with ``task``: only this job (the review screen).
        round: only the images of this round of active learning (the review screen).
        model: only the pre-annotations of this model (the review screen; a batch by score).
        min_score: accept only the pre-annotations with a score of at least this one (0 to 1).
        max_score: reject only the pre-annotations with a score under this one (0 to 1).
        dry_run: with a score: only count what would change, write nothing.
    """

    task: int | None = None
    images: list[str] | None = None
    classes: list[str] | None = None
    job: int | None = None
    round: int | None = None
    model: str | None = None
    min_score: float | None = Field(default=None, ge=0, le=1)
    max_score: float | None = Field(default=None, ge=0, le=1)
    dry_run: bool = False


def _why_not(missing: bool, blocker_text: str, kind: str, project_task: Any) -> str:
    """Why a saved model cannot pre-annotate this project (#1809), so the tab can say it instead of hiding it.

    Args:
        missing: The model is not in the catalog of this version.
        blocker_text: What keeps an own model from being used (empty when nothing does).
        kind: The kind of task the model makes.
        project_task: The project's type.

    Returns:
        ``missing``, ``not_ready``, ``kind`` (a kind pre-annotation does not do yet),
        ``mismatch`` (labels the project does not use) or an empty text when the model can run.
    """
    if missing:
        return "missing"
    if blocker_text:
        return "not_ready"
    if kind not in preannotate.KINDS:
        return "kind"
    return "" if preannotate.fits(kind, project_task) else "mismatch"


def _models(state: AppState, project_id: int) -> list[dict[str, Any]]:
    """The models of a project that can pre-annotate.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.

    Returns:
        The models of the project that can pre-annotate, each with its details (an own model that is not
        ready yet, #728, is listed with ``supported`` false and its ``blocker``; an open-vocabulary model,
        #625, has ``open_vocabulary``, the project's classes and the ``prompts`` saved by its last run; a
        public model has ``download_mb`` of weights, ``cached`` when they are kept already, and the
        ``packages`` it needs, #1809); ``why_not`` says why a model cannot run (see :func:`_why_not`).
    """
    project = state.project(project_id)
    project_task = project.task
    workspace = state.settings.workspace
    out = []
    for saved in ModelStore(state.store.dir(project_id)).list():
        own = saved.get("source") == "own"
        card = effective(saved) if own else saved
        public = card.get("source") == "public"
        spec = None if public or own else get_model(card["model"])
        entry = get_public(str(card.get("public") or "")) if public else None
        # a model this version no longer knows (catalog changed): listed, but it cannot run
        missing = entry is None if public else spec is None and not own
        reason = blocker(saved) if own else ""
        kind = card.get("task_kind") or (spec.task_kind if spec else "")
        suggested = suggested_confidence(card)
        why_not = _why_not(missing, reason, kind, project_task)
        out.append(
            {
                "number": card["number"],
                "model": card["model"],
                "label": card.get("label") or (spec.display_name if spec else card["model"]),
                "public": public,
                "download_mb": entry.size_mb if entry else None,
                "packages": list(entry.packages) if entry else [],
                "cached": entry is not None
                and weights_cache.has_model(workspace, weights_cache.public_key(entry.id)),
                "open_vocabulary": bool(card.get("open_vocabulary")),
                "prompts": dict(card.get("prompts") or {}),
                "own": own,
                "blocker": reason,
                "missing": missing,
                "task_kind": kind,
                "current": card.get("current", False),
                "metric": card.get("metric"),
                "classes": preannotate_options.model_classes(card, list(project.classes)),
                "options": preannotate_options.schema(
                    kind,
                    suggested,
                    preannotate_options.trained_tiles(card),
                    bool(card.get("open_vocabulary")),
                ),
                "suggested_threshold": suggested,
                "value": card.get("value"),
                "why_not": why_not,
                "supported": not why_not,
            }
        )
    return out


def _listed(run: dict[str, Any]) -> dict[str, Any]:
    """A run as the list shows it: the images of a selection are said by their number.

    Args:
        run: A stored run.

    Returns:
        The run; one of a selection has ``selection`` (how many images) instead of ``images``; a stopped one
        has ``left``, the images a Resume would still look at (#3560).
    """
    left = resume.left(run)
    if left is not None:
        run = {**run, "left": left}
    if run.get("images") is None:
        return run
    return {**{k: v for k, v in run.items() if k != "images"}, "selection": len(run["images"])}


@router.get("/projects/{project_id}/preannotations", dependencies=[QUERY_ONLY_KNOWN])
def overview(  # noqa: PLR0913 - the paging names of the list are query parameters
    project_id: int,
    runs_only: bool = False,
    limit: int | None = Query(None, ge=1, le=MAX_RUNS),
    offset: int | None = Query(None, ge=0),
    runs: int | None = Query(None, ge=1, le=MAX_RUNS),
    runs_offset: int | None = Query(None, ge=0),
    unreviewed_only: bool = False,
    state: AppState = STATE,
) -> dict[str, Any]:
    """Models that can pre-annotate, tasks with their counts, and the newest runs.

    Args:
        project_id: Id of the project.
        runs_only: Only the runs (#1810: what the tab asks every few seconds while a run goes, without the
            counts of every image of every task).
        limit: The most runs returned, newest first (default 50).
        offset: How many of the newest runs to skip (#3688: the page of the history).
        runs: Older name of ``limit``, still accepted.
        runs_offset: Older name of ``offset``, still accepted.
        unreviewed_only: Only how many images wait for review (#2583: what the Annotate step shows on each
            visit, without every task and job).
        state: The shared state of the application.

    Returns:
        ``{models, tasks, runs, runs_total}`` (with ``runs_only``: ``{runs, runs_total}``; with
        ``unreviewed_only``: ``{unreviewed}``); each model has its
        ``classes`` (``name``, ``in_project``; the targets of a regression model, #712), the ``options`` its
        kind takes (see :func:`activelabel.preannotate.options.schema`) and the confidence its validation
        suggested (``suggested_threshold``, the default confidence; ``None`` without one); ``runs_total`` is
        the number of runs kept.
    """
    state.project(project_id)
    project_dir = state.store.dir(project_id)
    if unreviewed_only:
        return {"unreviewed": sum(task["unreviewed"] for task in preannotate.task_counts(project_dir))}
    every = [_listed(r) for r in preannotate.PreannotationStore(project_dir).list()]
    size, start = page_window(limit, offset, runs, runs_offset, RUNS_SHOWN)
    history = {"runs": every[start : start + size], "runs_total": len(every)}
    if runs_only:
        return history
    return {
        "models": _models(state, project_id),
        "tasks": preannotate.task_counts(project_dir),
        **history,
    }


def _usable_model(state: AppState, project_id: int, number: int) -> tuple[dict[str, Any], dict[str, Any]]:
    """The card and the catalog entry of a saved model, checked to be able to pre-annotate this project.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        number: Number of the model.

    Returns:
        ``(card, info)``: the model's card and its entry of the list of models.

    Raises:
        ApiError: 404 ``model_not_found``, 400 ``model_not_in_catalogue``, ``own_model_not_ready``,
            ``model_kind_mismatch`` or ``preannotation_kind_unsupported``.
    """
    project_dir = state.store.dir(project_id)
    card = ModelStore(project_dir).get(number)
    info = next((m for m in _models(state, project_id) if m["number"] == number), None)
    if info and info["missing"]:
        raise ApiError(
            400,
            "model_not_in_catalogue",
            "This model is not in the catalog of this version of ActiveLabel.",
        )
    if info and info.get("blocker"):
        raise ApiError(
            400,
            "own_model_not_ready",
            "This own model cannot pre-annotate yet: finish its settings and check it.",
            blocker=info.get("blocker"),
        )
    if not info or not info["supported"]:
        kind = card.get("task_kind") or "these"
        if kind in preannotate.KINDS and not preannotate.fits(kind, state.project(project_id).task):
            raise ApiError(
                400,
                "model_kind_mismatch",
                f"This model makes {kind} labels, which this project does not use.",
                kind=kind,
            )
        raise ApiError(
            400,
            "preannotation_kind_unsupported",
            f"Pre-annotation does not support this model ({kind}).",
            kind=kind,
        )
    return card, info


def _resolved(
    state: AppState, project_id: int, body: StartBody, card: dict[str, Any], info: dict[str, Any]
) -> tuple[dict[str, Any], list[str], dict[str, list[str]] | None]:
    """The inference options, the classes to write and the prompts of a pre-annotation, checked.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        body: The request.
        card: The card of the model.
        info: The entry of the model in the list of models.

    Returns:
        ``(options, classes, prompts)``; ``prompts`` is None for a model that takes none.

    Raises:
        ApiError: the refusal of the options, classes or prompts (400).
    """
    given = dict(body.options or {})
    try:
        kind = str(info.get("task_kind") or "")
        trained = preannotate_options.trained_tiles(card)  # a model trained on tiles starts from them (#331)
        options = preannotate_options.resolve(
            kind, given, info.get("suggested_threshold"), trained, bool(info.get("open_vocabulary"))
        )
        points = (effective(card) if card.get("source") == "own" else card).get("num_keypoints")
        schema = state.project(project_id).keypoint_schema()
        preannotate_options.check_tta(kind, options, preannotate_options.flip_pairs(schema, points))
        classes = preannotate_options.resolve_classes(info.get("classes") or [], body.classes)
        texts = card.get("prompts") if body.prompts is None else body.prompts
        prompts = preannotate_options.resolve_prompts(texts, classes) if info.get("open_vocabulary") else None
    except CodedError as error:
        raise bad_request(error) from None
    return options, classes, prompts


def _overlaps(project_dir: Path, run: dict[str, Any], body: StartBody) -> bool:
    """Whether a queued or running pre-annotation already covers images this request would take.

    Args:
        project_dir: Folder of the project.
        run: A stored run.
        body: The request.

    Returns:
        True when the run is going, has the same scope, and its task and job overlap the request's (every
        task overlaps any task; a whole task overlaps each of its jobs); a selection overlaps the runs that
        share an image with it.
    """
    if run["status"] not in UNFINISHED or run["scope"] != body.scope:
        return False
    if body.images is not None or run.get("images") is not None:
        try:
            mine = preannotate.targets(project_dir, body.task, body.scope, body.job, body.images)
            theirs = preannotate.targets(
                project_dir, run["task"], run["scope"], run.get("job"), run.get("images")
            )
        except CodedError:
            return False
        return bool(set(mine) & set(theirs))
    if None in (run["task"], body.task):
        return True
    if run["task"] != body.task:
        return False
    return run.get("job") is None or body.job is None or run.get("job") == body.job


@router.post("/projects/{project_id}/preannotations/selection")
def selection(project_id: int, body: SelectionBody, state: AppState = STATE) -> dict[str, int]:
    """What a pre-annotation of a selection of images (the gallery's) would fill.

    Args:
        project_id: Id of the project.
        body: The selected image ids.
        state: The shared state of the application.

    Returns:
        ``{images, unlabeled, unreviewed}``: the active images in the selection and how many each scope fills.

    Raises:
        ApiError: 400 ``selection_too_large``.
    """
    state.project(project_id)
    try:
        return preannotate.selection_counts(state.store.dir(project_id), body.images)
    except ValueError as error:
        raise bad_request(error) from None


def _refuse_seen(project_dir: Path, images: list[str], sig: str) -> int:
    """Refuse a run whose model already looked at every image of the choice with the same settings.

    Args:
        project_dir: folder of the project.
        images: the images the choice picked.
        sig: the signature of the run (``marks.signature``).

    Returns:
        How many images the run will really look at (the others were already analyzed, #3141).

    Raises:
        ApiError: 400 ``preannotation_already_done`` (the run would skip every image and fail).
    """
    annotations = load_annotations_readonly(project_dir)
    left = marks.remaining(project_dir, images, sig, annotations.images if annotations else {})
    if not left:
        raise ApiError(
            400,
            "preannotation_already_done",
            "This model already looked at every image of this choice with these settings.",
        )
    return len(left)


class _Choice(NamedTuple):
    """What a run would do once checked: where, with which model and settings, on which images."""

    project_dir: Path
    card: dict[str, Any]
    info: dict[str, Any]
    options: dict[str, Any]
    classes: list[str] | None
    prompts: dict[str, Any] | None
    images: list[str]
    left: int = 0


def _choice(state: AppState, project_id: int, body: StartBody) -> _Choice:
    """Resolve and check what a run would do: the model, its settings and the images it would take.

    Args:
        project_id: Id of the project.
        body: The run asked for.
        state: The shared state of the application.

    Returns:
        The folder, the model's card and info, the resolved settings and the images of the run.

    Raises:
        ApiError: 400 when the model, the settings or the choice of images cannot run, or when the
            model already looked at every image with these settings (``preannotation_already_done``).
    """
    project_dir = state.store.dir(project_id)
    card, info = _usable_model(state, project_id, body.model)
    options, classes, prompts = _resolved(state, project_id, body, card, info)
    try:
        images = preannotate.targets(project_dir, body.task, body.scope, body.job, body.images)
    except ValueError as error:
        raise bad_request(error) from None
    if not images:
        raise ApiError(400, "no_images_for_choice", "No image of this task matches this choice.")
    left = _refuse_seen(project_dir, images, marks.signature(body.model, options, classes, prompts))
    return _Choice(project_dir, card, info, options, classes, prompts, images, left)


@router.post("/projects/{project_id}/preannotations/check")
def check(project_id: int, body: StartBody, state: AppState = STATE) -> dict[str, Any]:
    """Say whether a run would be accepted, before the person clicks Start (#2770).

    Args:
        project_id: Id of the project.
        body: The run the form would start.
        state: The shared state of the application.

    Returns:
        ``{already_done, left}``: ``already_done`` is true when the model already looked at every image
        of the choice with these settings; ``left`` is how many images a run would really look at
        (0 when already done), the number the Start button shows (#3141).

    Raises:
        ApiError: The other 400 of :func:`start` that depend on the choice (no images, unusable model
            or settings).
    """
    try:
        choice = _choice(state, project_id, body)
    except ApiError as error:
        if error.code == "preannotation_already_done":
            return {"already_done": True, "left": 0}
        raise
    return {"already_done": False, "left": choice.left}


@router.post("/projects/{project_id}/preannotations")
def start(project_id: int, body: StartBody, state: AppState = STATE) -> dict[str, Any]:
    """Queue a pre-annotation of one task's images with a saved model.

    Args:
        project_id: Id of the project.
        body: The task (none: every task), optionally one of its ``job``, or the ``images`` of a selection
            instead of a task, the model, the device
            (``auto``, ``cpu``, ``cuda:N`` or ``mps``), the ``options``
            (inference parameters) and the
            ``classes`` to write (a test-time augmentation, ``options.tta``, of a keypoint model needs the
            project's left/right pairs: ``tta_needs_flip_pairs``); an open-vocabulary model (#625) also
            takes the ``prompts`` of each class (checked by ``preannotate_options.resolve_prompts``; saved on
            the model's card for its next run).
        state: The shared state of the application.

    Returns:
        The queued pre-annotation run.
    """
    try:
        device = devices.check_here(body.device, state.settings.workspace)
    except devices.DeviceError as error:
        raise bad_request(error) from None
    project_dir, card, info, options, classes, prompts, images, _left = _choice(state, project_id, body)
    with state.starting(project_id):  # a delete or restore waits; nothing is stored on a deleted project
        runs = preannotate.PreannotationStore(project_dir)
        if any(_overlaps(project_dir, r, body) for r in runs.list()):
            raise ApiError(409, "preannotation_running", "These images are already being pre-annotated.")
        if prompts is not None:  # the next run of this model starts from these texts
            ModelStore(project_dir).update(body.model, prompts={**(card.get("prompts") or {}), **prompts})
        task_name = next(
            (t["name"] for t in preannotate.task_counts(project_dir) if t["id"] == body.task), ""
        )  # empty for every task
        run = runs.create(
            model=body.model,
            model_label=info["label"],
            task=body.task,
            job=body.job,
            **({} if body.images is None else {"images": list(dict.fromkeys(body.images))}),
            task_name=task_name,
            scope=body.scope,
            threshold=options.get("confidence"),  # a regression model has none
            options=options,
            classes=classes,
            **({} if prompts is None else {"prompts": prompts}),
            total=len(images),
            device=device,
        )
        state.runner.enqueue_preannotation(project_id, run["number"])
    return _listed(run)


@router.post("/projects/{project_id}/preannotations/{number}/cancel")
def cancel(project_id: int, number: int, state: AppState = STATE) -> dict[str, Any]:
    """Cancel a queued or running pre-annotation (the labels it already made stay, with their counts).

    Args:
        project_id: Id of the project.
        number: Number of the pre-annotation run.
        state: The shared state of the application.

    Returns:
        The pre-annotation run.

    Raises:
        ApiError: 404 ``preannotation_not_found`` for an unknown run; 409 ``preannotation_not_active`` for
            a run that is neither queued nor running (as for a training run).
    """
    state.project(project_id)
    store = preannotate.PreannotationStore(state.store.dir(project_id))
    if store.get(number)["status"] not in UNFINISHED:
        raise ApiError(
            409, "preannotation_not_active", "Only a queued or running pre-annotation can be canceled."
        )
    state.runner.cancel_preannotation(project_id, number)
    return _listed(store.get(number))


@router.post("/projects/{project_id}/preannotations/{number}/pause")
def pause(project_id: int, number: int, state: AppState = STATE) -> dict[str, Any]:
    """Pause a running pre-annotation (#3435): it stops now and keeps what it wrote; Resume goes on.

    Args:
        project_id: Id of the project.
        number: Number of the pre-annotation run.
        state: The shared state of the application.

    Returns:
        The pre-annotation run (``cancelled`` with ``paused`` once its process stopped).
    """
    state.project(project_id)
    store = preannotate.PreannotationStore(state.store.dir(project_id))
    state.runner.pause_preannotation(project_id, number)
    return _listed(store.get(number))


@router.post("/projects/{project_id}/preannotations/{number}/resume")
def resume_run(project_id: int, number: int, state: AppState = STATE) -> dict[str, Any]:
    """Resume a canceled or interrupted pre-annotation: the same run goes on with the images left.

    Args:
        project_id: Id of the project.
        number: Number of the pre-annotation run.
        state: The shared state of the application.

    Returns:
        The run, queued again (the suggestions it already wrote stay, and its counts go on adding up).

    Raises:
        ApiError: 409 ``preannotation_not_resumable`` for a run that is not canceled or failed; 404
            ``model_not_found`` or ``task_not_found`` when the model or the task is gone (as a new run
            would say); 409 ``preannotation_running`` when another run is already going on these images.
    """
    state.project(project_id)
    project_dir = state.store.dir(project_id)
    with state.starting(project_id):  # the check and the queueing are one step: a second click is refused
        runs = preannotate.PreannotationStore(project_dir)
        run = runs.get(number)
        resume.ensure_resumable(run)
        _usable_model(state, project_id, int(run["model"]))
        preannotate.targets(project_dir, run["task"], str(run["scope"]), run.get("job"), run.get("images"))
        same = StartBody(
            model=int(run["model"]),
            task=run["task"],
            job=run.get("job"),
            images=run.get("images"),
            scope=str(run["scope"]),
        )
        if any(_overlaps(project_dir, r, same) for r in runs.list() if r["number"] != number):
            raise ApiError(409, "preannotation_running", "These images are already being pre-annotated.")
        queued = resume.requeue(runs, number)
        state.runner.clear_paused(project_id, number)
        state.runner.enqueue_preannotation(project_id, number)
    return _listed(queued)


@router.get("/projects/{project_id}/preannotations/{number}")
def get_preannotation(project_id: int, number: int, state: AppState = STATE) -> dict[str, Any]:
    """One pre-annotation run (#3759): what ``activelabel preannotate`` reads while it waits.

    Args:
        project_id: Id of the project.
        number: Number of the pre-annotation run.
        state: The shared state of the application.

    Returns:
        The run as the list gives it (``status``, ``done``, ``total``, ``error``...).

    Raises:
        ApiError: 404 ``preannotation_not_found`` for an unknown run.
    """
    state.project(project_id)
    return _listed(preannotate.PreannotationStore(state.store.dir(project_id)).get(number))


@router.get("/projects/{project_id}/preannotations/{number}/log")
def run_log(
    project_id: int, number: int, lines: int = Query(200, ge=1, le=2000), state: AppState = STATE
) -> dict[str, Any]:
    """The end of the log of a pre-annotation run (#1809), for the history of the tab.

    Args:
        project_id: Id of the project.
        number: Number of the pre-annotation run.
        lines: How many lines, from the end (1 to 2000).
        state: The shared state of the application.

    Returns:
        ``{lines}``: the last lines of ``p<number>.log`` (empty when the run wrote none).

    Raises:
        ApiError: 404 ``preannotation_not_found`` for an unknown run.
    """
    state.project(project_id)
    project_dir = state.store.dir(project_id)
    preannotate.PreannotationStore(project_dir).get(number)
    return {"lines": tail_lines(preannotate.log_path(project_dir, number), lines)}


def _reviewed(state: AppState, project_id: int, body: ReviewBody) -> list[str]:
    """The images a review of pre-annotations applies to.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        body: The images, or the task (every task when neither is given); with a job, a round or a score the
            active images of that scope (the images named narrow it down).

    Returns:
        The image ids: those named, or the images of the task waiting for review.

    Raises:
        ApiError: ``task_not_found`` (404) for an unknown task.
    """
    state.project(project_id)
    scored = (body.job, body.round, body.min_score, body.max_score)
    if any(v is not None for v in scored):
        if body.images == []:
            return []
        wanted: dict[str, Any] = {
            k: v for k, v in (("task", body.task), ("job", body.job), ("round", body.round)) if v is not None
        }
        if body.images:
            wanted["ids"] = ",".join(body.images)
        return filtered_ids(state, project_id, wanted)
    if body.images is not None:
        return list(body.images)  # an image without pre-annotations is left as it is
    try:
        return preannotate.unreviewed_images(state.store.dir(project_id), body.task)
    except CodedError as error:
        raise ApiError(404, error.code, str(error), **error.params) from None


def _answer(result: review.AcceptResult) -> dict[str, Any]:
    """The body of the answer of an accept or a reject.

    Args:
        result: what the batch did.

    Returns:
        ``{images, labels, skipped, backup}``: images written, pre-annotations accepted (or removed), the
        images left alone with their reason and the safety copy made ("" when nothing changed).
    """
    return {
        "images": result.images,
        "labels": result.labels,
        "skipped": result.skipped,
        "backup": result.backup,
    }


@router.post("/projects/{project_id}/preannotations/accept")
def accept(project_id: int, body: ReviewBody, state: AppState = STATE) -> dict[str, Any]:
    """Keep pre-annotations as they are, marked as reviewed: of a task, of every task or of some images.

    With ``min_score`` only those with a score of at least it are kept (the review screen, ``model`` and
    ``dry_run`` narrow it and count).

    Args:
        project_id: Id of the project.
        body: The task or images to accept and, optionally, only some classes (regression: targets).
        state: The shared state of the application.

    Returns:
        See :func:`_answer`.

    Raises:
        ApiError: 400 for a refusal of :func:`activelabel.annotations.review.accept_above`.
    """
    images = _reviewed(state, project_id, body)
    if body.min_score is None:
        return _answer(review.accept_preannotations(state.store, project_id, images, body.classes))
    try:
        with nullcontext() if body.dry_run else state.idle(project_id):
            result = review.accept_above(
                state.store, project_id, images, body.min_score, body.model, body.classes, body.dry_run
            )
    except CodedError as error:
        raise bad_request(error) from None
    return _answer(result)


@router.post("/projects/{project_id}/preannotations/reject")
def reject(project_id: int, body: ReviewBody, state: AppState = STATE) -> dict[str, Any]:
    """Remove pre-annotations (the labels people made or accepted stay): of a task, every task or some images.

    With ``max_score`` only those with a score under it go (the review screen, ``model`` and ``dry_run``
    narrow it and count).

    Args:
        project_id: Id of the project.
        body: The task or images to reject and, optionally, only some classes (regression: targets).
        state: The shared state of the application.

    Returns:
        See :func:`_answer`.

    Raises:
        ApiError: 400 for a refusal of :func:`activelabel.annotations.review.reject_below`.
    """
    images = _reviewed(state, project_id, body)
    if body.max_score is None:
        return _answer(review.reject_preannotations(state.store, project_id, images, body.classes))
    try:
        with nullcontext() if body.dry_run else state.idle(project_id):
            result = review.reject_below(
                state.store, project_id, images, body.max_score, body.model, body.classes, body.dry_run
            )
    except CodedError as error:
        raise bad_request(error) from None
    return _answer(result)
