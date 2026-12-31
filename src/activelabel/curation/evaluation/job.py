"""The job that evaluates a saved model on one part of a dataset version, in FiftyOne (global queue; #611).

It lives next to the label check (:mod:`activelabel.curation.label_check.job`), whose way of working it
follows: it predicts with the model in the training environment, writes the predictions into the project's
FiftyOne dataset and lets FiftyOne compare them with the ground truth (:mod:`evaluation_fiftyone`). Phases:
``environment``, ``predicting`` (the worker ``predict.py`` runs the model on the images of the part that have
labels; canceling kills it) and ``fiftyone``.

The state is one file, ``evaluations.json``: ``{"models": {"<N>": entry}}``, an entry per model with the
job's fields (``status``, ``job``, ``device``, ``phase``, ``done``, ``total``, ``version``, ``part``,
``fold``, ``tta``, ``error``...) and, once one finished, its ``result``. A new run that is canceled or fails
leaves the previous ``result``. Only one evaluation runs at a time in a project. With ``tta`` (test-time
augmentation, #325; off by default and absent from older entries) the model also predicts on the mirror image
of every image and the answers are merged, as in a pre-annotation; the result records it. A model trained on
tiles (#331) predicts on tiles of the same size and overlap, as its pre-annotation does by default; the result
records the tile size (``tiles``, 0 for whole images). An evaluation canceled, or cut by a stop of the app,
keeps what it predicted (:mod:`activelabel.curation.evaluation.resume`): :func:`resume` goes on with the
images left and gives the same metrics as an evaluation never cut.
"""

from __future__ import annotations

import logging
from functools import partial
from pathlib import Path
from typing import Any

from activelabel.core import optional
from activelabel.core.constants import CANCELLED, DONE, FAILED, QUEUED, RUNNING, UNFINISHED
from activelabel.core.errors import ConflictError
from activelabel.core.storage import RUN_CONFIG_FILE, now
from activelabel.curation.evaluation import fiftyone as evaluation_fiftyone
from activelabel.curation.evaluation import objects as object_metrics
from activelabel.curation.evaluation import parts, regression, resume, semantic
from activelabel.curation.runs import fiftyone_runs
from activelabel.datasets.store import DatasetStore
from activelabel.fiftyone_bridge import datasets as bridge_datasets
from activelabel.fiftyone_bridge import push
from activelabel.images.manifest import Manifest
from activelabel.jobs import done_parts
from activelabel.jobs.jobs import Cancelled, Progress, RecordedFailure, readable_error
from activelabel.jobs.state_store import StateStore
from activelabel.jobs.tool_job import JobRunning, ToolJob, cancel_tool
from activelabel.labels.model import Label, image_values, load_annotations
from activelabel.labels.provenance import teaches
from activelabel.labels.tasks import Task
from activelabel.preannotate import options as preannotate_options
from activelabel.preannotate import run as preannotate
from activelabel.training.catalog import public_models
from activelabel.training.environment.shell import remove_tree
from activelabel.training.models.store import ModelStore
from activelabel.training.runs.config import RunConfig
from activelabel.training.runs.runner import TrainingRunner
from activelabel.training.workers.scores import DETECTION_KINDS, EVAL_SCORE_THRESH
from activelabel.workspace.projects import Project
from activelabel.workspace.tasks_store import TaskStore

LOG = logging.getLogger(__name__)
KIND = "evaluation"
STATE_FILE = "evaluations.json"
#: The ``part`` of an evaluation made on the images of a task instead of a part of a version (#4204).
TASK_PART = "task"
WORKER = "evaluate"  # name of the worker process (what canceling kills; the label check has its own)
#: Lowest confidence of a prediction kept for a model with one answer per image: low, so the metrics see the
#: doubtful predictions too. A detector keeps every one (``EVAL_SCORE_THRESH``, as in its training).
CONFIDENCE = 0.05
#: The metric each kind of evaluation puts in its Activity line (its key in ``result["metrics"]``).
HEADLINE_METRIC = {
    "classification": "accuracy",
    "regression": "r2",
    "keypoints": "oks",
    "semantic": "miou",
    "detection": "map",
}


def confidence_for(kind: str) -> float:
    """The lowest confidence a prediction needs to count in the evaluation of a model.

    Args:
        kind: The kind of the model (``detection``, ``classification``...).

    Returns:
        ``EVAL_SCORE_THRESH`` (no minimum) for a detector, as in its training run, and for a semantic
        segmentation model (every pixel keeps the class the model gave it); ``CONFIDENCE`` for the others.
    """
    return EVAL_SCORE_THRESH if kind in (*DETECTION_KINDS, "semantic") else CONFIDENCE


def object_threshold(card: dict[str, Any]) -> tuple[float, str]:
    """The confidence the precision, recall and F1 of objects are counted at (#1761).

    Args:
        card: The saved model's card (``suggested_threshold``, absent on older and public models).

    Returns:
        ``(threshold, source)``: the confidence the model's validation suggested (``validation``, the default
        of its pre-annotation), else :data:`objects.DEFAULT_THRESHOLD` (``default``).
    """
    suggested = public_models.suggested_confidence(card)
    if suggested is None:
        return object_metrics.DEFAULT_THRESHOLD, "default"
    return suggested, "validation"


#: The evaluations file of a project.
store = partial(StateStore, file_name=STATE_FILE)


def entry_of(project_dir: Path, model: int) -> dict[str, Any]:
    """The saved entry of one model.

    Args:
        project_dir: Folder of the project.
        model: Number of the saved model.

    Returns:
        Its job fields and ``result``; ``{}`` when the model was never evaluated.
    """
    entry = store(project_dir).read().get("models", {}).get(str(model), {})
    return entry if isinstance(entry, dict) else {}


def _patch(project_dir: Path, model: int, **fields: Any) -> dict[str, Any]:
    """Change some fields of one model's entry and save the file.

    Args:
        project_dir: Folder of the project.
        model: Number of the saved model.
        **fields: The fields to set.

    Returns:
        The entry after the change.
    """
    state = store(project_dir)
    with state.lock:
        models = dict(state.read().get("models", {}))
        entry = {**models.get(str(model), {}), **fields}
        models[str(model)] = entry
        state.update(models=models)
    return entry


def lifecycle(project_dir: Path, model: int) -> ToolJob:
    """The lifecycle of the evaluation of one model (its entry in ``evaluations.json``).

    Args:
        project_dir: Folder of the project.
        model: Number of the saved model.

    Returns:
        The lifecycle.
    """
    return ToolJob(
        store(project_dir).lock,
        partial(entry_of, project_dir, model),
        partial(_patch, project_dir, model),
        WORKER,
        "evaluation_running",
    )


def active_model(project_dir: Path) -> int | None:
    """The model being evaluated now (queued or running), if any.

    Args:
        project_dir: Folder of the project.

    Returns:
        The model number, or None.
    """
    for number, entry in store(project_dir).read().get("models", {}).items():
        if isinstance(entry, dict) and entry.get("status") in UNFINISHED:
            return int(number)
    return None


def trained_fold(project_dir: Path, card: dict[str, Any]) -> int | str | None:
    """The fold of a K-fold version the model was trained on.

    Args:
        project_dir: Folder of the project.
        card: The card of the saved model (``fold``; an older card has it only in its ``config.yaml``).

    Returns:
        The fold index of a fold model, ``"all"`` for a model trained on every fold, None otherwise (a
        version without folds, or a public model).
    """
    if "fold" in card:
        return card["fold"]
    number = card.get("number")
    if card.get("source") == "public" or number is None:
        return None
    path = ModelStore(project_dir).path(int(number)) / RUN_CONFIG_FILE
    if not path.exists():
        return None
    return RunConfig.from_yaml(path.read_text(encoding="utf-8")).fold


def target(
    project_dir: Path, card: dict[str, Any], version: int | None, part: str | None, fold: int | None
) -> tuple[int, str, int | None, list[str], int]:
    """What to evaluate on: the dataset version, its part (and fold) and the image ids.

    Without a version it is the one the model was trained on, also when that was deleted (its parts are
    kept, #1827), or the newest one for a model with no version in the project (public or imported); without
    a part it is ``test`` when that has images, else ``val`` (of fold 0 in a K-fold version). On the K-fold
    version it was trained on, a fold model is evaluated only on the validation part of its own fold (it never
    saw those images), and a model trained on every fold only on the test part. On another version the images
    the model learned from are left out (see :mod:`activelabel.curation.evaluation.parts`).

    Args:
        project_dir: Folder of the project.
        card: The card of the saved model.
        version: The version asked for, or None.
        part: ``train``, ``val`` or ``test``, or None.
        fold: The fold of a K-fold version, or None.

    Returns:
        ``(version, part, fold, image ids, images left out because the model learned from them)``.

    Raises:
        DatasetNotFound: the version asked for does not exist.
        CodedError: ``no_dataset_version`` when the project has none; ``evaluation_version_deleted`` (the
            model's version was deleted before its parts were kept); ``evaluation_all_learned``;
            ``evaluation_fold_only_own`` (a fold model asked for another part or fold),
            ``evaluation_needs_test_part`` (a model trained on every fold, and the version has no test
            part); a part or fold that does not fit the version.
    """
    datasets = DatasetStore(project_dir)
    own = parts.own_version(datasets, card)
    number = own if version is None else version
    if number is None:
        versions: list[int] = [v["version"] for v in datasets.versions(stale=False)]
        if not versions:
            raise ConflictError(
                "no_dataset_version", "Create a data split first (Data split step): it holds the test part."
            )
        number = versions[0]
    ids_of = datasets.kept_image_ids if number == own else datasets.image_ids  # its own may be deleted
    folds = (datasets.read_kept(number) if number == own else datasets.read(number)).get("folds")
    trained = trained_fold(project_dir, card) if folds is not None and number == own else None
    if isinstance(trained, int):  # it learned from every image but those of its own fold's validation part
        if part not in (None, "val") or fold not in (None, trained):
            raise ConflictError(
                "evaluation_fold_only_own",
                f"A model of fold {trained} is evaluated only on the validation part of that fold.",
                fold=trained,
            )
        part, fold = "val", trained
    elif trained == "all":  # it learned from every fold: only the test part is new to it
        if not ids_of(number, "test") or part not in (None, "test"):
            raise ConflictError(
                "evaluation_needs_test_part",
                "This model learned from every fold: it can be evaluated only on a test part, "
                "and this version has none.",
            )
        part = "test"
    if part is None:
        part = "test" if ids_of(number, "test") else "val"
    if folds is not None and part != "test" and fold is None:
        fold = 0
    ids, left_out = parts.part_ids(datasets, card, number, part, fold)
    return number, part, fold, ids, left_out


def evaluable(project_dir: Path, task: Task, ids: list[str]) -> list[dict[str, str]]:
    """The images among ``ids`` that can be evaluated: active, reviewed by a person and with a file.

    A classification image needs its class, a regression image at least one value a person gave or
    accepted; for objects an image reviewed with no objects counts (a model that finds objects there is
    wrong). An image with a label accepted in a batch and not checked (``accepted_batch``) is a model's own
    guess and never measures a model (#4162).

    Args:
        project_dir: Folder of the project.
        task: Task of the project.
        ids: Image ids of the part.

    Returns:
        ``[{"id", "path"}]`` with absolute paths, in the order of ``ids``.
    """
    annotations = load_annotations(project_dir)
    images: dict[str, list[Label]] = annotations.images if annotations else {}
    if task is Task.CLASSIFICATION:
        reviewed = preannotate.annotated_ids(images, ids) - preannotate.empty_ids(images, ids)
    elif task is Task.REGRESSION:
        reviewed = {
            i for i in ids if preannotate.image_state(images, i) == "human" and image_values(images[i])[0]
        }
    else:
        reviewed = {i for i in ids if preannotate.image_state(images, i) == "human"}
    manifest = Manifest(project_dir)
    active = {record.id: record for record in manifest.active()}
    items = []
    for image_id in ids:
        record = active.get(image_id)
        path = manifest.file_path(record) if record is not None else None
        checked = teaches(images.get(image_id, []), False)
        if image_id in reviewed and checked and path is not None and path.exists():
            items.append({"id": image_id, "path": str(path.resolve())})
    return items


def task_target(project_dir: Path, card: dict[str, Any], task_id: int) -> tuple[str, list[str], int]:
    """The images of a task to evaluate a model on, without the ones it learned from (#4204).

    Args:
        project_dir: Folder of the project.
        card: The card of the saved model.
        task_id: The task.

    Returns:
        ``(name of the task, image ids, images left out because the model learned from them)``.

    Raises:
        TaskNotFound: unknown task.
        CodedError: ``evaluation_version_deleted``, ``evaluation_task_all_learned``
            (:func:`activelabel.curation.evaluation.parts.task_ids`).
    """
    task = TaskStore(project_dir).get(task_id)
    ids, left_out = parts.task_ids(DatasetStore(project_dir), card, task)
    return task.name, ids, left_out


def _no_images(task_name: str | None, version: int | None, part: str) -> ConflictError:
    """The refusal of an evaluation with no image a person labeled or reviewed.

    Args:
        task_name: The task evaluated on, or None for a part of a version.
        version: The version.
        part: The part.

    Returns:
        ``no_images_in_task`` or ``no_images_in_part``.
    """
    if task_name is not None:
        return ConflictError(
            "no_images_in_task", "No image of this task has labels a person gave or reviewed.", task=task_name
        )
    return ConflictError(
        "no_images_in_part", "No image of this part has labels a person reviewed.", version=version, part=part
    )


def start(
    runner: TrainingRunner,
    project: Project,
    project_dir: Path,
    model: int,
    device: str = "auto",
    version: int | None = None,
    part: str | None = None,
    fold: int | None = None,
    tta: bool = False,
    task: int | None = None,
) -> dict[str, Any]:
    """Queue the evaluation of a model (one at a time in a project).

    On a task (#4204) it is evaluated on the images of the task that a person labeled or reviewed, the same
    way as on a part of a version, without the images it learned from.

    Args:
        runner: The training runner (its queue holds the heavy jobs of every project).
        project: The project.
        project_dir: Folder of the project.
        model: Number of the saved model.
        device: Where the model runs (``auto``, ``cpu``, ``cuda:N`` or ``mps``): the job's lane.
        version: The dataset version to evaluate on (default: the one the model was trained on).
        part: ``train``, ``val`` or ``test`` (default: ``test`` when it has images, else ``val``).
        fold: The fold of a K-fold version (default 0 for ``val``).
        tta: Predict with test-time augmentation (the image and its mirror image, merged).
        task: A task to evaluate on instead of a part of a version (then ``version``, ``part`` and
            ``fold`` are not given).

    Returns:
        The model's entry in ``evaluations.json``, queued.

    Raises:
        CodedError: ``evaluation_task_unsupported``, ``evaluation_running``,
            ``no_dataset_version``, ``no_images_in_part``, ``no_images_in_task``, a part or fold that does not
            fit the version, ``evaluation_task_all_learned``.
        TaskNotFound: unknown task.
        DatasetNotFound: the version does not exist.
        ModelNotFound: unknown model.
        RunnerError: a model that cannot predict on this project (see ``TrainingRunner.predictor``).
    """
    evaluation_fiftyone.refuse(project.task, by_pixels=True)  # the task; shapely once the model is known
    card = ModelStore(project_dir).get(model)
    predictor = runner.predictor(project.id, model)  # refused now rather than in the queue
    evaluation_fiftyone.refuse(project.task, predictor.kind == "semantic")
    name = None
    if task is not None:
        name, ids, left_out = task_target(project_dir, card, task)
        version, part, fold = None, TASK_PART, None
    else:
        version, part, fold, ids, left_out = target(project_dir, card, version, part, fold)
    images = len(evaluable(project_dir, project.task, ids))
    if not images:
        raise _no_images(name, version, part)
    remove_tree(resume.parts_dir(project_dir, model))  # a new evaluation predicts every image again
    where = {"version": version, "part": part, "fold": fold, "task": task, "task_name": name}
    return _queue(runner, project, project_dir, model, device, where, tta, images, left_out)


def _queue(
    runner: TrainingRunner,
    project: Project,
    project_dir: Path,
    model: int,
    device: str,
    where: dict[str, Any],
    tta: bool,
    images: int,
    left_out: int,
) -> dict[str, Any]:
    """Save the evaluation as queued and put it in the global queue.

    Args:
        runner: The training runner.
        project: The project.
        project_dir: Folder of the project.
        model: Number of the saved model.
        device: Where the model runs: the job's lane.
        where: ``{version, part, fold, task, task_name}``: the part of a version, or the task (#4204; ``part``
            is :data:`TASK_PART`, ``version`` and ``fold`` None), to evaluate on.
        tta: Predict with test-time augmentation.
        images: How many images can be evaluated.
        left_out: Images left out because the model learned from them.

    Returns:
        The model's entry, queued.

    Raises:
        JobRunning: ``evaluation_running``.
    """
    state = store(project_dir)
    with state.lock:  # the job starts only after its id is saved (it reads the state first)
        busy = active_model(project_dir)
        if busy is not None:
            raise JobRunning("evaluation_running", "Another model is being evaluated.", model=busy)
        enqueue = partial(
            runner.enqueue_tool,
            project.id,
            KIND,
            partial(run, runner, project, project_dir, model),
            {"model": model},
            device=device,
            on_cancel=partial(cancel, runner, project.id, project_dir, model),
        )
        return lifecycle(project_dir, model).start(
            runner,
            enqueue,
            device=device,
            **where,
            tta=tta,
            images=images,
            left_out=left_out,
            created=now(),
            started="",
            finished="",
            error="",
            phase="",
            done=0,
            total=0,
            message="",
        )


def resume_evaluation(
    runner: TrainingRunner, project: Project, project_dir: Path, model: int
) -> dict[str, Any]:
    """Queue again a stopped evaluation, with its part and settings: it predicts only the images left.

    One stopped before it kept anything predicts every image again.

    Args:
        runner: The training runner.
        project: The project.
        project_dir: Folder of the project.
        model: Number of the saved model.

    Returns:
        The model's entry, queued.

    Raises:
        ConflictError: ``evaluation_not_resumable`` for an evaluation that is not canceled or interrupted;
            ``no_images_in_part`` and the errors of :func:`target` when its part changed.
        JobRunning: ``evaluation_running``.
        ModelNotFound: unknown model.
    """
    entry = lifecycle(project_dir, model).state(runner)
    if not resume.resumable(entry) or "version" not in entry:
        raise ConflictError(
            "evaluation_not_resumable", "Only a canceled or interrupted evaluation can be continued."
        )
    card = ModelStore(project_dir).get(model)
    name, task = None, entry.get("task")
    if task is not None:
        name, ids, left_out = task_target(project_dir, card, int(task))
        version, part, fold = None, TASK_PART, None
    else:
        version, part, fold, ids, left_out = target(
            project_dir, card, int(entry["version"]), str(entry["part"]), entry.get("fold")
        )
    images = len(evaluable(project_dir, project.task, ids))
    if not images:
        raise _no_images(name, version, part)
    device, tta = str(entry.get("device") or "auto"), bool(entry.get("tta"))
    where = {"version": version, "part": part, "fold": fold, "task": task, "task_name": name}
    return _queue(runner, project, project_dir, model, device, where, tta, images, left_out)


def state_of(runner: TrainingRunner, project_dir: Path, model: int) -> dict[str, Any]:
    """The entry as the interface shows it (one left queued or running by a previous start is interrupted).

    Args:
        runner: The training runner.
        project_dir: Folder of the project.
        model: Number of the saved model.

    Returns:
        The saved entry (``{}`` before the first evaluation) with ``active``: the model being evaluated
        now (any), or None; a queued one also has ``queue_position`` (1 for the next job of its lane); its
        ``result`` has ``version_deleted`` when it names a version (#1827); the ``boxes`` of the worst images
        are left out (:func:`image_note` gives them one image at a time, #2545) and each note has the ``name``
        of its image while the project still has it; ``left`` is how many images a stopped evaluation
        can still predict when it goes on (0 when it cannot, #3437).
    """
    entry = lifecycle(project_dir, model).state(runner)
    if entry.get("status") == QUEUED and entry.get("job"):
        entry = {**entry, "queue_position": runner.scheduler.position(str(entry["job"]))}
    result = entry.get("result")
    if isinstance(result, dict):
        shown = dict(result)
        if isinstance(result.get("version"), int):  # a task has none (#4204)
            shown["version_deleted"] = not DatasetStore(project_dir).exists(result["version"])
        if "worst_notes" in result:
            # a classification keeps a note for every wrong image (#4107): the list needs only the worst ones
            worst = set(result.get("worst") or [])
            notes = {i: n for i, n in result["worst_notes"].items() if i in worst}
            names = worst_names(project_dir, list(notes))
            shown["worst_notes"] = {
                i: {
                    **{k: v for k, v in n.items() if k != "boxes"},
                    **({"name": names[i]} if i in names else {}),
                }
                for i, n in notes.items()
            }
        entry = {**entry, "result": shown}
    return {**entry, "active": active_model(project_dir), "left": resume.left(project_dir, model, entry)}


def worst_names(project_dir: Path, ids: list[str]) -> dict[str, str]:
    """The file names of the worst images that the project still has.

    Args:
        project_dir: Folder of the project.
        ids: The images.

    Returns:
        The name of each image found.
    """
    manifest = Manifest(project_dir)
    return {i: manifest.get(i).name for i in ids if manifest.has(i)}


def image_note(project_dir: Path, model: int, image_id: str) -> dict[str, Any] | None:
    """What the evaluation of a model found on one of its worst images (#2545).

    Args:
        project_dir: Folder of the project.
        model: Number of the saved model.
        image_id: Id of the image.

    Returns:
        ``{"kind", "note"}``: the kind of evaluation and the note of the image (``fp``, ``fn`` and the
        ``boxes`` of an objects evaluation; ``truth``, ``prediction`` and ``score`` of a classification, which
        has a note for every wrong image, #4107); None when the saved result has no note of the image.
    """
    result = entry_of(project_dir, model).get("result") or {}
    note = (result.get("worst_notes") or {}).get(image_id)
    return {"kind": result["kind"], "note": note} if note is not None else None


#: Cancel a queued or running evaluation (its worker is killed; the previous result stays).
cancel = partial(cancel_tool, lifecycle)


def summary(result: dict[str, Any]) -> dict[str, Any]:
    """What the job records of a finished evaluation, for the Activity page (#3583).

    Args:
        result: The result of the evaluation (``kind``, ``version``, ``part``, ``images``, ``metrics``).

    Returns:
        ``{version, part, images, metric, value}``: where it was measured and the main metric of its kind
        (``value`` is None when the result has no number for it), with ``task_name`` on a task (#4204).
    """
    metric = HEADLINE_METRIC.get(str(result.get("kind")), "")
    value = (result.get("metrics") or {}).get(metric)
    shown = {
        "version": result.get("version"),
        "part": result.get("part"),
        "images": result.get("images"),
        "metric": metric,
        "value": value if isinstance(value, (int, float)) else None,
    }
    if result.get("task_name"):
        shown["task_name"] = result["task_name"]
    return shown


def run(
    runner: TrainingRunner, project: Project, project_dir: Path, model: int, progress: Progress
) -> dict[str, Any] | None:
    """Body of the job: predict on the images of the part, then evaluate them in FiftyOne.

    Args:
        runner: The training runner (environment, worker processes).
        project: The project.
        project_dir: Folder of the project.
        model: Number of the saved model.
        progress: Progress handle of the job (checked for cancellation).

    Returns:
        The :func:`summary` of the result, which the job keeps; None when the evaluation was canceled while
        it waited.
    """
    state = store(project_dir)
    with state.lock:
        entry = entry_of(project_dir, model)
        if entry.get("status") != QUEUED:  # canceled while waiting
            return None
        _patch(project_dir, model, status=RUNNING, started=now(), phase="environment", done=0, total=0)
    events: resume.Events | None = None
    try:
        predictor = runner.predictor(project.id, model)
        version, part, fold, task_name = entry.get("version"), str(entry["part"]), entry.get("fold"), None
        if entry.get("task") is not None:  # #4204
            task_name, ids, left_out = task_target(project_dir, predictor.card, int(entry["task"]))
        else:
            ids, left_out = parts.part_ids(
                DatasetStore(project_dir), predictor.card, int(str(version)), part, fold
            )
        items = evaluable(project_dir, project.task, ids)
        if not items:
            raise _no_images(task_name, version, part)
        tta = bool(entry.get("tta"))
        given = {"tta": True} if tta else None  # an entry saved before #325 has none: no augmentation
        # a model trained on tiles (#331) is evaluated on tiles of the same size, like it pre-annotates
        trained = preannotate_options.trained_tiles(predictor.card)
        options = {
            **preannotate_options.resolve(predictor.kind, given, None, trained),
            "confidence": confidence_for(predictor.kind),
        }
        if (
            "point_threshold" in options
        ):  # every predicted point keeps its position, as COCO's OKS counts them
            options["point_threshold"] = 0.0
        sig = done_parts.signature(model, options)
        folder = resume.parts_dir(project_dir, model)
        events = resume.Events(partial(_patch, project_dir, model), progress, folder, sig)
        _patch(project_dir, model, signature=sig, done=events.kept, total=len(items))
        todo = events.left(items)
        if todo:
            runner.predict(
                project.id,
                predictor,
                todo,
                options,
                str(entry.get("device") or "auto"),
                progress,
                partial(_phase_then, project_dir, model, events),
                project_dir / "evaluation.log",
                partial(_tell, project_dir, model),
                worker=WORKER,
            )
        progress.check()
        _patch(project_dir, model, phase="fiftyone", done=len(items))
        pixels = _pixel_scores(project, project_dir, predictor.kind)
        predictions, unreadable = events.replay(items, pixels)
        annotations = load_annotations(project_dir)
        dataset = push.sync_dataset(project, Manifest(project_dir), annotations)
        drawn = annotations.images if annotations and project.task is Task.KEYPOINTS else None  # poses (#960)
        sizes = {r.id: (r.width, r.height) for r in Manifest(project_dir).all_readonly()} if drawn else None
        threshold, source = object_threshold(predictor.card)
        target_spreads = (
            regression.training_spreads(ModelStore(project_dir).results(model))
            if project.task is Task.REGRESSION
            else None
        )
        result = evaluation_fiftyone.evaluate(
            dataset,
            project.task,
            model,
            predictions,
            drawn,
            threshold,
            pixels,
            target_spreads,
            sizes,
        )
        if result["kind"] == "detection":
            result["metrics"]["threshold_source"] = source
        result.update(
            version=version,
            part=part,
            fold=fold,
            task=entry.get("task"),
            task_name=task_name,
            tta=tta,
            confidence=float(options["confidence"]),
            tiles=int(options.get("tile_size") or 0),
            evaluated=now(),
            unreadable=unreadable,
            left_out=left_out,
        )
        _record(dataset, model, entry, result)
        remove_tree(resume.parts_dir(project_dir, model))  # gone before "done" shows
        _patch(project_dir, model, status=DONE, finished=now(), phase="", result=result)
        return summary(result)
    except Cancelled:
        if events is not None:
            events.save()
        _patch(project_dir, model, status=CANCELLED, finished=now(), phase="")
        raise
    except Exception as exc:  # noqa: BLE001 - shown to the person
        LOG.exception("The evaluation of model %s of project %s failed", model, project.id)
        _patch(project_dir, model, status=FAILED, error=readable_error(exc), finished=now(), phase="")
        raise RecordedFailure from exc


def forget(project_dir: Path, project_id: int, model: int) -> None:
    """Remove everything an evaluation of a model left: its entry, and in FiftyOne its fields, run and view.

    Called when the model is deleted. FiftyOne is opened only when the model was evaluated (and FiftyOne is
    installed); a failure there is only logged (the entry is removed anyway).

    Args:
        project_dir: Folder of the project.
        project_id: Id of the project (names its FiftyOne dataset).
        model: Number of the deleted model.
    """
    remove_tree(resume.parts_dir(project_dir, model))
    state = store(project_dir)
    with state.lock:
        models = dict(state.read().get("models", {}))
        evaluated = models.pop(str(model), None) is not None
        if evaluated:
            state.update(models=models)
    if not evaluated or not optional.FIFTYONE:
        return
    try:
        dataset = bridge_datasets.existing_dataset(project_dir, project_id)
        if dataset is not None:
            evaluation_fiftyone.forget(dataset, model)
    except Exception:  # noqa: BLE001 - the model is deleted either way
        LOG.exception("Could not remove the evaluation of model %s from FiftyOne", model)


def _pixel_scores(project: Project, project_dir: Path, kind: str) -> semantic.PixelScores | None:
    """Where a semantic segmentation model's pixels are counted (#1760); None for the other models.

    Args:
        project: The project (its classes).
        project_dir: Folder of the project (its annotations and image sizes).
        kind: The kind of the model.

    Returns:
        The counter, with the objects a person drew and the size of each active image.
    """
    if kind != "semantic":
        return None
    annotations = load_annotations(project_dir)
    sizes = {r.id: (int(r.width or 0), int(r.height or 0)) for r in Manifest(project_dir).active()}
    return semantic.PixelScores(project.classes, annotations.images if annotations else {}, sizes)


def _record(dataset: Any, model: int, entry: dict[str, Any], result: dict[str, Any]) -> None:
    """Record the evaluation as a run of the dataset; a failure there is only logged.

    Args:
        dataset: The project's FiftyOne dataset.
        model: Number of the saved model.
        entry: The model's entry (``device``).
        result: The result of the evaluation (``version``, ``part``, ``images``, ``fields``).
    """
    try:
        fiftyone_runs.record(
            dataset,
            "evaluation",
            suffix=f"_m{model}",
            model=model,
            device=entry.get("device"),
            version=result["version"],
            part=result["part"],
            eval_key=evaluation_fiftyone.key_of(model),
            fields=result["fields"],
            images=result["images"],
        )
    except Exception:  # noqa: BLE001 - the results are kept without the run
        LOG.exception("Could not record the evaluation as a FiftyOne run")


def _phase_then(project_dir: Path, model: int, events: resume.Events, event: dict[str, Any]) -> None:
    """Pass a worker event on, marking the ``predicting`` phase at the first one.

    Args:
        project_dir: Folder of the project.
        model: Number of the saved model.
        events: The collector of the events.
        event: A JSON event of the worker.
    """
    if not events.seen and entry_of(project_dir, model).get("phase") != "predicting":
        _patch(project_dir, model, phase="predicting", message="")
    events(event)


def _tell(project_dir: Path, model: int, message: str) -> None:
    """Show what the environment set-up is doing.

    Args:
        project_dir: Folder of the project.
        model: Number of the saved model.
        message: The step being done (a code the interface translates, such as ``train_env_install:torch``).
    """
    _patch(project_dir, model, message=message)
