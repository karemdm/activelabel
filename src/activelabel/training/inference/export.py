"""Export of a saved model (ONNX, TorchScript) as a job of the training queue (docs/TRAINING.md).

The export runs ``workers/export_onnx.py`` in the training environment on the model's ``best.pt``; the outcome
is written on the model card and a half-written file is never left behind.
"""

from __future__ import annotations

import json
import tempfile
from functools import partial
from pathlib import Path
from typing import Any

from activelabel.core.constants import CANCELLED, DONE, FAILED, QUEUED, RUNNING, UNFINISHED
from activelabel.core.storage import RUN_CONFIG_FILE, RUN_SPEC_FILE, file_sha256, now
from activelabel.datasets.store import DatasetStore
from activelabel.images.manifest import Manifest
from activelabel.jobs.jobs import Cancelled, Progress
from activelabel.jobs.scheduler import CPU
from activelabel.training.catalog.registry import get_model
from activelabel.training.environment.processes import (
    EXTRA_PACKAGES,
    NOT_SUPPORTED,
    WORKERS_DIR,
    ProcessRunner,
    RunnerError,
    send_message,
    worker_key,
)
from activelabel.training.environment.shell import remove_tree
from activelabel.training.models.store import EXPORT_FILES, FORMATS, ModelError, ModelNotFound, ModelStore
from activelabel.training.runs.config import RunConfig

#: Start of the name an exported file has while the worker checks it (as in ``export_onnx.py``).
CHECKING_PREFIX = ".checking-"
EXPORT_SCRIPT = WORKERS_DIR / "export_onnx.py"
#: Packages an export format needs besides the model's (installed only when a model is exported).
EXPORT_PACKAGES: dict[str, tuple[str, ...]] = {"onnx": ("onnx", "onnxruntime"), "torchscript": ()}


def check_image(project_dir: Path, config: RunConfig) -> str | None:
    """A validation image of the model's dataset version, the one an exported file is checked on (#979).

    An image with labels comes first, so a detector has objects to find and the check compares its boxes
    instead of two empty answers (#3842).

    Args:
        project_dir: Folder of the project.
        config: The training configuration of the model (its version and fold).

    Returns:
        The path of the first validation image with labels whose file exists, else of the first one whose
        file exists, or None (the version or its images are gone: the check then uses a fixed random picture).
    """
    fold = config.fold if isinstance(config.fold, int) else None
    store = DatasetStore(project_dir)
    try:
        ids = store.image_ids(config.dataset, "val", fold)
        labels = store.read(config.dataset).get("labels") or {}
    except (KeyError, OSError, ValueError):
        return None
    manifest = Manifest(project_dir)
    active = {record.id: record for record in manifest.active()}
    for image_id in [i for i in ids if labels.get(i)] + [i for i in ids if not labels.get(i)]:
        record = active.get(image_id)
        path = manifest.file_path(record) if record is not None else None
        if path is not None and path.exists():
            return str(path.resolve())
    return None


class ModelExports(ProcessRunner):
    """The exports of saved models (a base of ``TrainingRunner``)."""

    def enqueue_export(self, project_id: int, number: int, fmt: str) -> dict[str, Any]:
        """Queue the export of a saved model (in the same queue as the training runs).

        An export already queued or running is left as it is.

        Args:
            project_id: id of the project.
            number: number of the saved model.
            fmt: export format (one of ``FORMATS``).

        Returns:
            The model card.

        Raises:
            ModelNotFound: unknown model.
            ModelError: unknown format, a public model (it has no weights to export) or a model that cannot
                be exported to that format (``export_not_available``).
        """
        if fmt not in FORMATS:
            raise ModelError(
                "format_invalid", f"The format must be one of: {', '.join(FORMATS)}.", choices=list(FORMATS)
            )
        store = ModelStore(self._project_dir(project_id))
        card = store.get(number)
        if card.get("source") == "public":
            raise ModelError(
                "public_model_no_export",
                "A public model has no weights here to export (they are downloaded when used).",
            )
        if fmt not in card["export_formats"]:
            raise ModelError(
                "export_not_available",
                f"Models of this kind cannot be exported to {fmt} yet: download the PyTorch weights.",
                format=fmt,
            )
        if ((card.get("exports") or {}).get(fmt) or {}).get("status") in UNFINISHED:
            return card
        cleared = {"error": "", "error_code": "", "error_params": {}, "message": "", "cancelling": False}
        card = store.set_export(number, fmt, status=QUEUED, requested=now(), **cleared)
        self._submit_export(project_id, number, fmt)
        return card

    def _submit_export(self, project_id: int, number: int, fmt: str) -> None:
        """Put the job of an export (already marked queued on the model card) in the queue, on the CPU lane.

        Args:
            project_id: id of the project.
            number: number of the saved model.
            fmt: export format.
        """
        job = self._jobs.submit(
            project_id,
            "export",
            lambda p: self._export(project_id, number, fmt, p),
            {"number": number, "format": fmt},
            device=CPU,
        )
        try:
            ModelStore(self._project_dir(project_id)).set_export(number, fmt, job=job.id)
        except ModelNotFound:
            pass  # deleted meanwhile: the job finds no model and does nothing

    def cancel_export(self, project_id: int, number: int, fmt: str) -> dict[str, Any]:
        """Cancel an export: a queued one leaves the queue at once, a running one stops at its next check.

        Args:
            project_id: id of the project.
            number: number of the saved model.
            fmt: export format.

        Returns:
            The model card (an export that is not queued or running is left as it is; a running one is
            marked ``cancelling`` until its process stops).

        Raises:
            ModelNotFound: unknown model.
        """
        store = ModelStore(self._project_dir(project_id))
        entry = (store.get(number).get("exports") or {}).get(fmt) or {}
        if entry.get("status") not in UNFINISHED:
            return store.get(number)
        try:
            job_status = self._jobs.cancel(str(entry.get("job") or "")).status
        except KeyError:
            job_status = CANCELLED  # no job behind it (lost): it would never run
        if job_status == CANCELLED:  # it left the queue: its job never writes the outcome
            return store.set_export(number, fmt, status=CANCELLED, finished=now(), message="")
        return store.set_export(number, fmt, cancelling=True)  # it stops at its next check

    def export_position(self, job_id: str) -> int | None:
        """Place of a waiting export in its lane of the queue.

        Args:
            job_id: id of the export's job.

        Returns:
            1 for the next job of the lane, 2 for the one after it…; None when the job is not waiting.
        """
        return self._jobs.scheduler.position(job_id) if job_id else None

    def _export(self, project_id: int, number: int, fmt: str, progress: Progress) -> None:
        """Job of an export: set up the environment, run the export process and record the outcome.

        The result (done, canceled or failed with a readable error) is written on the model card; the
        temporary folder and the half-written file are always removed.

        Args:
            project_id: id of the project.
            number: number of the saved model.
            fmt: export format.
            progress: progress handle of the job (checked for cancellation).
        """
        store = ModelStore(self._project_dir(project_id))
        try:
            store.set_export(number, fmt, status=RUNNING, started=now(), message="")
        except KeyError:
            return  # the model was deleted while waiting
        tmp: Path | None = None
        try:
            card = store.get(number)
            folder = store.path(number)
            part = (folder / EXPORT_FILES[fmt]).with_suffix(".part")
            config = RunConfig.from_yaml((folder / RUN_CONFIG_FILE).read_text(encoding="utf-8"))
            model = get_model(card["model"])
            if model is None:
                raise RunnerError(f"Unknown model '{card['model']}'.")
            if fmt not in model.export_formats:
                raise RunnerError(
                    f"Export of {model.task_kind} models {NOT_SUPPORTED}: download the PyTorch weights.",
                    "export_not_available",
                    {"format": fmt},
                )
            worker = self._scripts(worker_key(model)).stem
            (folder / EXPORT_FILES[fmt]).unlink(missing_ok=True)  # an old export is not kept as the new one
            part.unlink(missing_ok=True)

            self.environment.ensure(
                [*model.packages, *EXTRA_PACKAGES, *EXPORT_PACKAGES[fmt]],
                progress.check,
                partial(send_message, partial(store.set_export, number, fmt)),
            )
            progress.check()
            store.set_export(number, fmt, message="")
            self.tmp_root.mkdir(parents=True, exist_ok=True)
            tmp = Path(tempfile.mkdtemp(prefix=f"m{number}-{fmt}-", dir=self.tmp_root))
            spec = {
                "checkpoint": str((folder / "best.pt").resolve()),
                "output": str((folder / EXPORT_FILES[fmt]).resolve()),
                "format": fmt,
                "worker": worker,
                "task": model.task_kind,
                "build": {
                    "model": model.library_name,
                    "family": model.family,
                    "classes": list(card.get("classes") or []),
                    "params": config.effective_params(model),
                    "start": config.start,
                },
                "check_image": check_image(self._project_dir(project_id), config),
            }
            spec_file = tmp / RUN_SPEC_FILE
            spec_file.write_text(json.dumps(spec), encoding="utf-8")
            script = self._scripts(model.task_kind).parent / EXPORT_SCRIPT.name
            cmd = [str(self.environment.python()), str(script), str(spec_file)]
            info = self._run_export(project_id, number, fmt, cmd, tmp, folder / "export.log", progress)
            info["sha256"] = file_sha256(folder / EXPORT_FILES[fmt])
            store.set_export(number, fmt, status=DONE, finished=now(), message="", cancelling=False, **info)
        except Cancelled:
            self._drop_partial_export(store, number, fmt)
            store.set_export(number, fmt, status=CANCELLED, finished=now(), message="", cancelling=False)
        except ModelNotFound:
            self._export_failed(store, number, fmt, "This model was deleted.")
        except FileNotFoundError:
            message = "A file of this model is missing (best.pt): save the training run as a model again."
            self._export_failed(store, number, fmt, message, "export_weights_missing")
        except Exception as exc:  # noqa: BLE001 - shown to the person
            code = getattr(exc, "code", "")
            params = getattr(exc, "params", {})
            self._export_failed(
                store,
                number,
                fmt,
                str(exc) or type(exc).__name__,
                code if isinstance(code, str) else "",
                params if isinstance(params, dict) else None,
            )
        finally:
            self._drop_partial_export(store, number, fmt)
            if tmp is not None:
                remove_tree(tmp)

    @staticmethod
    def _drop_partial_export(store: ModelStore, number: int, fmt: str) -> None:
        """Remove the half-written export file and the one being checked (before a status ends the export).

        Args:
            store: models of the project.
            number: number of the saved model.
            fmt: export format.
        """
        try:
            final = store.path(number) / EXPORT_FILES[fmt]
            final.with_suffix(".part").unlink(missing_ok=True)
            final.with_name(f"{CHECKING_PREFIX}{final.name}").unlink(missing_ok=True)
        except OSError:
            pass

    @staticmethod
    def _export_failed(
        store: ModelStore,
        number: int,
        fmt: str,
        message: str,
        code: str = "",
        params: dict[str, Any] | None = None,
    ) -> None:
        """Remove the partial file and mark the export as failed (nothing is recorded if the model is gone).

        Args:
            store: models of the project.
            number: number of the saved model.
            fmt: export format.
            message: error to show.
            code: code of the error, which the interface translates (empty: it shows ``message``).
            params: values the translated text names.
        """
        ModelExports._drop_partial_export(store, number, fmt)
        try:
            store.set_export(
                number,
                fmt,
                status=FAILED,
                error=message,
                error_code=code,
                error_params=dict(params or {}),
                finished=now(),
                cancelling=False,
            )
        except ModelNotFound:
            pass  # the model folder is gone: nothing to record
