"""The jobs of the text search and of the zero-shot classification (global queue, CPU lane; #624).

Both compare the image embeddings of the similarity map with the embeddings of texts, so both need a map made
by an image-text model (OpenCLIP or SigLIP) and its packages in the training environment (the map installed
them; a missing environment is a clear error, never a silent install). Phases: ``text`` (the worker
``embed_text.py`` embeds the texts in the training environment, with the model's weights from the weights
cache, where the map left them; texts embedded before with the same model are read from the text cache
instead), ``scoring`` (in the app, NumPy) and ``fiftyone`` (the result written to the project's FiftyOne
dataset; a failure there keeps the result and is only reported as ``fiftyone_error``).

A search may also use another image-text model than the map's (#3984): its job first embeds the images with
that model (phases ``environment``, ``weights`` and ``embedding``, as the map's own job does, with the same
worker and weights cache), keeps them in ``search_parts/<model>`` and leaves the map as it is. The next search
with the model embeds only the images added since.

The search keeps its state in ``text_search.json``, the classification in ``zero_shot.json`` (see
:mod:`activelabel.curation.text_search.search`).
"""

from __future__ import annotations

import logging
import tempfile
from collections.abc import Callable
from dataclasses import dataclass
from functools import partial
from pathlib import Path
from typing import Any

import numpy as np

from activelabel.core import optional
from activelabel.core.constants import CANCELLED, DONE, FAILED, QUEUED, RUNNING
from activelabel.core.errors import CodedError, ConflictError
from activelabel.core.storage import now
from activelabel.curation.similarity import embedding_models, parts
from activelabel.curation.similarity import job as similarity_job
from activelabel.curation.text_search import fiftyone as text_search_fiftyone
from activelabel.curation.text_search import search as text_search
from activelabel.curation.text_search import warm
from activelabel.fiftyone_bridge import push
from activelabel.images import similarity_index as similarity
from activelabel.images.manifest import Manifest
from activelabel.jobs.jobs import Cancelled, Progress, RecordedFailure, publish_error, readable_error
from activelabel.jobs.scheduler import CPU
from activelabel.jobs.state_store import StateStore
from activelabel.jobs.tool_job import ToolJob, tell_message
from activelabel.labels.model import load_annotations
from activelabel.labels.tasks import Task
from activelabel.training.environment import weights_cache
from activelabel.training.environment.setup import TrainingEnvironment
from activelabel.training.environment.shell import remove_tree
from activelabel.training.runs.runner import TrainingRunner
from activelabel.workspace.projects import Project

LOG = logging.getLogger(__name__)
WORKER = "embed_text"
SEARCH = "text_search"  # kind of the search job
ZERO_SHOT = "zero_shot"  # kind of the classification job
MIN_CLASSES = 2  # a classification needs at least two classes to choose from


@dataclass(frozen=True)
class MapModel:
    """The embeddings of the similarity map, made by an image-text model.

    Attributes:
        ids: Image id of each row.
        vectors: The image embeddings (length 1).
        backbone: The key of the model.
        scoring: How its scores become probabilities (``softmax`` or ``sigmoid``).
    """

    ids: list[str]
    vectors: np.ndarray
    backbone: str
    scoring: str


#: Turns ``(map model, text vectors, scale, bias)`` into the fields of the result and what writes it to
#: FiftyOne (it answers the ``fiftyone_error``).
Finish = Callable[[MapModel, np.ndarray, float, float], tuple[dict[str, Any], Callable[[], str]]]


def map_model(project_dir: Path) -> MapModel:
    """The embeddings of the map, checked to be those of an image-text model.

    Args:
        project_dir: Folder of the project.

    Returns:
        The embeddings and their model.

    Raises:
        CodedError: ``similarity_map_needed`` without a map, ``text_model_needed`` when the map was made by
            a network without a text encoder.
    """
    saved = similarity.SimilarityStore(project_dir).load_map_vectors()
    if saved is None:
        raise ConflictError("similarity_map_needed", "Compute the similarity map first.")
    ids, vectors, backbone = saved
    if not embedding_models.reads_text(backbone):
        raise ConflictError(
            "text_model_needed",
            "Compute the similarity map with an image-text model (OpenCLIP or SigLIP) first.",
            model=backbone,
        )
    return MapModel(ids, vectors, backbone, embedding_models.get(backbone).text)


def check_environment(environment: TrainingEnvironment, backbone: str) -> None:
    """Refuse clearly when the training environment cannot embed texts with the map's model.

    Args:
        environment: The training environment.
        backbone: The model of the map.

    Raises:
        CodedError: ``text_environment_needed`` (with the ``missing`` packages) when the environment does not
            exist or lacks a package of the model.
    """
    needed = list(embedding_models.packages(backbone))
    missing = environment.missing(needed)  # all of them when the environment does not exist
    if missing:
        raise ConflictError(
            "text_environment_needed",
            "The training environment lacks packages of the image-text model: compute the similarity map "
            "again to install them.",
            missing=missing,
        )


def zero_shot_classes(project: Project) -> list[str]:
    """The classes a zero-shot classification chooses from: the project's.

    Args:
        project: The project.

    Returns:
        The class names, in order.

    Raises:
        CodedError: ``zero_shot_needs_classes`` for a regression project (its "classes" are numbers to
            predict) or one with fewer than ``MIN_CLASSES`` classes.
    """
    if project.task == Task.REGRESSION or len(project.classes) < MIN_CLASSES:
        raise CodedError(
            "zero_shot_needs_classes",
            f"Zero-shot classification needs at least {MIN_CLASSES} classes.",
            min=MIN_CLASSES,
        )
    return list(project.classes)


def store_of(kind: str, project_dir: Path) -> StateStore:
    """The state file of a kind of job.

    Args:
        kind: ``SEARCH`` or ``ZERO_SHOT``.
        project_dir: Folder of the project.

    Returns:
        Its store.
    """
    return (
        text_search.search_store(project_dir) if kind == SEARCH else text_search.zero_shot_store(project_dir)
    )


def lifecycle(kind: str, project_dir: Path) -> ToolJob:
    """The lifecycle of a kind of job (its state is the kind's file).

    Args:
        kind: ``SEARCH`` or ``ZERO_SHOT``.
        project_dir: Folder of the project.

    Returns:
        The lifecycle.
    """
    return ToolJob.of(store_of(kind, project_dir), WORKER, f"{kind}_running")


def start_search(
    runner: TrainingRunner, project: Project, project_dir: Path, query: str, backbone: str = ""
) -> dict[str, Any]:
    """Queue a search by description.

    Args:
        runner: The training runner (its queue holds the heavy jobs of every project).
        project: The project.
        project_dir: Folder of the project.
        query: What the images should show.
        backbone: The image-text model to search with; ``""`` or the map's model uses the map's embeddings,
            another one has its own embeddings made in the job, without touching the map (#3984).

    Returns:
        The state saved in ``text_search.json``.

    Raises:
        CodedError: the errors of :func:`text_search.clean_text`, :func:`map_model` and
            :func:`check_environment` (texts not embedded before need the environment);
            ``text_model_needed`` when ``backbone`` has no text encoder; ``text_search_running``
            (:class:`JobRunning`) when a search is already queued or running.
    """
    cleaned = text_search.clean_text(query)
    own = own_backbone(project_dir, backbone)
    if not own:
        model = map_model(project_dir)
        if text_search.TextCache(project_dir).get(model.backbone, [cleaned]) is None:
            check_environment(runner.environment, model.backbone)
    finish = partial(_finish_search, project, project_dir, cleaned)
    return _start(runner, project, project_dir, SEARCH, [cleaned], finish, cleaned, own)


def own_backbone(project_dir: Path, backbone: str) -> str:
    """The model a search embeds the images with itself: ``""`` when the map's embeddings serve.

    Args:
        project_dir: Folder of the project.
        backbone: The model asked for (``""``: the map's).

    Returns:
        ``backbone`` when it is not the model of the map, else ``""``.

    Raises:
        CodedError: ``text_model_needed`` when ``backbone`` is not an image-text model.
    """
    if not backbone:
        return ""
    if not embedding_models.reads_text(backbone):
        raise ConflictError(
            "text_model_needed", "Search with an image-text model (OpenCLIP or SigLIP).", model=backbone
        )
    return "" if similarity.SimilarityStore(project_dir).read().get("backbone") == backbone else backbone


def start_zero_shot(
    runner: TrainingRunner, project: Project, project_dir: Path, template: str = text_search.DEFAULT_TEMPLATE
) -> dict[str, Any]:
    """Queue a zero-shot classification with the project's classes.

    Args:
        runner: The training runner.
        project: The project.
        project_dir: Folder of the project.
        template: The prompt of each class (``{}`` is the class).

    Returns:
        The state saved in ``zero_shot.json``.

    Raises:
        CodedError: the errors of :func:`zero_shot_classes`, :func:`text_search.class_prompts`,
            :func:`map_model` and :func:`check_environment`; ``zero_shot_running`` (:class:`JobRunning`)
            when a classification is already queued or running.
    """
    classes = zero_shot_classes(project)
    prompts = text_search.class_prompts(classes, template)
    cleaned = text_search.clean_text(template)
    model = map_model(project_dir)
    if text_search.TextCache(project_dir).get(model.backbone, prompts) is None:
        check_environment(runner.environment, model.backbone)
    finish = partial(_finish_zero_shot, project, project_dir, classes, cleaned)
    return _start(runner, project, project_dir, ZERO_SHOT, prompts, finish, cleaned)


def _start(
    runner: TrainingRunner,
    project: Project,
    project_dir: Path,
    kind: str,
    texts: list[str],
    finish: Finish,
    asked: str,
    own: str = "",
) -> dict[str, Any]:
    """Save the queued state and put the job in the global queue.

    The previous result stays in the state (with its own ``query`` or ``template``) until the new one is
    ready, so the grid can still show it; ``asked`` is what the job now running was asked for.

    Args:
        runner: The training runner.
        project: The project.
        project_dir: Folder of the project.
        kind: ``SEARCH`` or ``ZERO_SHOT``.
        texts: The texts to embed.
        finish: What turns the text embeddings into the result (see :func:`run`).
        asked: The description, or the template of the classes, of this request.
        own: The model the job embeds the images with itself (see :func:`own_backbone`), ``""`` for the map's.

    Returns:
        The saved state.

    Raises:
        JobRunning: ``text_search_running`` or ``zero_shot_running`` when the same job is queued or running.
    """
    enqueue = partial(
        runner.enqueue_tool,
        project.id,
        kind,
        partial(run, runner, project, project_dir, kind, texts, finish, own=own),
        {},
        device=CPU,
        on_cancel=partial(cancel, runner, project.id, project_dir, kind),
    )
    return lifecycle(kind, project_dir).start(
        runner,
        enqueue,
        created=now(),
        started="",
        finished="",
        error="",
        fiftyone_error="",
        phase="",
        asked=asked,
        asked_backbone=own or str(similarity.SimilarityStore(project_dir).read().get("backbone") or ""),
        done=0,
        total=0,
        message="",
    )


def state(runner: TrainingRunner, project_dir: Path, kind: str) -> dict[str, Any]:
    """The state of a search or classification as the interface shows it.

    A job left queued or running by a previous start of the app (its job is unknown) is reported as
    interrupted. A classification made with another model than the map's now is ``outdated``; a search keeps
    its own model (#3984), so it never is.

    Args:
        runner: The training runner.
        project_dir: Folder of the project.
        kind: ``SEARCH`` or ``ZERO_SHOT``.

    Returns:
        The saved state (``{}`` before the first one), with ``outdated``.
    """
    data = lifecycle(kind, project_dir).state(runner)
    if not data:
        return {}
    shown = similarity.SimilarityStore(project_dir).read().get("backbone")
    made = data.get("backbone")
    return {**data, "outdated": kind == ZERO_SHOT and bool(made) and made != shown}


def cancel(runner: TrainingRunner, project_id: int, project_dir: Path, kind: str) -> dict[str, Any]:
    """Cancel a queued or running search or classification (the previous result, if any, stays).

    Args:
        runner: The training runner.
        project_id: Id of the project.
        project_dir: Folder of the project.
        kind: ``SEARCH`` or ``ZERO_SHOT``.

    Returns:
        The saved state.
    """
    return lifecycle(kind, project_dir).cancel(runner, project_id)


def run(
    runner: TrainingRunner,
    project: Project,
    project_dir: Path,
    kind: str,
    texts: list[str],
    finish: Finish,
    progress: Progress,
    own: str = "",
) -> None:
    """Body of a job: embed the texts (or read them from the cache), then score the images.

    The outcome is written to the state: ``done`` with the result, ``cancelled``, or ``failed`` with a
    readable ``error``; the previous result is kept until a new one is ready. The result is ``done`` before
    it is written to FiftyOne (phase ``fiftyone``, then ``fiftyone_error``), so the grid shows it without
    waiting for the FiftyOne database (#3642), as the similarity map does (#3399).

    Args:
        runner: The training runner (environment, temporary folders, worker processes).
        project: The project.
        project_dir: Folder of the project.
        kind: ``SEARCH`` or ``ZERO_SHOT``.
        texts: The texts to embed.
        finish: Turns ``(map model, text vectors, scale, bias)`` into the fields of the result and what
            writes them to FiftyOne (:data:`Finish`).
        progress: Progress handle of the job (checked for cancellation).
        own: The model to embed the images with first (see :func:`own_backbone`), ``""`` for the map's.
    """
    store = store_of(kind, project_dir)
    with store.lock:
        if store.read().get("status") != QUEUED:  # canceled while waiting
            return
        store.update(status=RUNNING, started=now(), phase="text")
    try:
        model = own_model(runner, project, project_dir, own, progress) if own else map_model(project_dir)
        store.update(phase="text", done=0, total=0, message="")
        vectors, scale, bias = _text_vectors(runner, project, project_dir, model.backbone, texts, progress)
        progress.check()
        store.update(phase="scoring")
        result, publish = finish(model, vectors, scale, bias)
        store.update(**result, status=DONE, finished=now(), phase="fiftyone", backbone=model.backbone)
        store.update(fiftyone_error=publish(), phase="")
    except Cancelled:
        store.update(status=CANCELLED, finished=now(), phase="")
        raise
    except Exception as exc:  # noqa: BLE001 - shown to the person
        LOG.exception("The %s of project %s failed", kind, project.id)
        store.update(status=FAILED, error=readable_error(exc), finished=now(), phase="")
        raise RecordedFailure from exc


def own_model(
    runner: TrainingRunner, project: Project, project_dir: Path, backbone: str, progress: Progress
) -> MapModel:
    """The embeddings of the active images by a model other than the map's, made now where missing (#3984).

    The packages of the model are installed in the training environment when missing (as the map does), the
    worker downloads its weights once into the weights cache, and only the images without a kept row of the
    model are read; the counts go to ``text_search.json`` (phases ``environment``, ``weights``,
    ``embedding``).

    Args:
        runner: The training runner.
        project: The project.
        project_dir: Folder of the project.
        backbone: The image-text model.
        progress: Progress handle of the job.

    Returns:
        The embeddings of the images it could read, with the model.

    Raises:
        CodedError: ``similarity_no_images`` without an image file, ``embed_no_images`` when none could be
            read.
    """
    store = text_search.search_store(project_dir)
    items = similarity_job.images_to_embed(Manifest(project_dir))
    if not items:
        raise CodedError("similarity_no_images", "The project has no image to map.")
    store.update(phase="environment")
    runner.environment.ensure(
        embedding_models.packages(backbone), progress.check, partial(tell_message, store)
    )
    progress.check()
    runner.tmp_root.mkdir(parents=True, exist_ok=True)
    tmp = Path(tempfile.mkdtemp(prefix=weights_cache.TEXT_PREFIX, dir=runner.tmp_root))
    place = similarity_job.EmbedPlace(store, parts.SEARCH_FOLDER, "text_search.log")
    try:
        ids, vectors, _ = similarity_job.embed_images(
            runner, project.id, project_dir, items, backbone, CPU, tmp, progress, place
        )
    finally:
        remove_tree(tmp)
    return MapModel(ids, vectors, backbone, embedding_models.get(backbone).text)


def _text_vectors(
    runner: TrainingRunner,
    project: Project,
    project_dir: Path,
    backbone: str,
    texts: list[str],
    progress: Progress,
) -> tuple[np.ndarray, float, float]:
    """The embeddings of the texts: from the cache, else from the warm worker or a worker run once.

    The texts embedded by a worker are kept in the cache.

    Args:
        runner: The training runner.
        project: The project.
        project_dir: Folder of the project.
        backbone: The image-text model of the map.
        texts: The texts.
        progress: Progress handle of the job.

    Returns:
        ``(vectors, scale, bias)``, one row per text.

    Raises:
        CodedError: ``text_environment_needed`` when the environment cannot run the model.
    """
    cache = text_search.TextCache(project_dir)
    cached = cache.get(backbone, texts)
    if cached is not None:
        return cached
    if not warm.ready(runner, backbone):  # a loaded worker proves the environment (its check takes seconds)
        check_environment(runner.environment, backbone)
    found = warm.encode(runner, backbone, texts)  # seconds once the model is loaded (#3642)
    if found is not None:
        cache.put(backbone, texts, *found)
        return found
    runner.tmp_root.mkdir(parents=True, exist_ok=True)
    tmp = Path(tempfile.mkdtemp(prefix=weights_cache.TEXT_PREFIX, dir=runner.tmp_root))
    try:
        spec = {"texts": texts, "backbone": backbone, "device": CPU, "output": str(tmp / "out")}
        done = runner.run_worker(project.id, WORKER, spec, tmp, project_dir / "text_search.log", progress)
        vectors = np.load(tmp / "out" / "texts.npy")
    finally:
        remove_tree(tmp)
    scale, bias = float(done.get("scale", 1.0)), float(done.get("bias", 0.0))
    cache.put(backbone, texts, vectors, scale, bias)
    return vectors, scale, bias


def _active(project_dir: Path, model: MapModel) -> tuple[Manifest, list[int]]:
    """The rows of the map that are active images now (an image excluded since the map is left out).

    Args:
        project_dir: Folder of the project.
        model: The embeddings of the map.

    Returns:
        The manifest and the rows.
    """
    manifest = Manifest(project_dir)
    active = {r.id for r in manifest.active()}
    return manifest, [i for i, image_id in enumerate(model.ids) if image_id in active]


def _finish_search(
    project: Project,
    project_dir: Path,
    query: str,
    model: MapModel,
    vectors: np.ndarray,
    scale: float,
    bias: float,
) -> tuple[dict[str, Any], Callable[[], str]]:
    """Rank the active images by the description (and say how to write the scores to FiftyOne).

    Args:
        project: The project.
        project_dir: Folder of the project.
        query: The description.
        model: The embeddings of the map.
        vectors: The embedding of the description (one row).
        scale: The model's logit scale (unused: a ranking needs only the cosine).
        bias: The model's logit bias (unused).

    Returns:
        The fields of the result (``query``, ``scores``: ``{image id: cosine}``, best first, ``images`` and an
        empty ``fiftyone_error``) and what writes it to FiftyOne.
    """
    del scale, bias
    manifest, rows = _active(project_dir, model)
    ranked = text_search.rank([model.ids[i] for i in rows], model.vectors[rows], vectors[0])
    write = partial(_write_search, query, model.backbone, ranked)
    fields = {"query": query, "scores": ranked, "images": len(ranked), "fiftyone_error": ""}
    return fields, partial(_publish, project, manifest, project_dir, write)


def _finish_zero_shot(
    project: Project,
    project_dir: Path,
    classes: list[str],
    template: str,
    model: MapModel,
    vectors: np.ndarray,
    scale: float,
    bias: float,
) -> tuple[dict[str, Any], Callable[[], str]]:
    """Classify the active images by the class prompts (and say how to write the suggestions to FiftyOne).

    Args:
        project: The project.
        project_dir: Folder of the project.
        classes: The class names.
        template: The prompt of the classes.
        model: The embeddings of the map.
        vectors: The embedding of each class prompt.
        scale: The model's logit scale.
        bias: The model's logit bias.

    Returns:
        The fields of the result (``template``, ``classes``, ``predictions``: ``{image id: [class,
        confidence]}``, ``summary``: see :func:`text_search.class_summary`, ``images`` and an empty
        ``fiftyone_error``) and what writes it to FiftyOne.
    """
    manifest, rows = _active(project_dir, model)
    predictions = text_search.classify(
        [model.ids[i] for i in rows], model.vectors[rows], vectors, classes, scale, bias, model.scoring
    )
    write = partial(_write_zero_shot, template, model.backbone, predictions)
    fields = {
        "template": template,
        "classes": classes,
        "predictions": predictions,
        "summary": text_search.class_summary(predictions, classes),
        "images": len(predictions),
        "fiftyone_error": "",
    }
    return fields, partial(_publish, project, manifest, project_dir, write)


def _write_search(query: str, backbone: str, ranked: dict[str, float], dataset: Any) -> None:
    """Write a search to the dataset.

    Args:
        query: The description.
        backbone: The model of the map.
        ranked: ``{image id: cosine}``.
        dataset: The project's FiftyOne dataset.
    """
    text_search_fiftyone.publish_search(dataset, query, backbone, ranked)


def _write_zero_shot(template: str, backbone: str, predictions: dict[str, list[Any]], dataset: Any) -> None:
    """Write a classification to the dataset.

    Args:
        template: The prompt of the classes.
        backbone: The model of the map.
        predictions: ``{image id: [class, confidence]}``.
        dataset: The project's FiftyOne dataset.
    """
    text_search_fiftyone.publish_zero_shot(dataset, backbone, template, predictions)


def _publish(project: Project, manifest: Manifest, project_dir: Path, write: Callable[[Any], None]) -> str:
    """Write a result to the project's FiftyOne dataset (refreshed first).

    Args:
        project: The project.
        manifest: Images of the project.
        project_dir: Folder of the project.
        write: What writes the result into the dataset.

    Returns:
        ``""`` when it worked, else the readable error or ``fiftyone_unavailable`` (the result is
        kept either way).
    """
    if not optional.FIFTYONE:  # the light install: the result is shown by ActiveLabel only
        return f"FiftyOne is not installed (the result is not in its App): {optional.FIFTYONE_INSTALL}"
    try:
        write(push.sync_dataset(project, manifest, load_annotations(project_dir)))
    except Exception as exc:  # noqa: BLE001 - the result is useful without FiftyOne
        LOG.exception("Could not write the text search of project %s to FiftyOne", project.id)
        return publish_error(exc)
    return ""
