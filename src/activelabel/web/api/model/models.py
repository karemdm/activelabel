"""HTTP API of the saved models of a project (step 6, see docs/TRAINING.md)."""

from __future__ import annotations

import shutil
import tempfile
from pathlib import Path
from typing import Annotated, Any

from fastapi import APIRouter, Depends, File, Form, Query, UploadFile
from fastapi.responses import FileResponse
from starlette.background import BackgroundTask

from activelabel.core.constants import QUEUED, UNFINISHED
from activelabel.core.errors import CodedError
from activelabel.core.safe_paths import download_label
from activelabel.core.storage import RUN_CONFIG_FILE
from activelabel.core.textcheck import message_of
from activelabel.curation.evaluation import job as evaluation_job
from activelabel.datasets.store import DatasetNotFound, DatasetStore, sizes_of
from activelabel.labels.model import load_annotations_readonly
from activelabel.preannotate.run import PreannotationStore, pending_by_model
from activelabel.training.catalog.public_models import (
    get_public,
    public_for,
    suggest_mapping,
    suggest_names,
)
from activelabel.training.environment.processes import RunnerError
from activelabel.training.inference import batch_predict, gradcam
from activelabel.training.models import own_checks, own_files, own_models, package, package_import
from activelabel.training.models.store import (
    EXPORT_FILES,
    WEIGHTS,
    ModelError,
    ModelStore,
    normalised_regression,
)
from activelabel.training.runs.config import ConfigError, RunConfig
from activelabel.training.runs.reading import part_images, with_intervals
from activelabel.training.runs.store import RunStore
from activelabel.web.core.api_common import QUERY_ONLY_KNOWN, Body
from activelabel.web.core.dataset_usage import prune_kept_versions
from activelabel.web.core.errors import ApiError, bad_request
from activelabel.web.core.state import AppState, get_state

router = APIRouter(prefix="/api")
STATE = Depends(get_state)
DOWNLOADS = {"pytorch": WEIGHTS, **EXPORT_FILES}
MAX_NOTE = 500  # characters of a model note


class SaveModel(Body):
    """Body of POST /projects/{id}/models."""

    run: int
    note: str = ""


class PublicModelBody(Body):
    """Body of POST /projects/{id}/models/public."""

    public: str
    mapping: dict[str, str]
    note: str = ""


class ChangeModel(Body):
    """Body of PATCH /projects/{id}/models/{n}: only the fields given change; unknown fields are refused."""

    note: str | None = None
    current: bool | None = None


class DeleteModel(Body):
    """Body of DELETE /projects/{id}/models/{n}."""

    confirm: bool = False


class ExportModel(Body):
    """Body of POST /projects/{id}/models/{n}/export."""

    format: str = "onnx"


class OwnSettings(Body):
    """Body of PATCH /projects/{id}/models/{n}/own: only the fields given change."""

    label: str | None = None
    licence: str | None = None
    origin: str | None = None
    task_kind: str | None = None
    model: str | None = None
    categories: list[str] | None = None
    input: dict[str, Any] | None = None
    num_keypoints: int | None = None
    mapping: dict[str, str] | None = None


UPLOAD = Annotated[UploadFile | None, File()]
TEXT = Annotated[str, Form()]


def _store(state: AppState, project_id: int) -> ModelStore:
    """The model store of a project.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.

    Returns:
        The model store of the project.
    """
    state.project(project_id)
    return ModelStore(state.store.dir(project_id))


def _dataset_view(versions: DatasetStore, card: dict[str, Any]) -> dict[str, Any]:
    """Whether the data split version of a model was deleted, and the sizes of its parts that were kept.

    Args:
        versions: The versions of the project.
        card: The card of the model.

    Returns:
        ``{dataset_deleted, dataset_kept}``: ``dataset_kept`` is ``{version, sizes}`` for a deleted
        version whose parts were kept (the model is still evaluated on them), None otherwise.
    """
    number = card.get("dataset")
    if not isinstance(number, int) or versions.exists(number):
        return {"dataset_deleted": False, "dataset_kept": None}
    try:
        kept = {"version": number, "sizes": sizes_of(versions.read_kept(number))}
    except DatasetNotFound:
        kept = None
    return {"dataset_deleted": True, "dataset_kept": kept}


@router.get("/projects/{project_id}/models", dependencies=[QUERY_ONLY_KNOWN])
def list_models(
    project_id: int,
    numbers: Annotated[str | None, Query(pattern=r"^\d+(,\d+)*$")] = None,
    state: AppState = STATE,
) -> dict[str, Any]:
    """The saved models of the project (newest first) with their results and evaluation, and the current one.

    Args:
        project_id: Id of the project.
        numbers: Only these models, as ``"3,7"`` (the screen reads only the busy ones while it waits, #1765);
            every model when omitted.
        state: The shared state of the application.

    Returns:
        ``{models, current, evaluating}``: each model has its ``results`` (without the confusion
        matrices, which only the evaluation shows), ``evaluation`` (``{status, evaluated}`` and ``test``
        of its last evaluation, ``{}`` when it has none), ``can_explain`` (its heat maps can be drawn)
        and ``pending_images`` (images with its pre-annotations still to review, #1808), ``run_deleted``
        (the run it was saved from is gone, #1826), ``dataset_deleted`` and ``dataset_kept`` (see
        :func:`_dataset_view`, #1827), and a trained model's ``params`` and ``augmentations``
        (:func:`_config_view`, for the comparison); ``evaluating`` is the model being evaluated now, or
        None.
    """
    store = _store(state, project_id)
    classes = list(state.project(project_id).classes)
    wanted = {int(n) for n in numbers.split(",") if n.strip().isdigit()} if numbers is not None else None
    project_dir = state.store.dir(project_id)
    evaluations = evaluation_job.store(project_dir).read().get("models", {})
    annotations = load_annotations_readonly(project_dir)
    active = iter(state.manifest(project_id).active_ids())
    pending = pending_by_model(annotations.images if annotations else {}, active)
    versions = DatasetStore(project_dir)
    runs = {run["number"] for run in RunStore(project_dir).list()}
    models = [
        {
            **card,
            **normalised_regression(card, store.results(card["number"])),
            "exports": _exports_view(state, card),
            "results": _list_results(with_intervals(store.results(card["number"])) or {}),
            "evaluation": _evaluation_summary(evaluations.get(str(card["number"]))),
            "can_explain": gradcam.explains(card),
            "pending_images": pending.get(f"m{card['number']}", 0),
            "run_deleted": isinstance(card.get("run"), int) and card["run"] not in runs,
            **_dataset_view(versions, card),
            **_own_view(state, project_id, card, classes),
            **_config_view(store.path(card["number"]), card),
        }
        for card in store.list()
        if wanted is None or card["number"] in wanted
    ]
    evaluating = evaluation_job.active_model(project_dir)
    return {"models": models, "current": store.current(), "evaluating": evaluating}


def _config_view(folder: Path, card: dict[str, Any]) -> dict[str, Any]:
    """The training configuration of a trained model, so that a comparison shows what differs (resize, size…).

    Args:
        folder: The model's folder.
        card: The model's card: its ``resize`` stands for the default its configuration left unset.

    Returns:
        ``{params, augmentations}`` of its ``config.yaml`` (the hyperparameters set explicitly, and the custom
        augmentation techniques or None); ``{}`` for a public or own model, which has no configuration.
    """
    try:
        config = RunConfig.from_yaml((folder / RUN_CONFIG_FILE).read_text(encoding="utf-8"))
    except (OSError, ConfigError):
        return {}
    resize = {"resize": card["resize"]} if card.get("resize") else {}
    return {"params": {**resize, **config.params}, "augmentations": config.augmentations}


#: What a part of the results has that only the evaluation or the training detail draws: not in the list.
_DETAIL_ONLY = ("confusion_matrix", "curves")


def _list_results(results: dict[str, Any]) -> dict[str, Any]:
    """The results of a model as the list gives them: without the confusion matrices (#1765) and the curves.

    The curves are about 18 KB per detection model and only the detail of a training draws them (#3132).

    Args:
        results: The model's results.

    Returns:
        The results; each part (``val``, ``test``) without ``confusion_matrix`` and ``curves``, with
        ``images`` (from the matrix when the worker did not write it) so the table shows the n of its
        metrics (#4102).
    """
    return {
        key: {**{k: v for k, v in part.items() if k not in _DETAIL_ONLY}, "images": part_images(part)}
        if isinstance(part, dict)
        else part
        for key, part in results.items()
    }


def _evaluation_summary(entry: Any) -> dict[str, Any]:
    """What the list says of a model's evaluation, so the screen reads the whole one only when it is shown.

    Args:
        entry: The model's entry in the evaluations file (None when it was never evaluated).

    Returns:
        ``{status, evaluated}`` (``evaluated``: it has a result); ``{}`` for a model never evaluated. A
        result measured on the test part also gives ``test`` (``{version, metrics, images}``): the table shows
        it in its Test column when the model has no test score from its training.
    """
    if not isinstance(entry, dict) or not entry:
        return {}
    result = entry.get("result")
    summary: dict[str, Any] = {"status": str(entry.get("status") or ""), "evaluated": bool(result)}
    if isinstance(result, dict) and result.get("part") == "test" and isinstance(result.get("metrics"), dict):
        summary["test"] = {
            "version": result.get("version"),
            "metrics": result["metrics"],
            "images": result.get("images"),
        }
    return summary


def _exports_view(state: AppState, card: dict[str, Any]) -> dict[str, Any]:
    """The exports of a model, each queued one with its place in the queue (#1759).

    Args:
        state: The shared state of the application.
        card: The model's card.

    Returns:
        The card's ``exports``; a queued export also has ``position`` (1 for the next job of its lane, None
        once it is about to start).
    """
    exports = dict(card.get("exports") or {})
    for fmt, entry in exports.items():
        if isinstance(entry, dict) and entry.get("status") == QUEUED:
            exports[fmt] = {**entry, "position": state.runner.export_position(str(entry.get("job") or ""))}
    return exports


def _in_use(state: AppState, project_id: int, number: int) -> bool:
    """Whether a job that reads the model's files is queued or running.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        number: Number of the model.

    Returns:
        True while a pre-annotation, an evaluation, heat maps or a batch prediction uses the model.
    """
    project_dir = state.store.dir(project_id)
    if evaluation_job.active_model(project_dir) == number:
        return True
    if any(
        r.get("model") == number and r.get("status") in UNFINISHED
        for r in PreannotationStore(project_dir).list()
    ):
        return True
    tools = (gradcam.lifecycle(project_dir), batch_predict.lifecycle(project_dir))
    return any(
        job.get("model") == number and job.get("status") in UNFINISHED
        for job in (tool.state(state.runner) for tool in tools)
    )


def _own_view(state: AppState, project_id: int, card: dict[str, Any], classes: list[str]) -> dict[str, Any]:
    """What the interface shows of an own model besides its card (nothing for the others).

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        card: The model's card.
        classes: The project's classes.

    Returns:
        ``check`` (an interrupted one marked so), ``settings`` (the card's settings filled from what its files
        told), ``blocker`` (why it cannot pre-annotate yet, ``""`` when it can), ``kinds`` (the kinds of task
        it may have here) and ``suggested`` (category → class for names that match); empty for another model.
    """
    if card.get("source") != "own":
        return {}
    check = own_checks.state_of(state.runner, state.store.dir(project_id), card["number"])
    full = own_models.effective({**card, "check": check})
    keys = ("task_kind", "model", "categories", "input", "num_keypoints")
    return {
        "check": check,
        "settings": {k: full[k] for k in keys},
        "blocker": own_models.blocker(full),
        "kinds": own_models.kinds_for(state.project(project_id).task, str(card.get("format"))),
        "suggested": suggest_names(list(full["categories"]), classes),
    }


@router.get("/projects/{project_id}/models/public-catalog")
def public_catalog(project_id: int, count: bool = False, state: AppState = STATE) -> dict[str, Any]:
    """Public pretrained models for this project's type, each with a suggested mapping to its classes.

    Args:
        project_id: Id of the project.
        count: Only how many there are (the Models step asks whether there is any, #1765).
        state: The shared state of the application.

    Returns:
        ``{models, project_classes}``: the public models for the project type, each with a suggested mapping;
        ``{count}`` with ``count``.
    """
    project = state.project(project_id)
    if count:
        return {"count": len(public_for(project.task.value))}
    classes = list(project.classes)
    return {
        "models": [
            {**m.as_dict(), "suggested": suggest_mapping(m, classes)} for m in public_for(project.task.value)
        ],
        "project_classes": classes,
    }


@router.post("/projects/{project_id}/models/public")
def add_public_model(project_id: int, body: PublicModelBody, state: AppState = STATE) -> dict[str, Any]:
    """Add a public pretrained model to the project, with its category → class mapping.

    Args:
        project_id: Id of the project.
        body: The public model, the mapping to the project classes and a note.
        state: The shared state of the application.

    Returns:
        The new model.

    Raises:
        ApiError: unknown model (404); another project type or a bad mapping (400).
    """
    project = state.project(project_id)
    model = get_public(body.public)
    if model is None:
        raise ApiError(404, "public_model_not_found", "This public model does not exist.")
    if model not in public_for(project.task.value):
        raise ApiError(
            400, "public_model_wrong_type", "This public model does not make the labels this project uses."
        )
    try:
        return ModelStore(state.store.dir(project_id)).add_public(
            body.public, body.mapping, list(project.classes), body.note
        )
    except ModelError as error:
        raise bad_request(error) from None


@router.post("/projects/{project_id}/models/import")
def import_model_package(
    project_id: int, file: UPLOAD = None, note: TEXT = "", state: AppState = STATE
) -> dict[str, Any]:
    """Add the model of a package (see :func:`download_package`) made in another project.

    Args:
        project_id: Id of the project.
        file: The package zip.
        note: Free text kept on the card.
        state: The shared state of the application.

    Returns:
        The new model, with ``source: "imported"`` and its lineage in ``origin``.

    Raises:
        ApiError: ``package_no_file`` (400) without a file; the codes of
            :func:`activelabel.training.models.package_import.import_package` (400).
    """
    project = state.project(project_id)
    store = _store(state, project_id)
    if file is None or not file.filename:
        raise ApiError(400, "package_no_file", "Send the package zip of a model.")
    store.dir.mkdir(parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix=".upload-", dir=store.dir))
    try:
        upload = staging / "package.zip"
        with upload.open("wb") as out:
            shutil.copyfileobj(file.file, out, 1024 * 1024)
        return package_import.import_package(store, upload, project.task, list(project.classes), note)
    except CodedError as error:
        raise bad_request(error) from None
    finally:
        shutil.rmtree(staging, ignore_errors=True)


@router.post("/projects/{project_id}/models/own")
def add_own_model(
    project_id: int,
    file: UPLOAD = None,
    hub: TEXT = "",
    label: TEXT = "",
    licence: TEXT = "",
    origin: TEXT = "",
    state: AppState = STATE,
) -> dict[str, Any]:
    """Add a model trained elsewhere (a weights file, or a Hugging Face Hub id) and queue its check (#728).

    The file is untrusted: it is checked and kept, never unpickled nor run here (see own_models). An
    oriented-box (OBB) model is refused outside a segmentation project (``own_model_obb_project``).

    Args:
        project_id: Id of the project.
        file: The weights (``.pt``, ``.pth``, ``.ckpt``, ``.safetensors``, ``.onnx``, or a ``.zip`` of a
            Hugging Face model folder); none with ``hub``.
        hub: A Hugging Face Hub id (``organisation/name``) instead of a file.
        label: The name shown.
        licence: The license of the model, as the person declares it.
        origin: Where the model comes from (who trained it, on what).
        state: The shared state of the application.

    Returns:
        The new model (its check queued when the project has images).
    """
    project = state.project(project_id)
    store = ModelStore(state.store.dir(project_id))
    store.dir.mkdir(parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix=".upload-", dir=store.dir))
    try:
        name = file.filename if file is not None and file.filename else ""
        if file is not None and name:
            fields = own_files.stage_upload(file.file, name, staging)
            files: Path | None = staging / "files"
        elif hub.strip():
            fields, files = {"format": "hf", "hub": own_models.check_hub_id(hub)}, None
        else:
            raise ApiError(400, "own_model_no_file", "Send a weights file or a Hugging Face model id.")
        own_models.check_fits(fields, project.task)
        given = {"label": label, "licence": licence, "origin": origin, "original_name": name}
        kinds = own_models.kinds_for(project.task, str(fields["format"]))
        card = store.add_own(own_models.new_card(fields, given, kinds), files)
    except CodedError as error:
        raise bad_request(error) from None
    finally:
        shutil.rmtree(staging, ignore_errors=True)
    try:
        with state.starting(project.id):  # a write of the project waits or is waited for
            own_checks.start(state.runner, project, state.store.dir(project_id), card["number"])
    except (CodedError, RunnerError):
        pass  # no image yet, or a kind that does not fit: the card says it and the check can run later
    return store.get(card["number"])


@router.patch("/projects/{project_id}/models/{number}/own")
def change_own_model(
    project_id: int, number: int, body: OwnSettings, state: AppState = STATE
) -> dict[str, Any]:
    """Change the settings of an own model; a change of how it runs asks for a new check.

    Args:
        project_id: Id of the project.
        number: Number of the model.
        body: The fields to change.
        state: The shared state of the application.

    Returns:
        The model.
    """
    project = state.project(project_id)
    store = _store(state, project_id)
    card = store.get(number)
    if card.get("source") != "own":
        raise ApiError(400, "own_model_not_own", "Only a model sent as a file or Hub id has these settings.")
    given = body.model_dump(exclude_unset=True)
    try:
        fields = own_models.check_settings(card, given, project.task, list(project.classes))
    except CodedError as error:
        raise bad_request(error) from None
    before = own_models.run_digest(own_models.effective(card))
    with store.lock:
        changed = store.update(number, **fields)
        if own_models.run_digest(own_models.effective(changed)) != before:
            if (
                own_checks.state_of(state.runner, state.store.dir(project_id), number).get("status")
                in UNFINISHED
            ):
                raise ApiError(409, "own_check_running", "This model is being checked: wait for it to end.")
            store.set_check(number, status="pending", digest="")
    return store.get(number)


@router.post("/projects/{project_id}/models/{number}/check")
def check_own_model(project_id: int, number: int, state: AppState = STATE) -> dict[str, Any]:
    """Queue the check of an own model: read its files, run it on a few images of the project.

    Args:
        project_id: Id of the project.
        number: Number of the model.
        state: The shared state of the application.

    Returns:
        The model, its check queued.
    """
    project = state.project(project_id)
    with state.starting(project.id):  # a write of the project waits or is waited for
        return own_checks.start(state.runner, project, state.store.dir(project_id), number)


@router.post("/projects/{project_id}/models")
def save_model(project_id: int, body: SaveModel, state: AppState = STATE) -> dict[str, Any]:
    """Save the best weights of a finished training run as the next model.

    Args:
        project_id: Id of the project.
        body: The run to save the weights of and a note.
        state: The shared state of the application.

    Returns:
        The new model.
    """
    store = _store(state, project_id)
    try:
        return store.save_run(body.run, body.note.strip()[:500])
    except ModelError as error:
        raise bad_request(error) from None


@router.get("/projects/{project_id}/models/{number}")
def get_model_card(project_id: int, number: int, state: AppState = STATE) -> dict[str, Any]:
    """The card of a model with its results.

    Args:
        project_id: Id of the project.
        number: Number of the model.
        state: The shared state of the application.

    Returns:
        The model with its results (a regression of two targets or more by its normalised error, #3180).
    """
    store = _store(state, project_id)
    card, results = store.get(number), store.results(number)
    return {**card, **normalised_regression(card, results), "results": with_intervals(results)}


@router.patch("/projects/{project_id}/models/{number}")
def change_model(project_id: int, number: int, body: ChangeModel, state: AppState = STATE) -> dict[str, Any]:
    """Change the note, or mark the model as current (``current: false`` leaves no current model).

    Args:
        project_id: Id of the project.
        number: Number of the model.
        body: The new note and/or whether the model is the current one.
        state: The shared state of the application.

    Returns:
        The model.

    Raises:
        ApiError: ``note_too_long`` (HTTP 400) when the note has more than :data:`MAX_NOTE` characters.
    """
    store = _store(state, project_id)
    if body.note is not None:
        note = body.note.strip()
        if len(note) > MAX_NOTE:
            raise ApiError(
                400, "note_too_long", f"The note is too long (max {MAX_NOTE} characters).", max=MAX_NOTE
            )
        store.update(number, note=note)
    if body.current is not None:
        if body.current:
            store.set_current(number)
        elif store.current() == number:
            store.set_current(None)
    return store.get(number)


@router.delete("/projects/{project_id}/models/{number}")
def delete_model(
    project_id: int, number: int, body: DeleteModel | None = None, state: AppState = STATE
) -> dict[str, Any]:
    """Delete a model and its files (needs ``{"confirm": true}``).

    Args:
        project_id: Id of the project.
        number: Number of the model.
        body: The confirmation.
        state: The shared state of the application.

    Returns:
        ``{deleted: true}``. Its evaluation goes too: the entry, and in FiftyOne its fields, run and view;
        its heat maps, when the project's last maps are its own; and its pre-annotation runs with their
        logs and confidence summaries (the labels they wrote stay until reviewed).
    """
    store = _store(state, project_id)
    store.get(number)  # 404 before 400: an unknown model needs no confirmation
    if not (body and body.confirm):
        raise ApiError(400, "confirm_required", "Confirm the deletion of this model.")
    with state.starting(project_id):  # the check and the deletion are one step against a job being queued
        if _in_use(state, project_id, number):
            raise ApiError(
                409,
                "model_in_use",
                "A pre-annotation, an evaluation, heat maps or a batch prediction with this model is queued "
                "or running: wait for it to end.",
            )
        try:
            store.delete(number)
        except ModelError as error:
            raise ApiError(409, error.code, message_of(error), **error.params) from None
        except OSError:  # a file still in use (Windows): nothing was removed from the list
            raise ApiError(
                409, "model_file_in_use", "A file of this model is in use: try again in a moment."
            ) from None
    project_dir = state.store.dir(project_id)
    evaluation_job.forget(project_dir, project_id, number)  # its entry, fields, run and view (#611)
    gradcam.forget(project_dir, number)  # its heat maps, when the last ones are its own
    PreannotationStore(project_dir).forget_model(number)  # its runs, logs and confidence (#1828)
    prune_kept_versions(state, project_id)  # the parts of a deleted version only it was trained on
    return {"deleted": True}


@router.post("/projects/{project_id}/models/{number}/export")
def export_model(project_id: int, number: int, body: ExportModel, state: AppState = STATE) -> dict[str, Any]:
    """Queue an export (ONNX or TorchScript); it runs when no training or other export is running.

    Args:
        project_id: Id of the project.
        number: Number of the model.
        body: The export format.
        state: The shared state of the application.

    Returns:
        The queued export.
    """
    try:
        with state.starting(project_id):  # the lock answers 404 for a gone project
            return state.runner.enqueue_export(project_id, number, body.format)
    except ModelError as error:
        raise bad_request(error) from None


@router.post("/projects/{project_id}/models/{number}/export/{fmt}/cancel")
def cancel_export(project_id: int, number: int, fmt: str, state: AppState = STATE) -> dict[str, Any]:
    """Cancel an export: a queued one leaves the queue, a running one stops at its next check (#1759).

    Args:
        project_id: Id of the project.
        number: Number of the model.
        fmt: The export format.
        state: The shared state of the application.

    Returns:
        The model card.
    """
    _store(state, project_id)
    return state.runner.cancel_export(project_id, number, fmt)


@router.get("/projects/{project_id}/models/{number}/download/{kind}")
def download_model(project_id: int, number: int, kind: str, state: AppState = STATE) -> FileResponse:
    """The weights (``pytorch``) or an export (``onnx``, ``torchscript``) of a model, as a file download.

    Args:
        project_id: Id of the project.
        number: Number of the model.
        kind: ``pytorch`` (weights), ``onnx`` or ``torchscript`` (exports).
        state: The shared state of the application.

    Returns:
        The file to download.
    """
    store = _store(state, project_id)
    name = DOWNLOADS.get(kind)
    if name is None:
        raise ApiError(404, "download_unknown", "Unknown download.", kind=kind)
    card = store.get(number)
    if card.get("source") == "public":
        raise ApiError(
            404,
            "public_model_no_weights",
            "A public model has no weights here: they are downloaded when it is used.",
        )
    if card.get("source") == "own":
        raise ApiError(404, "own_model_no_download", "An own model is kept as it was sent: use your copy.")
    path = store.file(number, name)
    project = download_label(state.project(project_id).name)
    filename = f"{project}-m{number}-{card['model']}{path.suffix}"
    return FileResponse(path, filename=filename, media_type="application/octet-stream")


@router.get("/projects/{project_id}/models/{number}/package")
def download_package(project_id: int, number: int, state: AppState = STATE) -> FileResponse:
    """The package of a model trained here, as a zip download.

    The zip has its weights, exports, card, configuration, results and environment (see
    :mod:`activelabel.training.models.package`).

    Args:
        project_id: Id of the project.
        number: Number of the model.
        state: The shared state of the application.

    Returns:
        The zip to download (removed from disk once sent).

    Raises:
        ApiError: ``model_not_found`` (404); ``model_not_packable`` for a public or own model and
            ``model_file_missing`` without weights (400).
    """
    store = _store(state, project_id)
    try:
        target = package.write_temp(store, number)
    except ModelError as error:
        raise bad_request(error) from None
    project = download_label(state.project(project_id).name)
    filename = f"{project}-m{number}-package.zip"
    return FileResponse(
        target,
        filename=filename,
        media_type="application/zip",
        background=BackgroundTask(package.discard, target),
    )
