"""Click-to-segment with SAM (#1665): the models, their weights, the embedding cache and the prepare job.

The annotator segments an object from clicks: the image encoder (the heavy part, seconds on a CPU) runs once
per image in a job of the global queue (:func:`prepare`, one heavy job at a time per device), and its output
is kept in a cache on disk; each click then runs only the decoder, in a warm worker of its own
(:mod:`activelabel.training.inference.sam_helper`), and answers at once, also while the next images are
encoded (#3321).

Models (``MODELS``): SAM 2.1 Tiny (Meta, Apache-2.0), read with ``transformers`` like the masks from boxes,
the default; and MobileSAM (code Apache-2.0, weights MIT, the ``mobile_sam`` package), a faster encoder. The
weights are downloaded only after the person confirmed their size and license (the API answers 409 until
then), from a fixed revision, and each file is checked against its SHA-256 before it is kept, in
``<workspace>/training/sam-click/<model>/``. The embeddings are kept in
``<workspace>/training/sam-click/cache/<model>/<project>/<image>.npz``; past :data:`CACHE_FILES` files the
least recently used go.
"""

from __future__ import annotations

import hashlib
import logging
import os
import shutil
import urllib.request
from dataclasses import dataclass
from functools import partial
from pathlib import Path
from typing import Any

from activelabel.core.constants import CANCELLED, DONE, FAILED, QUEUED, RUNNING, UNFINISHED
from activelabel.core.errors import CodedError
from activelabel.core.safe_paths import is_safe_name
from activelabel.core.storage import TRAINING_DIR, now
from activelabel.images.manifest import Manifest
from activelabel.jobs.jobs import Cancelled, Progress, RecordedFailure, readable_error
from activelabel.jobs.state_store import StateStore
from activelabel.jobs.tool_job import ToolJob, tell_message, tool_state
from activelabel.training.environment.packages import IMAGE_PACKAGES
from activelabel.training.inference.sam_helper import DECODER, ENCODER, HELPERS, SamHelper, helper_threads
from activelabel.training.runs.runner import TrainingRunner
from activelabel.workspace.projects import Project

LOG = logging.getLogger(__name__)
WORKER = "sam_click"
KIND = "sam_prepare"
STATE_FILE = "sam_click.json"
#: Embedding files kept in the cache (about 8 MB each for SAM 2.1 Tiny).
CACHE_FILES = 120
#: Bytes read at a time while downloading.
CHUNK = 1 << 20
#: Up to this many prompts (points and the box) a decode asks for three candidates; past it the prompt is no
#: longer ambiguous and the single mask is better (#3386, as Continuous Learning).
MULTIMASK_PROMPTS = 2


@dataclass(frozen=True)
class WeightFile:
    """One file of a model's weights, at a fixed revision.

    Attributes:
        name: its name in the model's folder.
        url: where it is downloaded from (the official repository, at a fixed revision).
        sha256: its SHA-256, checked before it is kept.
        size: its size in bytes.
    """

    name: str
    url: str
    sha256: str
    size: int


@dataclass(frozen=True)
class ClickModel:
    """A network of click-to-segment.

    Attributes:
        key: identifier (also the worker's ``model``).
        label: name shown in the interface (model names are not translated).
        licence: license of the weights.
        packages: what the worker needs in the training environment.
        files: the weight files; the first one is what the worker loads when ``folder`` is False.
        folder: the worker loads the whole folder (``transformers``) instead of the first file.
    """

    key: str
    label: str
    licence: str
    packages: tuple[str, ...]
    files: tuple[WeightFile, ...]
    folder: bool

    @property
    def size_mb(self) -> int:
        """Download size of the weights, in MB (rounded up).

        Returns:
            The size.
        """
        return -(-sum(f.size for f in self.files) // 1_000_000)


SAM2_REVISION = (
    "https://huggingface.co/facebook/sam2.1-hiera-tiny/resolve/de431c4043854a71d8101e17995dfe596bf101a5"
)
MOBILE_REVISION = (
    "https://huggingface.co/dhkim2810/MobileSAM/resolve/4e2e5245fe9dc63096d575d36e70eb39b03b3aba"
)
DEFAULT = "sam2.1-tiny"
MODELS: tuple[ClickModel, ...] = (
    ClickModel(
        DEFAULT,
        "SAM 2.1 Tiny",
        "Apache-2.0",
        (*IMAGE_PACKAGES, "transformers"),
        (
            WeightFile(
                "model.safetensors",
                f"{SAM2_REVISION}/model.safetensors",
                "48c14467e5cf9e51870511feb72c89688e82dd74523142c0538b663e193ac2a7",
                155908064,
            ),
            WeightFile(
                "config.json",
                f"{SAM2_REVISION}/config.json",
                "860aff9751b139d83a4ad7df1e5535416fded533e0ead02625edbefcb9953cce",
                5695,
            ),
            WeightFile(
                "preprocessor_config.json",
                f"{SAM2_REVISION}/preprocessor_config.json",
                "6ebf229ee259368ce4a8d4f2fe893a72b053023710853e257253939e601f583d",
                683,
            ),
            WeightFile(
                "processor_config.json",
                f"{SAM2_REVISION}/processor_config.json",
                "f8a68e865cfad115c1c2763f3d93eca7b1c622da06da2a9273eb437fb2389b6d",
                95,
            ),
        ),
        True,
    ),
    ClickModel(
        "mobilesam",
        "MobileSAM",
        "MIT",
        (
            *IMAGE_PACKAGES,
            "timm",
            "mobile_sam @ https://github.com/ChaoningZhang/MobileSAM/archive/"
            "f706ad9c4eb7f219c00d9050e46328518ffb65d2.zip",
        ),
        (
            WeightFile(
                "mobile_sam.pt",
                f"{MOBILE_REVISION}/mobile_sam.pt",
                "6dbb90523a35330fedd7f1d3dfc66f995213d81b29a5ca8108dbcdd4e37d6c2f",
                40728226,
            ),
        ),
        False,
    ),
)


def get_model(key: str) -> ClickModel:
    """The model with a key.

    Args:
        key: a key of ``MODELS``.

    Returns:
        The model.

    Raises:
        CodedError: ``sam_model_unknown`` when no model has this key.
    """
    found = {model.key: model for model in MODELS}.get(key)
    if found is not None:
        return found
    raise CodedError("sam_model_unknown", f"Unknown SAM model '{key}'.", model=key)


def root(workspace: Path) -> Path:
    """The folder of click-to-segment.

    Args:
        workspace: the workspace folder.

    Returns:
        ``<workspace>/training/sam-click``.
    """
    return workspace / TRAINING_DIR / "sam-click"


def weights_dir(workspace: Path, model: ClickModel) -> Path:
    """The folder of a model's weights.

    Args:
        workspace: the workspace folder.
        model: the model.

    Returns:
        ``<workspace>/training/sam-click/<key>``.
    """
    return root(workspace) / model.key


def weights_path(workspace: Path, model: ClickModel) -> Path:
    """What the worker loads: the folder (``transformers``) or the weights file.

    Args:
        workspace: the workspace folder.
        model: the model.

    Returns:
        The path.
    """
    folder = weights_dir(workspace, model)
    return folder if model.folder else folder / model.files[0].name


def weights_ready(workspace: Path, model: ClickModel) -> bool:
    """Whether every weight file is there (each was checked against its SHA-256 when it was kept).

    Args:
        workspace: the workspace folder.
        model: the model.

    Returns:
        True when they all are there with their size.
    """
    folder = weights_dir(workspace, model)
    return all(
        (folder / f.name).is_file() and (folder / f.name).stat().st_size == f.size for f in model.files
    )


def _resumed(part: Path, size: int) -> int:
    """How much of a weight file an earlier download left (#3437); a part longer than the file is dropped.

    Args:
        part: the ``.part`` file beside the target.
        size: the size of the whole file.

    Returns:
        The bytes to keep (0: download it all).
    """
    have = part.stat().st_size if part.is_file() else 0
    if have > size:
        part.unlink()
        return 0
    return have


def _fetch(item: WeightFile, part: Path, start: int, check: Any) -> None:
    """Write the file into ``part``, from byte ``start`` when the server answers the range (``206``).

    A server that sends the whole file instead (``200``) has it written from the start.

    Args:
        item: the file.
        part: the ``.part`` file.
        start: the bytes ``part`` already holds.
        check: called between chunks; raises to stop (a canceled job).
    """
    headers = {"Range": f"bytes={start}-"} if start else {}
    request = urllib.request.Request(item.url, headers=headers)  # noqa: S310 - pinned https URLs
    with urllib.request.urlopen(request, timeout=60) as answer:  # noqa: S310
        resumed = bool(start) and getattr(answer, "status", None) == 206
        with part.open("ab" if resumed else "wb") as out:
            while chunk := answer.read(CHUNK):
                check()
                out.write(chunk)


def _sha256(path: Path) -> str:
    """The SHA-256 of a file, read in chunks.

    Args:
        path: the file.

    Returns:
        Its hex digest.
    """
    digest = hashlib.sha256()
    with path.open("rb") as source:
        while chunk := source.read(CHUNK):
            digest.update(chunk)
    return digest.hexdigest()


def download_file(item: WeightFile, target: Path, check: Any) -> None:
    """Download one weight file, check its SHA-256 and only then keep it.

    The bytes go to ``<name>.part`` beside the target (in the workspace, not in a temporary folder): a
    download cut short (a cancel, a lost connection, a stop of the app) is kept, and the next one asks the
    server only for the rest (an HTTP range), or for the whole file again when the server does not answer
    ranges (#3437). A file that does not match its checksum is deleted.

    Args:
        item: the file.
        target: where it is kept.
        check: called between chunks; raises to stop (a canceled job).

    Raises:
        CodedError: ``sam_weights_mismatch`` when the download is not the expected file.
    """
    target.parent.mkdir(parents=True, exist_ok=True)
    part = target.with_name(target.name + ".part")
    start = _resumed(part, item.size)
    if start < item.size:
        _fetch(item, part, start, check)
    if _sha256(part) != item.sha256:
        part.unlink(missing_ok=True)
        raise CodedError(
            "sam_weights_mismatch",
            f"The download of {item.name} is not the expected file.",
            file=item.name,
        )
    os.replace(part, target)


def download_weights(workspace: Path, model: ClickModel, check: Any) -> None:
    """Download the weight files that are missing.

    Args:
        workspace: the workspace folder.
        model: the model.
        check: called between chunks; raises to stop.
    """
    folder = weights_dir(workspace, model)
    for item in model.files:
        target = folder / item.name
        if not (target.is_file() and target.stat().st_size == item.size):
            download_file(item, target, check)


def cache_path(workspace: Path, model: ClickModel, project_id: int, image_id: str) -> Path:
    """The embedding file of an image.

    Args:
        workspace: the workspace folder.
        model: the model.
        project_id: id of the project.
        image_id: id of the image.

    Returns:
        ``<workspace>/training/sam-click/cache/<model>/<project>/<image>.npz``.
    """
    return root(workspace) / "cache" / model.key / str(project_id) / f"{image_id}.npz"


def trim_cache(workspace: Path, keep: int = CACHE_FILES) -> int:
    """Remove the least recently used embedding files past ``keep`` (a decode touches its file).

    Args:
        workspace: the workspace folder.
        keep: files kept.

    Returns:
        How many files were removed.
    """
    files = sorted(
        (root(workspace) / "cache").rglob("*.npz"), key=lambda p: p.stat().st_mtime_ns, reverse=True
    )
    for path in files[keep:]:
        path.unlink(missing_ok=True)
    return max(0, len(files) - keep)


def forget_cache(workspace: Path, project_id: int, image_ids: list[str] | None = None) -> None:
    """Remove the embedding files of deleted images, or of a whole project deleted for good.

    They would only leave with :func:`trim_cache`, and each one takes megabytes.

    Args:
        workspace: the workspace folder.
        project_id: id of the project.
        image_ids: the images deleted; None for every image of the project.
    """
    for folder in (root(workspace) / "cache").glob(f"*/{project_id}"):
        if image_ids is None:
            shutil.rmtree(folder, ignore_errors=True)
            continue
        for image_id in filter(is_safe_name, image_ids):  # an id that is a path never reaches another file
            (folder / f"{image_id}.npz").unlink(missing_ok=True)


def helper(
    runner: TrainingRunner,
    workspace: Path,
    model: ClickModel,
    device: str,
    fake: bool,
    role: str = DECODER,
) -> SamHelper:
    """The warm worker of a model, device and role.

    Args:
        runner: the training runner (the environment's Python, the temporary folders).
        workspace: the workspace folder.
        model: the model.
        device: where it runs.
        fake: a tiny NumPy network instead of the real one (tests only).
        role: ``DECODER`` for the clicks, ``ENCODER`` for the images.

    Returns:
        The helper.
    """
    weights = str(weights_path(workspace, model))
    spec = {"model": model.key, "weights": weights, "device": device, "fake": fake}
    script = Path(__file__).resolve().parents[1] / "workers" / f"{WORKER}.py"
    log = root(workspace) / "sam_click.log"
    python = runner.environment.python()
    make = partial(SamHelper, python, script, spec, runner.tmp_root, log, helper_threads(role))
    return HELPERS.get((model.key, weights, device, role), make)


def clicker(runner: TrainingRunner, workspace: Path, model: ClickModel, device: str, fake: bool) -> SamHelper:
    """The worker that answers a click now.

    The decoder once it is loaded; while it still loads, the encoder if that one is loaded (the click waits at
    most for the image it encodes, never for a network to load).

    Args:
        runner: the training runner.
        workspace: the workspace folder.
        model: the model.
        device: where it runs.
        fake: the test network.

    Returns:
        The helper.
    """
    decoder = helper(runner, workspace, model, device, fake)
    if decoder.ready():
        return decoder
    encoder = HELPERS.find((model.key, str(weights_path(workspace, model)), device, ENCODER))
    if encoder is not None and encoder.ready():
        decoder.warm()
        return encoder
    return decoder


def warm(runner: TrainingRunner, workspace: Path, model: ClickModel, device: str, fake: bool = False) -> None:
    """Start loading the decoder of a model in the background (an image is being prepared or is ready).

    Args:
        runner: the training runner.
        workspace: the workspace folder.
        model: the model.
        device: where it runs.
        fake: the test network.
    """
    helper(runner, workspace, model, device, fake).warm()


def loaded(workspace: Path, model: ClickModel, device: str) -> bool:
    """Whether a click is answered without a network to load: the decoder or the encoder runs loaded (#3411).

    Args:
        workspace: the workspace folder.
        model: the model.
        device: where it runs.

    Returns:
        True when one of the two workers of the model and device is loaded.
    """
    weights = str(weights_path(workspace, model))
    workers = (HELPERS.find((model.key, weights, device, role)) for role in (DECODER, ENCODER))
    return any(w is not None and w.ready() for w in workers)


def preload(
    runner: TrainingRunner,
    workspace: Path,
    model: ClickModel,
    device: str,
    fake: bool = False,
    wait: float = 0.0,
) -> dict[str, bool]:
    """Start loading the decoder as soon as the annotator opens, when its weights are on disk (#3411).

    After a restart of the server the first click would otherwise wait for the network to load (tens of
    seconds on a CPU); nothing is downloaded or installed here, that stays with the prepare job and its
    consent.

    Args:
        runner: the training runner.
        workspace: the workspace folder.
        model: the model.
        device: where it runs.
        fake: the test network.
        wait: how long to wait for the load to end before answering, in seconds (#3496: one long request
            instead of one every second and a half).

    Returns:
        ``{loaded, loading}``: a click is answered without a load already (:func:`loaded`), or the decoder is
        loading now (both False without the weights).
    """
    if not (fake or weights_ready(workspace, model)):
        return {"loaded": False, "loading": False}
    decoder = helper(runner, workspace, model, device, fake)
    decoder.warm()
    if wait > 0 and not loaded(workspace, model, device):
        decoder.wait_loaded(wait)
    done = loaded(workspace, model, device)
    return {"loaded": done, "loading": not done}


#: The state file of the prepare job of a project.
store = partial(StateStore, file_name=STATE_FILE)


def lifecycle(project_dir: Path) -> ToolJob:
    """The lifecycle of the prepare job (its state is ``sam_click.json``).

    Args:
        project_dir: folder of the project.

    Returns:
        The lifecycle.
    """
    return ToolJob.of(store(project_dir), WORKER, "sam_prepare_running")


#: The state of the last prepare job; one left queued or running by a previous start of the app fails.
current = partial(tool_state, lifecycle)


def settled(
    runner: TrainingRunner,
    project_dir: Path,
    workspace: Path,
    model: ClickModel,
    project_id: int,
    image_ids: list[str],
) -> bool:
    """Whether a prepare can skip the check of the environment: the images are cached, or a job is on them.

    Reading the packages of the environment takes seconds, so the annotator would wait that long on each image
    and each poll; a cached image or an encoding already running proves the check passed before.

    Args:
        runner: the training runner.
        project_dir: folder of the project.
        workspace: the workspace folder.
        model: the model.
        project_id: id of the project.
        image_ids: the images asked for.

    Returns:
        True when nothing new has to be downloaded or installed for this request.
    """
    if all(cache_path(workspace, model, project_id, i).is_file() for i in image_ids):
        return True
    return current(runner, project_dir).get("status") in UNFINISHED


def needs(runner: TrainingRunner, workspace: Path, model: ClickModel) -> dict[str, Any]:
    """What must be downloaded or installed before a model can run.

    Args:
        runner: the training runner.
        workspace: the workspace folder.
        model: the model.

    Returns:
        ``{weights_mb, licence, packages}``: ``weights_mb`` 0 when the weights are there, ``packages`` the
        missing ones (all before the training environment exists).
    """
    env = runner.environment
    packages = env.missing(model.packages) if env.exists() else list(model.packages)
    return {
        "weights_mb": 0 if weights_ready(workspace, model) else model.size_mb,
        "licence": model.licence,
        "packages": packages,
    }


def prepare(
    runner: TrainingRunner,
    project: Project,
    project_dir: Path,
    workspace: Path,
    image_ids: list[str],
    model: ClickModel,
    device: str,
    fake: bool = False,
) -> dict[str, Any]:
    """Queue the encoding of the images not in the cache yet (one job; a job already queued is followed).

    Args:
        runner: the training runner.
        project: the project.
        project_dir: folder of the project.
        workspace: the workspace folder.
        image_ids: the images, the one on screen first.
        model: the model.
        device: where the encoder runs.
        fake: the test network.

    Returns:
        ``{ready: {image: bool}, job, loaded}``: the state of the job (``{}`` when none was needed) and
        whether a click is answered without a network to load (:func:`loaded`).
    """
    ready = {i: cache_path(workspace, model, project.id, i).is_file() for i in image_ids}
    if ready[image_ids[0]]:  # the image on screen can be clicked: its decoder loads now (#3321)
        warm(runner, workspace, model, device, fake)
    missing = [i for i, done in ready.items() if not done]
    job = current(runner, project_dir)
    if missing and job.get("status") not in UNFINISHED:
        enqueue = partial(
            runner.enqueue_tool,
            project.id,
            KIND,
            partial(run, runner, project, project_dir, workspace, missing, model, device, fake),
            {"images": len(missing), "model": model.key},
            device=device,
        )
        fields = {"created": now(), "started": "", "finished": "", "error": "", "message": "", "phase": ""}
        try:
            job = lifecycle(project_dir).start(
                runner, enqueue, model=model.key, images=missing, done=0, total=len(missing), **fields
            )
        except CodedError:  # queued by another request in between: follow that one
            job = current(runner, project_dir)
    return {"ready": ready, "job": job, "loaded": loaded(workspace, model, device)}


def run(
    runner: TrainingRunner,
    project: Project,
    project_dir: Path,
    workspace: Path,
    image_ids: list[str],
    model: ClickModel,
    device: str,
    fake: bool,
    progress: Progress,
) -> None:
    """Body of the prepare job: the environment, the weights, then one embedding per image.

    Args:
        runner: the training runner.
        project: the project.
        project_dir: folder of the project.
        workspace: the workspace folder.
        image_ids: the images to encode.
        model: the model.
        device: where the encoder runs.
        fake: the test network.
        progress: progress handle of the job (checked for cancellation).
    """
    state = store(project_dir)
    with state.lock:
        if state.read().get("status") != QUEUED:  # canceled while waiting
            return
        state.update(status=RUNNING, started=now(), phase="environment")
    try:
        if not fake:
            runner.environment.ensure(model.packages, progress.check, partial(tell_message, state))
            state.update(phase="weights", message="")
            download_weights(workspace, model, progress.check)
        state.update(phase="encode", message="")
        warm(runner, workspace, model, device, fake)  # the decoder loads next to the encoder (#3321)
        encode_images(runner, project, project_dir, workspace, image_ids, model, device, fake, progress)
        state.update(status=DONE, finished=now(), phase="")
    except Cancelled:
        state.update(status=CANCELLED, finished=now(), phase="")
        raise
    except Exception as exc:  # noqa: BLE001 - shown to the person
        LOG.exception("Preparing click-to-segment in project %s failed", project.id)
        state.update(status=FAILED, error=readable_error(exc), finished=now(), phase="")
        raise RecordedFailure from exc


def encode_images(
    runner: TrainingRunner,
    project: Project,
    project_dir: Path,
    workspace: Path,
    image_ids: list[str],
    model: ClickModel,
    device: str,
    fake: bool,
    progress: Progress,
) -> None:
    """Encode the images into the cache with the warm encoder (an image already there is skipped).

    Args:
        runner: the training runner.
        project: the project.
        project_dir: folder of the project.
        workspace: the workspace folder.
        image_ids: the images to encode.
        model: the model.
        device: where the encoder runs.
        fake: the test network.
        progress: progress handle of the job.

    Raises:
        CodedError: ``sam_image_unreadable`` when an image cannot be read.
        Cancelled: the encoder was stopped while it worked, because the annotator closed
            (``POST /api/sam/close``, a reload or leaving the screen): nothing failed, so the job ends
            canceled (#3523).
    """
    manifest = Manifest(project_dir)
    records = manifest.load()
    encoder = helper(runner, workspace, model, device, fake, ENCODER)
    state = store(project_dir)
    for done, image_id in enumerate(image_ids):
        progress.check()
        target = cache_path(workspace, model, project.id, image_id)
        if image_id in records and not target.is_file():
            path = manifest.file_path(records[image_id]).resolve()
            stops = encoder.stops
            try:
                answer = encoder.request("encode", path=str(path), out=str(target))
            except CodedError as exc:
                if (
                    exc.code == "sam_unavailable" and encoder.stops > stops + 1
                ):  # stopped from outside (+1: its own)
                    raise Cancelled from exc
                raise
            if answer.get("error"):
                raise CodedError("sam_image_unreadable", "An image could not be read.", image=image_id)
        state.update(done=done + 1)
        progress.update(done=done + 1, total=len(image_ids))
    trim_cache(workspace)


def decode(
    runner: TrainingRunner,
    workspace: Path,
    project_id: int,
    image_id: str,
    model: ClickModel,
    device: str,
    prompt: dict[str, Any],
    fake: bool = False,
) -> dict[str, Any]:
    """The candidate masks of a prompt on a prepared image (the decoder alone, in the warm worker).

    Args:
        runner: the training runner.
        workspace: the workspace folder.
        project_id: id of the project.
        image_id: id of the image.
        model: the model.
        device: where the decoder runs.
        prompt: ``{points, box, multimask}`` (relative coordinates); ``multimask`` missing or None decides by
            the number of prompts (:func:`multimask_for`).
        fake: the test network.

    Returns:
        ``{candidates: [{mask, score, area}], best, seconds}``: smallest first (part, piece, whole),
        ``area`` the share of the image, ``best`` the index of the highest score.

    Raises:
        CodedError: ``sam_not_prepared`` before the image is encoded, ``sam_<code>`` for a prompt the worker
            refuses (``sam_bad_prompt``, ``sam_embedding_unreadable``) and ``sam_unavailable``.
    """
    path = cache_path(workspace, model, project_id, image_id)
    if not path.is_file():
        raise CodedError("sam_not_prepared", "The image is not prepared yet.", image=image_id)
    os.utime(path)  # the least recently used embeddings leave the cache first
    if prompt.get("multimask") is None:
        prompt = {**prompt, "multimask": multimask_for(prompt)}
    answer = clicker(runner, workspace, model, device, fake).request("decode", embedding=str(path), **prompt)
    if answer.get("error"):
        raise CodedError(f"sam_{answer['error']}", str(answer.get("message") or answer["error"]))
    candidates = [
        {"mask": mask, "score": score, "area": mask_share(mask)}
        for mask, score in zip(answer["masks"], answer["scores"], strict=True)
    ]
    candidates.sort(key=lambda c: c["area"])
    best = max(range(len(candidates)), key=lambda k: candidates[k]["score"]) if candidates else -1
    return {"candidates": candidates, "best": best, "seconds": answer.get("seconds", 0)}


def multimask_for(prompt: dict[str, Any]) -> bool:
    """Tell whether a prompt asks for three candidates: while it holds one or two prompts (points or a box).

    Args:
        prompt: ``{points, box}``.

    Returns:
        True for up to :data:`MULTIMASK_PROMPTS` prompts.
    """
    count = len(prompt.get("points") or []) + (1 if prompt.get("box") else 0)
    return count <= MULTIMASK_PROMPTS


def mask_share(mask: dict[str, Any]) -> float:
    """The share of the image a run-length mask covers.

    Args:
        mask: ``{"size": [h, w], "counts": [...]}``, zeros first.

    Returns:
        A number from 0 to 1.
    """
    height, width = mask["size"]
    return round(sum(mask["counts"][1::2]) / max(1, height * width), 6)
