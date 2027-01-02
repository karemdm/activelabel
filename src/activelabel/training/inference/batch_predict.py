"""Prediction of a batch of images with a saved model, as a CSV (#970).

The images (files or ``.zip`` archives) are uploaded to a folder of the project, outside its images: they are
never added to it. A job of the global queue runs the model on them with the same worker as the
pre-annotation (``workers/predict.py``: the same resize, tiles and test-time augmentation), keeps one row per
image or per object, and deletes the uploaded images when it ends or fails. A batch canceled, or cut by a stop
of the app, keeps its images and the rows already made (:mod:`activelabel.jobs.done_parts`): it goes on with
the images left (:func:`resume`) or is discarded. The CSV is written when it is downloaded, in the language
of the person (:mod:`activelabel.training.runs.csv`).

One batch at a time per project; its state is ``batch_predictions.json``.
"""

from __future__ import annotations

import json
import logging
import math
import shutil
import time
import zipfile
from functools import partial
from pathlib import Path
from typing import IO, Any

from activelabel.core.constants import CANCELLED, DONE, FAILED, QUEUED, RUNNING, UNFINISHED
from activelabel.core.errors import CodedError, ConflictError, NotFoundError
from activelabel.core.storage import now, write_text
from activelabel.i18n import translate
from activelabel.images.ingest import IMAGE_EXTENSIONS, MAX_ZIP_BYTES, MAX_ZIP_ENTRIES, read_image
from activelabel.jobs import done_parts
from activelabel.jobs.jobs import Cancelled, Progress, RecordedFailure, failure_fields
from activelabel.jobs.state_store import StateStore
from activelabel.jobs.tool_job import JobRunning, ToolJob, tell_message
from activelabel.preannotate import options as preannotate_options
from activelabel.preannotate.run import decode_mask
from activelabel.training.catalog import public_models
from activelabel.training.environment.shell import remove_tree
from activelabel.training.runs.csv import write_rows
from activelabel.training.runs.runner import TrainingRunner
from activelabel.workspace.projects import Project

LOG = logging.getLogger(__name__)
INTERRUPTED = "interrupted"  # error of a batch the queue lost (a stop of the app, see ``ToolJob``)
KIND = "batch_prediction"
WORKER = "batch_predict"  # name of the worker process (what canceling kills)
STATE_FILE = "batch_predictions.json"
FOLDER = "batch_predict"
MAX_FILES = 20_000
MAX_REJECTED = 200
TOP = 3  # classes of a classifier written per image, whatever their confidence (#4529)
OBJECT_KINDS = ("detection", "instance", "keypoints", "obb")
BOX_COLUMNS = ("file", "class", "confidence", "x_min", "y_min", "x_max", "y_max")
CLASS_COLUMNS = ("file", "class", "confidence", "class_2", "confidence_2", "class_3", "confidence_3")
PIXEL_COLUMNS = ("file", "class", "pixels")


#: The state file of the batch predictions of a project.
store = partial(StateStore, file_name=STATE_FILE)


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


def parts_dir(project_dir: Path) -> Path:
    """Folder of the rows already made (:mod:`activelabel.jobs.done_parts`), deleted with the images.

    Args:
        project_dir: Folder of the project.

    Returns:
        The folder.
    """
    return input_dir(project_dir) / "done"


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
        JobRunning: ``batch_prediction_running``.
    """
    if lifecycle(project_dir).state(runner).get("status") in UNFINISHED:
        raise JobRunning("batch_prediction_running", "A batch is being predicted: wait for it or cancel it.")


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
    store(project_dir).update(uploading=True)  # before the files: reading the state must not delete them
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
    write_text(folder / "index.json", json.dumps(index))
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
        confidence: Lowest confidence of an object kept (when None: the model's suggestion, else the default
            of its kind, lower for an open-vocabulary model, as in the pre-annotation). A classifier's rows
            list its best classes whatever their confidence (:func:`class_row`).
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
        public_models.suggested_confidence(predictor.card),
        preannotate_options.trained_tiles(predictor.card),
        bool(predictor.card.get("open_vocabulary")),  # its confidence starts lower (#4529)
    )
    result_file(project_dir).unlink(missing_ok=True)
    return _queue(runner, project, project_dir, model, predictor.kind, options, device, waiting)


def _queue(
    runner: TrainingRunner,
    project: Project,
    project_dir: Path,
    model: int,
    kind: str,
    options: dict[str, Any],
    device: str,
    waiting: int,
) -> dict[str, Any]:
    """Save the batch as queued and put it in the global queue.

    Args:
        runner: The training runner.
        project: The project.
        project_dir: Folder of the project.
        model: Number of the saved model.
        kind: Kind of task of the model.
        options: The resolved settings.
        device: Where the model runs.
        waiting: The uploaded images.

    Returns:
        The state, queued.

    Raises:
        JobRunning: ``batch_prediction_running``.
    """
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
        kind=kind,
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


def resumable(data: dict[str, Any]) -> bool:
    """Whether a batch can go on with the images it did not reach: canceled, or cut by a stop of the app.

    Args:
        data: The state of the batch.

    Returns:
        True for such a batch (its images are kept until it goes on or is discarded).
    """
    status = data.get("status")
    return status == CANCELLED or (status == FAILED and data.get("error") == INTERRUPTED)


def left(project_dir: Path, data: dict[str, Any]) -> int:
    """How many uploaded images a stopped batch has not predicted yet.

    Args:
        project_dir: Folder of the project.
        data: The state of the batch.

    Returns:
        The images left (0 for a batch that cannot go on).
    """
    if not resumable(data) or not data.get("model"):
        return 0
    sig = done_parts.signature(int(data["model"]), dict(data.get("options") or {}))
    waiting = len(_index(project_dir))
    return max(waiting - done_parts.count(parts_dir(project_dir), sig), 0) if waiting else 0


def resume(runner: TrainingRunner, project: Project, project_dir: Path) -> dict[str, Any]:
    """Queue again a stopped batch, with its model and settings: it predicts only the images left.

    Args:
        runner: The training runner.
        project: The project.
        project_dir: Folder of the project.

    Returns:
        The state, queued.

    Raises:
        ConflictError: ``batch_prediction_not_resumable`` for a batch that is not stopped or whose images
            are gone.
        JobRunning: ``batch_prediction_running``.
    """
    data = lifecycle(project_dir).state(runner)
    waiting = len(_index(project_dir))
    if not resumable(data) or not waiting or not data.get("model"):
        raise ConflictError(
            "batch_prediction_not_resumable", "Only a canceled or interrupted batch can be continued."
        )
    kind, options = str(data.get("kind") or ""), dict(data.get("options") or {})
    device = str(data.get("device") or "auto")
    return _queue(runner, project, project_dir, int(data["model"]), kind, options, device, waiting)


def state_of(runner: TrainingRunner, project_dir: Path) -> dict[str, Any]:
    """The state as the interface shows it; images left by a job that ended without its cleanup are deleted.

    Args:
        runner: The training runner.
        project_dir: Folder of the project.

    Returns:
        The state (``waiting``: images uploaded and not predicted yet; ``left``: those a stopped batch can
        still predict when it goes on; ``result``: whether a CSV can be downloaded).
    """
    data = lifecycle(project_dir).state(runner)
    if data.get("status") in (DONE, FAILED) and not data.get("uploading") and not resumable(data):
        remove_tree(input_dir(project_dir))  # a job that ended without its cleanup
    waiting = len(_index(project_dir)) if data.get("status") not in UNFINISHED else 0
    result = result_file(project_dir).exists()
    return {**data, "waiting": waiting, "left": left(project_dir, data), "result": result}


def cancel(runner: TrainingRunner, project_id: int, project_dir: Path) -> dict[str, Any]:
    """Cancel the batch; its images and the rows already made are kept, so it can go on (:func:`resume`).

    Args:
        runner: The training runner.
        project_id: Id of the project.
        project_dir: Folder of the project.

    Returns:
        The state.
    """
    return lifecycle(project_dir).cancel(runner, project_id)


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

    The row ranks every class of the model, so it lists the :data:`TOP` best whatever their confidence: the
    minimum confidence is a setting of the object kinds only (the dialog asks it only of them), and a
    classifier's row always says what the model found most likely (#4529). Without the logits (a worker
    that did not send them) the row has the one label the worker kept, or none.

    Args:
        name: The file name.
        labels: The predicted labels (one, or none under the confidence): used only without ``logits``.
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
    """Takes the worker's events: the rows of each predicted image, the unreadable ones and the progress.

    The rows are kept by image and written into the parts of the batch (:mod:`activelabel.jobs.done_parts`)
    at least every :data:`~activelabel.jobs.done_parts.PART_SECONDS`, so a batch cut short loses little;
    those an earlier attempt kept count from the start.
    """

    def __init__(
        self,
        project_dir: Path,
        kind: str,
        index: list[dict[str, Any]],
        classes: list[str],
        progress: Progress,
        sig: str,
    ) -> None:
        """Start collecting, from what the parts of the batch already hold.

        Args:
            project_dir: Folder of the project.
            kind: Kind of task of the model.
            index: The uploaded images (the item id is the position).
            classes: The model's classes.
            progress: Progress handle of the job.
            sig: The signature of the batch (:func:`activelabel.jobs.done_parts.signature`).
        """
        self.parts = parts_dir(project_dir)
        self.sig = sig
        self.done, self.unreadable = done_parts.kept(self.parts, sig)
        self.kept = len(set(self.done) | self.unreadable)
        self._fresh: dict[str, list[dict[str, Any]]] = {}
        self._fresh_unreadable: list[str] = []
        self._saved_at = time.monotonic()
        self._dir, self._kind, self._index, self._classes, self._progress = (
            project_dir,
            kind,
            index,
            classes,
            progress,
        )

    def left(self) -> list[int]:
        """The positions of the uploaded images no attempt settled yet.

        Returns:
            The positions, in upload order.
        """
        settled = set(self.done) | self.unreadable
        return [i for i in range(len(self._index)) if str(i) not in settled]

    def __call__(self, event: dict[str, Any]) -> None:
        """Take one event (``prediction``, ``skipped`` or ``progress``; others are ignored).

        Args:
            event: A JSON event of the worker.
        """
        kind = event.get("event")
        if kind == "prediction":
            image_id = str(event["id"])
            self._fresh[image_id] = self.done[image_id] = rows_of(
                self._kind, self._index[int(image_id)], event, self._classes
            )
        elif kind == "skipped":
            self.unreadable.add(str(event["id"]))
            self._fresh_unreadable.append(str(event["id"]))
        elif kind == "progress":
            done = self.kept + int(event.get("step") or 0)
            total = self.kept + int(event.get("steps") or 0)
            store(self._dir).update(done=done, total=total)
            self._progress.update(done=done, total=total)
        if time.monotonic() - self._saved_at >= done_parts.PART_SECONDS:
            self.save()

    def save(self) -> None:
        """Write the rows not kept yet into a part of the batch."""
        done_parts.save(self.parts, self.sig, self._fresh, self._fresh_unreadable)
        self._fresh, self._fresh_unreadable = {}, []
        self._saved_at = time.monotonic()

    def rows(self) -> list[dict[str, Any]]:
        """The rows of every predicted image, in upload order (as a batch never cut gives them).

        Returns:
            The rows.
        """
        return [row for i in range(len(self._index)) for row in self.done.get(str(i), [])]


def run(runner: TrainingRunner, project: Project, project_dir: Path, progress: Progress) -> None:
    """Body of the job: predict the uploaded images not predicted yet, keep the rows, delete the images.

    A cancel (also by closing the app) keeps the images and the rows already made, so the batch can go on
    with the rest (:func:`resume`); a finished or failed batch deletes them.

    Args:
        runner: The training runner (environment, worker processes).
        project: The project.
        project_dir: Folder of the project.
        progress: Progress handle of the job (checked for cancellation).
    """
    state = store(project_dir)
    with state.lock:
        entry = state.read()
        if entry.get("status") != QUEUED:  # canceled while waiting
            return
        state.update(status=RUNNING, started=now())
    collector: _Collector | None = None
    try:
        predictor = runner.predictor(project.id, int(entry["model"]))
        index = _index(project_dir)
        folder = input_dir(project_dir)
        classes = list(predictor.card.get("classes") or [])
        sig = done_parts.signature(int(entry["model"]), dict(entry["options"]))
        collector = _Collector(project_dir, predictor.kind, index, classes, progress, sig)
        items = [{"id": str(i), "path": str(folder / index[i]["file"])} for i in collector.left()]
        state.update(done=collector.kept, total=len(index))
        if items:
            runner.predict(
                project.id,
                predictor,
                items,
                dict(entry["options"]),
                str(entry.get("device") or "auto"),
                progress,
                collector,
                project_dir / FOLDER / "predict.log",
                partial(tell_message, state),
                logits=predictor.kind == "classification",
                worker=WORKER,
            )
        progress.check()
        targets = classes if predictor.kind == "regression" else []
        rows = collector.rows()
        result = {"kind": predictor.kind, "model": int(entry["model"]), "targets": targets, "rows": rows}
        write_text(result_file(project_dir), json.dumps(result))
        state.update(
            status=DONE,
            finished=now(),
            rows=len(rows),
            unreadable=len(collector.unreadable),
            message="",
            done=len(index),
        )
        remove_tree(input_dir(project_dir))
    except Cancelled:
        if collector is not None:
            collector.save()
        state.update(status=CANCELLED, finished=now(), message="")
        raise
    except Exception as exc:  # noqa: BLE001 - shown to the person
        LOG.exception("The batch prediction of project %s failed", project.id)
        state.update(status=FAILED, **failure_fields(exc), finished=now(), message="")
        remove_tree(input_dir(project_dir))
        raise RecordedFailure from exc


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
        raise NotFoundError("batch_prediction_no_result", "No batch prediction has finished.")
    result = json.loads(path.read_text(encoding="utf-8"))
    keys = columns(result)
    fixed = set(BOX_COLUMNS) | set(CLASS_COLUMNS) | set(PIXEL_COLUMNS)
    titles = [translate(f"export.batch.{k}", lang) if k in fixed else k for k in keys]
    return write_rows([titles, *[[row.get(k) for k in keys] for row in result["rows"]]], lang)
