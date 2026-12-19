"""Prediction of a batch of images with a saved model, as a CSV (#970).

The images (files or ``.zip`` archives) are uploaded to a folder of the project, outside its images: they are
never added to it. A job of the global queue runs the model on them with the same worker as the
pre-annotation (``workers/predict.py``: the same resize, tiles and test-time augmentation), keeps one row per
image or per object, and deletes the uploaded images when it ends, also when it fails or is cancelled. The
CSV is written when it is downloaded, in the language of the person (:mod:`activelabel.training.runs.csv`).

One batch at a time per project; its state is ``batch_predictions.json``.
"""

from __future__ import annotations

import json
import logging
import math
import shutil
import zipfile
from functools import partial
from pathlib import Path
from typing import IO, Any

from activelabel.core.constants import CANCELLED, DONE, FAILED, QUEUED, RUNNING
from activelabel.core.errors import CodedError
from activelabel.core.storage import now
from activelabel.i18n import translate
from activelabel.images.ingest import IMAGE_EXTENSIONS, MAX_ZIP_BYTES, MAX_ZIP_ENTRIES, read_image
from activelabel.jobs.jobs import Cancelled, Progress, RecordedFailure, readable_error
from activelabel.jobs.state_store import StateStore
from activelabel.jobs.tool_job import ACTIVE, ToolJob
from activelabel.preannotate import options as preannotate_options
from activelabel.preannotate.run import decode_mask
from activelabel.training.environment.shell import remove_tree
from activelabel.training.runs.csv import write_rows
from activelabel.training.runs.runner import TrainingRunner
from activelabel.workspace.projects import Project

LOG = logging.getLogger(__name__)
KIND = "batch_prediction"
WORKER = "batch_predict"  # name of the worker process (what cancelling kills)
STATE_FILE = "batch_predictions.json"
FOLDER = "batch_predict"
MAX_FILES = 20_000
MAX_REJECTED = 200
TOP = 3  # classes of a classifier written per image
OBJECT_KINDS = ("detection", "instance", "keypoints", "obb")
BOX_COLUMNS = ("file", "class", "confidence", "x_min", "y_min", "x_max", "y_max")
CLASS_COLUMNS = ("file", "class", "confidence", "class_2", "confidence_2", "class_3", "confidence_3")
PIXEL_COLUMNS = ("file", "class", "pixels")


def store(project_dir: Path) -> StateStore:
    """The state file of the batch predictions of a project.

    Args:
        project_dir: Folder of the project.

    Returns:
        The store of ``batch_predictions.json``.
    """
    return StateStore(project_dir, STATE_FILE)


def lifecycle(project_dir: Path) -> ToolJob:
    """The lifecycle of the batch prediction of a project.

    Args:
        project_dir: Folder of the project.

    Returns:
        The lifecycle.
    """
    return ToolJob.of(store(project_dir), WORKER, "batch_prediction_running")


def input_dir(project_dir: Path) -> Path:
    """Folder of the uploaded images (deleted when the job ends).

    Args:
        project_dir: Folder of the project.

    Returns:
        The folder.
    """
    return project_dir / FOLDER / "input"


def result_file(project_dir: Path) -> Path:
    """File of the rows of the last batch.

    Args:
        project_dir: Folder of the project.

    Returns:
        The path of ``result.json``.
    """
    return project_dir / FOLDER / "result.json"


def _index(project_dir: Path) -> list[dict[str, Any]]:
    """The uploaded images: ``{"name", "file", "width", "height"}`` each, in upload order.

    Args:
        project_dir: Folder of the project.

    Returns:
        The list (empty when nothing waits).
    """
    path = input_dir(project_dir) / "index.json"
    return json.loads(path.read_text(encoding="utf-8")) if path.exists() else []


def _refuse_active(project_dir: Path, runner: TrainingRunner) -> None:
    """Refuse a change while the batch is queued or running.

    Args:
        project_dir: Folder of the project.
        runner: The training runner.

    Raises:
        CodedError: ``batch_prediction_running``.
    """
    if lifecycle(project_dir).state(runner).get("status") in ACTIVE:
        raise CodedError("batch_prediction_running", "A batch is being predicted: wait for it or cancel it.")


def _keep(
    folder: Path, index: list[dict[str, Any]], name: str, stream: IO[bytes], rejected: list[str]
) -> None:
    """Store one uploaded image if it is a readable image (else its name joins ``rejected``).

    Args:
        folder: The input folder.
        index: The uploaded images so far (the new one is added).
        name: Its name, as sent (the CSV shows it).
        stream: Its bytes.
        rejected: Names of the files that are not readable images.
    """
    target = folder / f"{len(index):06d}{Path(name).suffix.lower()}"
    with target.open("wb") as out:
        shutil.copyfileobj(stream, out)
    try:
        width, height, _ = read_image(target)
    except ValueError:
        target.unlink(missing_ok=True)
        rejected.append(name)
        return
    index.append({"name": name, "file": target.name, "width": width, "height": height})


def _unzip(
    folder: Path, index: list[dict[str, Any]], name: str, stream: IO[bytes], rejected: list[str]
) -> None:
    """Store the images of an uploaded ``.zip`` (other entries are skipped; folders keep their path).

    Args:
        folder: The input folder.
        index: The uploaded images so far.
        name: Name of the archive.
        stream: Its bytes (seekable).
        rejected: Names of the files that are not readable images.
    """
    try:
        archive = zipfile.ZipFile(stream)
    except zipfile.BadZipFile:
        rejected.append(name)
        return
    with archive:
        infos = [i for i in archive.infolist() if not i.is_dir()]
        if len(infos) > MAX_ZIP_ENTRIES or sum(i.file_size for i in infos) > MAX_ZIP_BYTES:
            rejected.append(name)
            return
        for info in infos:
            inner = info.filename.replace("\\", "/")
            if Path(inner).suffix.lower() not in IMAGE_EXTENSIONS or any(
                p.startswith(".") for p in inner.split("/")
            ):
                continue
            if len(index) >= MAX_FILES:
                rejected.append(inner)
                continue
            with archive.open(info) as entry:
                _keep(folder, index, inner, entry, rejected)


def add_files(
    project_dir: Path, runner: TrainingRunner, files: list[tuple[str, IO[bytes]]]
) -> dict[str, Any]:
    """Add uploaded images or ``.zip`` archives to the batch waiting to start.

    Args:
        project_dir: Folder of the project.
        runner: The training runner.
        files: ``(name, stream)`` of each uploaded file.

    Returns:
        ``{"files": images waiting, "rejected": names of the files that are not readable images}``.

    Raises:
        CodedError: ``batch_prediction_running`` while a batch runs.
    """
    _refuse_active(project_dir, runner)
    folder = input_dir(project_dir)
    folder.mkdir(parents=True, exist_ok=True)
    index = _index(project_dir)
    rejected: list[str] = []
    for name, stream in files:
        if name.lower().endswith(".zip"):
            _unzip(folder, index, name, stream, rejected)
        elif len(index) < MAX_FILES:
            _keep(folder, index, name, stream, rejected)
        else:
            rejected.append(name)
    (folder / "index.json").write_text(json.dumps(index), encoding="utf-8")
    store(project_dir).update(uploading=True, waiting=len(index))
    return {"files": len(index), "rejected": rejected[:MAX_REJECTED]}


def discard(project_dir: Path, runner: TrainingRunner) -> dict[str, Any]:
    """Delete the images waiting and the last result.

    Args:
        project_dir: Folder of the project.
        runner: The training runner.

    Returns:
        The state, empty.

    Raises:
        CodedError: ``batch_prediction_running`` while a batch runs.
    """
    _refuse_active(project_dir, runner)
    remove_tree(project_dir / FOLDER)
    with store(project_dir).lock:
        store(project_dir).update(**{k: None for k in store(project_dir).read()})
    return state_of(runner, project_dir)


def start(
    runner: TrainingRunner,
    project: Project,
    project_dir: Path,
    model: int,
    confidence: float | None = None,
    device: str = "auto",
) -> dict[str, Any]:
    """Queue the prediction of the uploaded images.

    Args:
        runner: The training runner (its queue holds the heavy jobs of every project).
        project: The project.
        project_dir: Folder of the project.
        model: Number of the saved model.
        confidence: Lowest confidence of an object kept (the model's suggestion or the default when None).
        device: Where the model runs (``auto``, ``cpu``, ``cuda:N`` or ``mps``).

    Returns:
        The state, queued.

    Raises:
        CodedError: ``batch_prediction_no_images``, ``batch_prediction_running``, or a wrong option.
        RunnerError: a model that cannot predict on this project.
    """
    predictor = runner.predictor(project.id, model)  # refused now rather than in the queue
    waiting = len(_index(project_dir))
    if not waiting:
        raise CodedError("batch_prediction_no_images", "Upload the images to predict first.")
    given = {} if confidence is None else {"confidence": confidence}
    options = preannotate_options.resolve(
        predictor.kind,
        given,
        preannotate_options.suggested_confidence(predictor.card),
        preannotate_options.trained_tiles(predictor.card),
    )
    result_file(project_dir).unlink(missing_ok=True)
    enqueue = partial(
        runner.enqueue_tool,
        project.id,
        KIND,
        partial(run, runner, project, project_dir),
        {"model": model},
        device=device,
        on_cancel=partial(cancel, runner, project.id, project_dir),
    )
    return lifecycle(project_dir).start(
        runner,
        enqueue,
        model=model,
        kind=predictor.kind,
        options=options,
        device=device,
        images=waiting,
        uploading=False,
        created=now(),
        started="",
        finished="",
        error="",
        message="",
        done=0,
        total=waiting,
        rows=0,
        unreadable=0,
    )


def state_of(runner: TrainingRunner, project_dir: Path) -> dict[str, Any]:
    """The state as the interface shows it; images left by a job that ended without its cleanup are deleted.

    Args:
        runner: The training runner.
        project_dir: Folder of the project.

    Returns:
        The state (``waiting``: images uploaded and not predicted yet; ``result``: whether a CSV can be
        downloaded).
    """
    data = lifecycle(project_dir).state(runner)
    if data.get("status") in (DONE, FAILED, CANCELLED) and not data.get("uploading"):
        remove_tree(input_dir(project_dir))  # a job interrupted by a restart never cleaned up
    waiting = len(_index(project_dir)) if data.get("status") not in ACTIVE else 0
    return {**data, "waiting": waiting, "result": result_file(project_dir).exists()}


def cancel(runner: TrainingRunner, project_id: int, project_dir: Path) -> dict[str, Any]:
    """Cancel the batch (a queued one deletes its images now; a running one when its worker stops).

    Args:
        runner: The training runner.
        project_id: Id of the project.
        project_dir: Folder of the project.

    Returns:
        The state.
    """
    data = lifecycle(project_dir).cancel(runner, project_id)
    if data.get("status") == CANCELLED:
        remove_tree(input_dir(project_dir))
    return data


def softmax(values: list[float]) -> list[float]:
    """Probabilities of raw outputs.

    Args:
        values: The logits.

    Returns:
        Their softmax.
    """
    top = max(values)
    exps = [math.exp(v - top) for v in values]
    total = sum(exps)
    return [e / total for e in exps]


def class_row(
    name: str, labels: list[dict[str, Any]], logits: list[float] | None, classes: list[str]
) -> dict[str, Any]:
    """The row of a classified image: its class and confidence, then the next two.

    Args:
        name: The file name.
        labels: The predicted labels (one, or none under the confidence).
        logits: Raw outputs of the network (the order of ``classes``), when the worker sent them.
        classes: The model's classes.

    Returns:
        The row.
    """
    row: dict[str, Any] = {"file": name}
    if logits and len(logits) == len(classes):
        ranked = sorted(zip(softmax(logits), classes, strict=True), reverse=True)[:TOP]
    else:
        ranked = [(float(lb.get("score") or 0.0), str(lb["label"])) for lb in labels[:1]]
    for rank, (score, label) in enumerate(ranked, start=1):
        suffix = "" if rank == 1 else f"_{rank}"
        row[f"class{suffix}"], row[f"confidence{suffix}"] = label, round(score, 4)
    return row


def object_rows(name: str, labels: list[dict[str, Any]], width: int, height: int) -> list[dict[str, Any]]:
    """One row per object: class, confidence and box in pixels (a row with the name alone when none).

    Args:
        name: The file name.
        labels: The predicted labels (relative ``bbox`` ``[x, y, w, h]``).
        width: Width of the photo as shown (EXIF rotation applied).
        height: Its height.

    Returns:
        The rows.
    """
    rows = []
    for label in labels:
        x, y, w, h = label.get("bbox") or (0.0, 0.0, 0.0, 0.0)
        rows.append(
            {
                "file": name,
                "class": label["label"],
                "confidence": round(float(label.get("score") or 0.0), 4),
                "x_min": round(x * width, 1),
                "y_min": round(y * height, 1),
                "x_max": round((x + w) * width, 1),
                "y_max": round((y + h) * height, 1),
            }
        )
    return rows or [{"file": name}]


def pixel_rows(name: str, labels: list[dict[str, Any]], width: int, height: int) -> list[dict[str, Any]]:
    """One row per class found: its area in pixels of the photo (semantic segmentation).

    Args:
        name: The file name.
        labels: The predicted labels, each with a run-length ``mask`` of the whole image.
        width: Width of the photo as shown.
        height: Its height.

    Returns:
        The rows, by class name (a row with the name alone when no class was found).
    """
    areas: dict[str, float] = {}
    for label in labels:
        if not label.get("mask"):
            continue
        mask = decode_mask(label["mask"])
        scale = (width * height) / max(mask.size, 1)  # the mask may be smaller than the photo
        areas[label["label"]] = areas.get(label["label"], 0.0) + float(mask.sum()) * scale
    return [{"file": name, "class": c, "pixels": round(a)} for c, a in sorted(areas.items())] or [
        {"file": name}
    ]


def rows_of(
    kind: str, image: dict[str, Any], event: dict[str, Any], classes: list[str]
) -> list[dict[str, Any]]:
    """The CSV rows of one predicted image.

    Args:
        kind: Kind of task of the model.
        image: The uploaded image (``name``, ``width``, ``height``).
        event: The worker's ``prediction`` event (``labels``, maybe ``logits``).
        classes: The model's classes (a classifier's output order).

    Returns:
        The rows.
    """
    labels = list(event.get("labels") or [])
    name = str(image["name"])
    if kind == "classification":
        return [class_row(name, labels, event.get("logits"), classes)]
    if kind == "regression":
        return [{"file": name, **{str(lb["label"]): lb.get("value") for lb in labels}}]
    if kind == "semantic":
        return pixel_rows(name, labels, int(image["width"]), int(image["height"]))
    return object_rows(name, labels, int(image["width"]), int(image["height"]))


class _Collector:
    """Takes the worker's events: the rows of each predicted image, the unreadable ones and the progress."""

    def __init__(
        self,
        project_dir: Path,
        kind: str,
        index: list[dict[str, Any]],
        classes: list[str],
        progress: Progress,
    ) -> None:
        """Start collecting.

        Args:
            project_dir: Folder of the project.
            kind: Kind of task of the model.
            index: The uploaded images (the item id is the position).
            classes: The model's classes.
            progress: Progress handle of the job.
        """
        self.rows: list[dict[str, Any]] = []
        self.unreadable = 0
        self._dir, self._kind, self._index, self._classes, self._progress = (
            project_dir,
            kind,
            index,
            classes,
            progress,
        )

    def __call__(self, event: dict[str, Any]) -> None:
        """Take one event (``prediction``, ``skipped`` or ``progress``; others are ignored).

        Args:
            event: A JSON event of the worker.
        """
        kind = event.get("event")
        if kind == "prediction":
            self.rows += rows_of(self._kind, self._index[int(event["id"])], event, self._classes)
        elif kind == "skipped":
            self.unreadable += 1
        elif kind == "progress":
            store(self._dir).update(done=event.get("step", 0), total=event.get("steps", 0))
            self._progress.update(done=event.get("step"), total=event.get("steps"))


def _tell(state: StateStore, message: str) -> None:
    """Keep the worker's last message (shown while it runs).

    Args:
        state: The state file of the batch.
        message: The message.
    """
    state.update(message=message)


def run(runner: TrainingRunner, project: Project, project_dir: Path, progress: Progress) -> None:
    """Body of the job: predict the uploaded images, keep the rows, delete the images.

    Args:
        runner: The training runner (environment, worker processes).
        project: The project.
        project_dir: Folder of the project.
        progress: Progress handle of the job (checked for cancellation).
    """
    state = store(project_dir)
    with state.lock:
        entry = state.read()
        if entry.get("status") != QUEUED:  # cancelled while waiting
            return
        state.update(status=RUNNING, started=now())
    try:
        predictor = runner.predictor(project.id, int(entry["model"]))
        index = _index(project_dir)
        folder = input_dir(project_dir)
        items = [{"id": str(i), "path": str(folder / image["file"])} for i, image in enumerate(index)]
        classes = list(predictor.card.get("classes") or [])
        collector = _Collector(project_dir, predictor.kind, index, classes, progress)
        runner.predict(
            project.id,
            predictor,
            items,
            dict(entry["options"]),
            str(entry.get("device") or "auto"),
            progress,
            collector,
            project_dir / FOLDER / "predict.log",
            partial(_tell, state),
            logits=predictor.kind == "classification",
            worker=WORKER,
        )
        progress.check()
        targets = classes if predictor.kind == "regression" else []
        result = {
            "kind": predictor.kind,
            "model": int(entry["model"]),
            "targets": targets,
            "rows": collector.rows,
        }
        result_file(project_dir).write_text(json.dumps(result), encoding="utf-8")
        state.update(
            status=DONE, finished=now(), rows=len(collector.rows), unreadable=collector.unreadable, message=""
        )
    except Cancelled:
        state.update(status=CANCELLED, finished=now(), message="")
        raise
    except Exception as exc:  # noqa: BLE001 - shown to the person
        LOG.exception("The batch prediction of project %s failed", project.id)
        state.update(status=FAILED, error=readable_error(exc), finished=now(), message="")
        raise RecordedFailure from exc
    finally:
        remove_tree(input_dir(project_dir))


def columns(result: dict[str, Any]) -> list[str]:
    """The columns of the CSV of a result.

    Args:
        result: The saved result (``kind``, ``targets``).

    Returns:
        The column keys, in order.
    """
    kind = result.get("kind")
    if kind == "classification":
        return list(CLASS_COLUMNS)
    if kind == "regression":
        return ["file", *result.get("targets", [])]
    return list(PIXEL_COLUMNS if kind == "semantic" else BOX_COLUMNS)


def csv_bytes(project_dir: Path, lang: str) -> bytes:
    """The CSV of the last batch.

    Args:
        project_dir: Folder of the project.
        lang: ``pt`` or ``en`` (the titles, the separator and the decimal mark).

    Returns:
        The CSV file (UTF-8 with a byte order mark).

    Raises:
        CodedError: ``batch_prediction_no_result`` when no batch finished.
    """
    path = result_file(project_dir)
    if not path.exists():
        raise CodedError("batch_prediction_no_result", "No batch prediction has finished.")
    result = json.loads(path.read_text(encoding="utf-8"))
    keys = columns(result)
    fixed = set(BOX_COLUMNS) | set(CLASS_COLUMNS) | set(PIXEL_COLUMNS)
    titles = [translate(f"export.batch.{k}", lang) if k in fixed else k for k in keys]
    return write_rows([titles, *[[row.get(k) for k in keys] for row in result["rows"]]], lang)
