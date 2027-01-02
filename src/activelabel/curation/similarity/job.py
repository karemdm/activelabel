"""The job that computes the similarity map of a project (in the global queue: one heavy job per device).

Phases: ``environment`` (torch, torchvision and, for DINOv2, transformers in the training environment,
installed on first use), ``weights`` (the worker downloads the weights of a model not yet in the weights
cache, once per model, see :mod:`activelabel.training.environment.weights_cache`), ``embedding`` (the worker
``embed.py`` reads every active image), ``map`` (2-D map and groups, in the app) and ``fiftyone`` (the map and
the groups written to the project's FiftyOne dataset). The state is kept in ``similarity.json`` (see
:mod:`activelabel.images.similarity_index`); a failure to write to FiftyOne does not lose the map, it is only
reported (``fiftyone_error``).
"""

from __future__ import annotations

import logging
import tempfile
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from functools import partial
from pathlib import Path
from typing import Any

import numpy as np

from activelabel.core import optional
from activelabel.core.constants import CANCELLED, DONE, FAILED, QUEUED, RUNNING
from activelabel.core.errors import CodedError, ConflictError
from activelabel.core.storage import now, read_json
from activelabel.curation.checks import issues
from activelabel.curation.similarity import embedding_models, parts
from activelabel.curation.similarity import fiftyone as similarity_fiftyone
from activelabel.curation.similarity.weights_watch import WeightsWatch
from activelabel.fiftyone_bridge import push
from activelabel.images import similarity_index as similarity
from activelabel.images.manifest import Manifest
from activelabel.jobs.jobs import Cancelled, Progress, RecordedFailure, failure_fields, publish_error
from activelabel.jobs.state_store import StateStore
from activelabel.jobs.tool_job import ToolJob, cancel_tool, tell_message
from activelabel.labels.model import load_annotations
from activelabel.training.environment import weights_cache
from activelabel.training.environment.packages import IMAGE_PACKAGES
from activelabel.training.environment.shell import remove_tree
from activelabel.training.runs.runner import TrainingRunner
from activelabel.workspace.projects import Project

LOG = logging.getLogger(__name__)
WORKER = "embed"
KIND = "similarity"
PACKAGES = IMAGE_PACKAGES
#: Fewest active images for a map (t-SNE needs 5; fewer images are easier to look at one by one).
MIN_IMAGES = 5
INTERRUPTED = "interrupted"  # error of a computation the queue lost (a stop of the app, see ``ToolJob``)
PROGRESS_EVERY = 1.0  # seconds between writes of the progress to similarity.json

#: The state file an embedding run writes its phase and counts to: the map's, or a text search's (#3984).
Progressed = similarity.SimilarityStore | StateStore


@dataclass(frozen=True)
class EmbedPlace:
    """Where a run of the embeddings writes its progress, keeps its parts and logs.

    Attributes:
        store: The state file of the job (phases ``weights`` then ``embedding``, ``done`` and ``total``).
        root: The folder of the parts in the project (:func:`parts.folder`).
        log: The log file of the worker, in the project.
    """

    store: Progressed
    root: str = parts.FOLDER
    log: str = "similarity.log"


def images_to_embed(manifest: Manifest) -> list[dict[str, str]]:
    """The active images whose file exists, as the worker reads them.

    Args:
        manifest: Images of the project.

    Returns:
        ``[{"id", "path"}]`` with absolute paths.
    """
    items = []
    for record in manifest.active():
        path = manifest.file_path(record)
        if path is not None and path.exists():
            items.append({"id": record.id, "path": str(path.resolve())})
    return items


class EmbedEvents:
    """Takes the worker's events: progress (written now and then) and unreadable images."""

    def __init__(self, store: Progressed, progress: Progress, kept: int = 0) -> None:
        """Start collecting the events of one computation.

        Args:
            store: The state file of the job (``similarity.json``, or a text search's).
            progress: Progress handle of the job.
            kept: Images an earlier run already embedded (:mod:`.parts`): the counts shown add them.
        """
        self.unreadable: list[str] = []
        self._kept = kept
        self.on_first_progress: Callable[[], None] | None = None
        self._store = store
        self._progress = progress
        self._last = 0.0

    def __call__(self, event: dict[str, Any]) -> None:
        """Take one event of the worker (``skipped`` or ``progress``; others are ignored).

        The first ``progress`` ends the download of the weights: the phase becomes ``embedding`` and the
        state says when the images began to be read (``read_started``: the pace of the estimate counts from
        there, not from the start of the environment and the download, #3698).

        Args:
            event: A JSON event of the worker.
        """
        kind = event.get("event")
        if kind == "skipped":
            self.unreadable.append(str(event.get("id")))
        elif kind == "progress" and time.monotonic() - self._last >= PROGRESS_EVERY:
            self._last = time.monotonic()
            if self.on_first_progress is not None:
                self.on_first_progress()  # the network is loaded, so its weights are in the cache
                self.on_first_progress = None
                self._store.update(read_started=now())
            done, total = self._kept + int(event.get("step") or 0), self._kept + int(event.get("steps") or 0)
            self._store.update(phase="embedding", done=done, total=total)
            self._progress.update(done=done, total=total)


def lifecycle(project_dir: Path) -> ToolJob:
    """The lifecycle of the computation of the map (its state is ``similarity.json``).

    Args:
        project_dir: Folder of the project.

    Returns:
        The lifecycle.
    """
    return ToolJob.of(similarity.SimilarityStore(project_dir), WORKER, "similarity_running")


def start(
    runner: TrainingRunner,
    project: Project,
    project_dir: Path,
    device: str = "auto",
    model: str = embedding_models.DEFAULT,
    grouping: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Queue the computation of the map.

    Args:
        runner: The training runner (the job waits in the global queue, in the lane of its device).
        project: The project.
        project_dir: Folder of the project.
        device: Where the network runs (``auto``, ``cpu``, ``cuda:N`` or ``mps``).
        model: The network that makes the embeddings (a key of ``embedding_models.MODELS``).
        grouping: How to group the map (``method``, ``groups``, ``min_size``; see
            :func:`activelabel.images.similarity_index.cluster`); None or ``auto``: the map's own groups.
            A chosen grouping is applied by the job and saved with the map (#1505).

    Returns:
        The state saved in ``similarity.json``.

    Raises:
        CodedError: ``embedding_model_unknown`` for a model that is not offered, ``cluster_method_unknown``,
            ``cluster_groups_range`` or ``cluster_min_size_small`` for a grouping out of range.
        JobRunning: ``similarity_running`` when a computation is already queued or running.
    """
    embedding_models.get(model)
    chosen = _chosen_grouping(grouping)
    enqueue = partial(
        runner.enqueue_tool,
        project.id,
        KIND,
        partial(run, runner, project, project_dir, device, model, chosen),
        {},
        device=device,
        on_cancel=partial(cancel, runner, project.id, project_dir),
    )
    return lifecycle(project_dir).start(
        runner,
        enqueue,
        created=now(),
        started="",
        finished="",
        error="",
        error_code="",
        error_params={},
        fiftyone_error="",
        phase="",
        read_started="",
        done=0,
        total=0,
        asked={"model": model, "device": device, "grouping": chosen},  # what Retomar asks again (#3437)
    )


def _chosen_grouping(grouping: dict[str, Any] | None) -> dict[str, Any]:
    """The grouping asked for, checked; ``{}`` for the map's own (``auto``).

    Args:
        grouping: ``{method, groups, min_size}`` or None.

    Returns:
        ``{}`` for ``auto``, else ``{method, groups, min_size}``.

    Raises:
        CodedError: see :func:`activelabel.images.similarity_index.check_grouping`.
    """
    if not grouping:
        return {}
    method = str(grouping.get("method", "auto"))
    groups, min_size = int(grouping.get("groups") or 0), int(grouping.get("min_size") or 5)
    similarity.check_grouping(method, groups, min_size)
    return {} if method == "auto" else {"method": method, "groups": groups, "min_size": min_size}


def state(
    runner: TrainingRunner, project_dir: Path, active_ids: set[str], model: str | None = None
) -> dict[str, Any]:
    """The state of the map as the interface shows it.

    A computation left queued or running by a previous start of the app (its job is unknown) is reported as
    interrupted.

    Args:
        runner: The training runner.
        project_dir: Folder of the project.
        active_ids: Ids of the active images now.
        model: The network asked for now (None: the one of the map).

    Returns:
        The saved state (``{}`` without a map) with ``outdated`` (the images or the network changed since the
        map was made) and ``left``: the active images a stopped computation has still to embed when it goes
        on (:func:`left`); a queued one also has ``queue_position`` (1 for the next job of its lane, #3990).
    """
    data = lifecycle(project_dir).state(runner)
    if not data:
        return {}
    if data.get("status") == QUEUED and data.get("job"):
        data = {**data, "queue_position": runner.scheduler.position(str(data["job"]))}
    outdated = similarity.is_outdated(data, active_ids, model)
    return {**data, "outdated": outdated, "left": left(project_dir, data, active_ids)}


def resumable(data: dict[str, Any]) -> bool:
    """Whether a computation of the map can go on with what it kept: canceled, or cut by a stop of the app.

    Args:
        data: The state of the map (``asked``: the model, device and grouping it was asked with).

    Returns:
        True for such a computation.
    """
    status = data.get("status")
    stopped = status == CANCELLED or (status == FAILED and data.get("error") == INTERRUPTED)
    return stopped and isinstance(data.get("asked"), dict)


def left(project_dir: Path, data: dict[str, Any], active_ids: set[str]) -> int:
    """How many active images a stopped computation has still to embed (#3437).

    Args:
        project_dir: Folder of the project.
        data: The state of the map.
        active_ids: Ids of the active images now.

    Returns:
        The images left; 0 when it cannot go on or kept no embedding of them.
    """
    if not resumable(data):
        return 0
    kept = parts.kept_ids(project_dir, str(data["asked"].get("model") or "")) & active_ids
    return len(active_ids - kept) if kept else 0


#: Cancel a queued or running computation (the previous map, if any, stays).
cancel = partial(cancel_tool, lifecycle)


def run(
    runner: TrainingRunner,
    project: Project,
    project_dir: Path,
    device: str,
    model: str,
    grouping: dict[str, Any],
    progress: Progress,
) -> dict[str, int] | None:
    """Body of the job: embeddings in the training environment, then the map, then FiftyOne.

    The outcome is written to ``similarity.json``: ``done`` with the map, ``cancelled``, or ``failed`` with a
    readable ``error``; a previous map is kept until a new one is ready. The new map is saved before FiftyOne
    gets it (phase ``fiftyone``): the person can already use it while it is published (#3399).

    Args:
        runner: The training runner (environment, temporary folders, worker processes).
        project: The project.
        project_dir: Folder of the project.
        device: Where the network runs.
        model: The network that makes the embeddings (a key of ``embedding_models.MODELS``); the map is
            recorded with it, and a map made with another model is replaced, never mixed with this one.
        grouping: A chosen grouping (see :func:`start`), or ``{}`` for the map's own groups; it is applied
            here and kept in the ``clustering`` entry, as a regrouping of the map would.
        progress: Progress handle of the job (checked for cancellation).

    Returns:
        The result the Activity shows (#4581): ``{"images", "groups"}``, the images on the map and its
        clusters; None when the map was canceled while it waited.
    """
    store = similarity.SimilarityStore(project_dir)
    with store.lock:
        if store.read().get("status") != QUEUED:  # canceled while waiting
            return None
        store.update(status=RUNNING, started=now(), phase="environment", done=0, total=0, message="")
    tmp: Path | None = None
    try:
        manifest = Manifest(project_dir)
        items = images_to_embed(manifest)
        listed = {i["id"] for i in items}
        missing = [
            r.id for r in manifest.active() if r.id not in listed
        ]  # no file: not read, like unreadable
        if not items:
            raise CodedError("similarity_no_images", "The project has no image to map.")
        runner.environment.ensure(
            embedding_models.packages(model), progress.check, partial(tell_message, store)
        )
        progress.check()
        runner.tmp_root.mkdir(parents=True, exist_ok=True)
        tmp = Path(tempfile.mkdtemp(prefix=weights_cache.SIMILARITY_PREFIX, dir=runner.tmp_root))
        ids, vectors, unreadable = embed_images(
            runner, project.id, project_dir, items, model, device, tmp, progress
        )
        progress.check()
        store.update(phase="map", done=len(items))
        # The images are read: the queue and Activity show no count while the map is built.
        progress.update(done=0, total=0)
        result = similarity.build_map(ids, vectors)
        clustering: dict[str, Any] = {}  # a new map has its own groups (``auto``)
        if grouping:
            clustering = _apply_grouping(result, ids, vectors, grouping)
        store.save_vectors(ids, vectors, model)
        progress.check()
        # The map is saved (and its near duplicates flagged) before FiftyOne gets it: the publication takes a
        # while and the interface already shows the new map and draws on it (#3399).
        store.update(
            **result,
            points_version=uuid.uuid4().hex,
            backbone=model,
            unreadable=unreadable + missing,  # else the new map would be "outdated" at once
            fiftyone_error="",
            clustering=clustering,  # a regrouping of the previous map no longer applies
            grouping=similarity.grouping_entry(**grouping) if grouping else similarity.grouping_entry(),
        )
        # before "done": whoever reads the map then reads its near duplicates (#1737)
        refresh_duplicates(manifest)
        store.update(phase="fiftyone")
        store.update(fiftyone_error=_publish(project, manifest, project_dir, result))
        parts.keep_only(project_dir)  # its embeddings are saved with the map; gone before "done" shows
        store.update(status=DONE, finished=now(), phase="")
        return {"images": len(ids), "groups": len(result["groups"])}
    except Cancelled:
        store.update(status=CANCELLED, finished=now(), phase="")
        raise
    except Exception as exc:  # noqa: BLE001 - shown to the person
        LOG.exception("The similarity map of project %s failed", project.id)
        store.update(status=FAILED, **failure_fields(exc), finished=now(), phase="")
        raise RecordedFailure from exc
    finally:
        if tmp is not None:
            remove_tree(tmp)


def embed_images(
    runner: TrainingRunner,
    project_id: int,
    project_dir: Path,
    items: list[dict[str, str]],
    model: str,
    device: str,
    tmp: Path,
    progress: Progress,
    place: EmbedPlace | None = None,
) -> tuple[list[str], np.ndarray, list[str]]:
    """The embeddings of the images: those an earlier run of the model kept, and the worker's for the rest.

    The worker keeps each batch it makes in the parts of the model at once (:mod:`.parts`), so a run cut
    short (a cancel, a failure, a stop of the app) loses at most the batch it was making; the next run
    embeds only the images left. With none left the worker does not run.

    Args:
        runner: The training runner (worker processes).
        project_id: Id of the project.
        project_dir: Folder of the project.
        items: The images to embed, as the worker reads them.
        model: The network that makes the embeddings.
        device: Where the network runs.
        tmp: Temporary folder of this run.
        progress: Progress handle of the job (checked for cancellation).
        place: Where the progress, the parts and the log go: the map's (None) or a text search's, which
            keeps the parts of each model and leaves those of the map alone (#3984).

    Returns:
        ``(ids, vectors, unreadable)``: the embedded images in the order of ``items``, their rows, and the
        images the worker could not read.

    Raises:
        CodedError: ``embed_no_images``, no image could be read.
    """
    place = place or EmbedPlace(similarity.SimilarityStore(project_dir))
    store, root = place.store, place.root
    if root == parts.FOLDER:
        parts.keep_only(project_dir, model)  # the parts of another model are never read again
    parts.compact(project_dir, model, root)  # one part per batch of each earlier run becomes one
    rows = parts.kept(project_dir, model, {i["id"] for i in items}, root)
    left = [i for i in items if i["id"] not in rows]
    workspace = weights_cache.workspace_of(tmp)
    cached = weights_cache.has_model(workspace, model) or not left
    # The worker loads the network (and its weights) before its first progress. With the weights cached,
    # the count of images is known now and shows at once ("0 of 12"), not a line with no number for half a
    # minute (#3403). Weights to download: ``done`` and ``total`` are the bytes of the download.
    phase = "embedding" if cached else "weights"
    store.update(phase=phase, message="", total=len(items) if cached else 0, done=len(rows) if cached else 0)
    if cached:
        progress.update(done=len(rows), total=len(items))
    events = EmbedEvents(store, progress, len(rows))
    if left:
        events.on_first_progress = partial(
            weights_cache.remember_model, workspace, model
        )  # a run cut short keeps them
        spec = {
            "items": left,
            "backbone": model,
            "device": device,
            "output": str(tmp / "out"),
            "parts": str(parts.folder(project_dir, model, root)),
        }
        watch = _watch_download(store, workspace, model, cached)
        try:
            runner.run_worker(project_id, WORKER, spec, tmp, project_dir / place.log, progress, events)
        finally:
            if watch is not None:
                watch.stop()
        made = np.load(tmp / "out" / "vectors.npy")
        rows.update(zip([str(x) for x in read_json(tmp / "out" / "ids.json", [])], made, strict=True))
        weights_cache.remember_model(workspace, model)
    ids = [i["id"] for i in items if i["id"] in rows]
    if not ids:
        raise CodedError("embed_no_images", "None of the images could be read.")
    return ids, np.stack([rows[i] for i in ids]).astype(np.float32), events.unreadable


def _report_download(store: Progressed, done: int, total: int) -> None:
    """Write the bytes of the weights downloaded so far, while the download is still the phase (#3229).

    Args:
        store: The state file of the job.
        done: The bytes downloaded so far.
        total: The size the model is known to have, in bytes.
    """
    with store.lock:  # one step: else the first image read lands between the check and the write
        if store.read().get("phase") == "weights":  # the first image read ends the download
            store.update(done=done, total=total)


def _watch_download(store: Progressed, workspace: Path, model: str, cached: bool) -> WeightsWatch | None:
    """Start telling how much of the weights is downloaded, when the model is not in the cache yet (#3229).

    Args:
        store: The similarity files of the project (``done`` and ``total`` are the bytes while the phase is
            ``weights``).
        workspace: The workspace folder (its weights cache is read).
        model: The network that makes the embeddings.
        cached: Whether its weights are already in the cache.

    Returns:
        The running watch, or None when nothing is downloaded.
    """
    if cached:
        return None
    report = partial(_report_download, store)
    watch = WeightsWatch(weights_cache.cache_dir(workspace), embedding_models.get(model).size_mb, report)
    watch.start()
    return watch


def _apply_grouping(
    result: dict[str, Any], ids: list[str], vectors: np.ndarray, grouping: dict[str, Any]
) -> dict[str, Any]:
    """Group the new map as the person chose: replaces the groups of ``result`` and describes the regrouping.

    Args:
        result: The map (see :func:`activelabel.images.similarity_index.build_map`), changed in place.
        ids: Image id of each row of ``vectors``.
        vectors: The embeddings.
        grouping: ``{method, groups, min_size}``.

    Returns:
        The ``clustering`` entry of a finished regrouping with that choice.
    """
    labels = similarity.cluster(vectors, grouping["method"], grouping["groups"], grouping["min_size"])
    result["groups"] = similarity.typical_images(ids, vectors, labels)
    result["points"]["group"] = [int(g) for g in labels]
    return {
        **grouping,
        "status": DONE,
        "created": now(),
        "started": now(),
        "finished": now(),
        "error": "",
        "noise": int((labels == similarity.NOISE).sum()),
    }


def refresh_duplicates(manifest: Manifest) -> None:
    """Flag the issues again after a new map, so its near pairs join the near duplicates (#608).

    Nothing is done for a project whose images were never analyzed (they have no measures yet). A failure
    is logged: the map is ready either way.

    Args:
        manifest: The images of the project.
    """
    if not any(r.metrics for r in manifest.active()):
        return
    try:
        issues.flag_issues(manifest)
    except Exception:  # noqa: BLE001 - the map stays usable; the next analysis flags them
        LOG.warning("The near duplicates could not be flagged again after the map", exc_info=True)


def republish(project: Project, project_dir: Path, progress: Progress) -> None:
    """Body of the ``similarity_fiftyone`` job: write the saved map to FiftyOne again (#3453).

    The map stays as it is (with the groups of its last regrouping); only its ``fiftyone_error``, and the one
    of the regrouping that did not reach FiftyOne either, change (empty when FiftyOne took it this time).

    Args:
        project: The project.
        project_dir: Folder of the project.
        progress: Progress handle of the job.

    Raises:
        ConflictError: ``similarity_map_needed`` when the project has no map.
    """
    store = similarity.SimilarityStore(project_dir)
    points = store.read().get("points")
    if not isinstance(points, dict):
        raise ConflictError("similarity_map_needed", "Compute the similarity map first.")
    progress.update(message="Writing to FiftyOne")
    error = _publish(project, Manifest(project_dir), project_dir, {"points": points})
    with store.lock:
        changes: dict[str, Any] = {"fiftyone_error": error}
        clustering = store.read().get("clustering")
        if isinstance(clustering, dict) and clustering.get("fiftyone_error"):
            changes["clustering"] = {**clustering, "fiftyone_error": error}
        store.update(**changes)


def _publish(project: Project, manifest: Manifest, project_dir: Path, result: dict[str, Any]) -> str:
    """Write the map and the groups to the project's FiftyOne dataset (refreshed first).

    Args:
        project: The project.
        manifest: Images of the project.
        project_dir: Folder of the project.
        result: The map (see :func:`activelabel.images.similarity_index.build_map`).

    Returns:
        ``""`` when it worked, else the readable error or ``fiftyone_unavailable`` (the map itself is
        kept either way).
    """
    if not optional.FIFTYONE:  # the light install: the map is shown by ActiveLabel only
        return (
            f"FiftyOne is not installed (the map is not in its App). Add it with: {optional.FIFTYONE_INSTALL}"
        )
    try:
        dataset = push.sync_dataset(project, manifest, load_annotations(project_dir))
        saved = similarity.SimilarityStore(project_dir).load_map_vectors()  # never another model's (#4315)
        similarity_fiftyone.publish(dataset, result, saved[:2] if saved else None)
    except Exception as exc:  # noqa: BLE001 - the map is still useful without FiftyOne
        LOG.exception("Could not write the similarity map of project %s to FiftyOne", project.id)
        return publish_error(exc)
    return ""
