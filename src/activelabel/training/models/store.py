"""Saved models: ``<project>/models/m<N>/`` (see docs/TRAINING.md, step 6).

A model is the best weights of a finished training run, with the run's configuration, results,
environment (``environment.txt``) and a card (``model.json``, with the SHA-256 of the weights); a public
pretrained model (training.public_models) is only a card, with ``source: "public"`` and the mapping of its
categories to the project's classes; an own model (a file trained elsewhere, training.own_models) is its
uploaded weights and a card with ``source: "own"``. Numbers are never reused. One model of the project can be
marked *current*
(``models/current.json``); exports (ONNX, TorchScript) are files next to the weights.
"""

from __future__ import annotations

import builtins
import math
import os
import shutil
import threading
from pathlib import Path
from typing import Any

from activelabel.core.constants import CANCELLED, CHECKPOINT, DONE, FAILED, UNFINISHED
from activelabel.core.errors import CodedError, RecordNotFound
from activelabel.core.locks import folder_lock_registry
from activelabel.core.storage import (
    RUN_CONFIG_FILE,
    RUN_RESULTS_FILE,
    file_sha256,
    keep_number,
    next_number,
    now,
    read_json,
    write_json,
)
from activelabel.datasets.plan import common_count
from activelabel.datasets.store import DatasetNotFound, DatasetStore
from activelabel.training.catalog.public_models import get_public
from activelabel.training.catalog.registry import get_model
from activelabel.training.catalog.types import EXPORT_FORMATS
from activelabel.training.runs.store import ENVIRONMENT_FILE, RunStore

FORMATS = EXPORT_FORMATS
EXPORT_FILES = {"onnx": "model.onnx", "torchscript": "model.torchscript"}
WEIGHTS = "best.pt"

_lock_for = folder_lock_registry()


def share_file(source: Path, target: Path) -> None:
    """Give a file a second name (a hard link), or a copy where the disk has no links.

    Args:
        source: the file.
        target: its new name, not existing yet.
    """
    try:
        os.link(source, target)
    except OSError:
        shutil.copy2(source, target)


class ModelNotFound(RecordNotFound):
    """No model with this number."""

    KIND = ("model_not_found", "This model does not exist.")


class ModelFileMissing(ModelNotFound):
    """The model has no such file (unknown model, a name that is not one of its files, or not exported)."""

    KIND = ("model_file_missing", "This file does not exist (export the model first).")


class ModelError(CodedError):
    """A readable reason why a model cannot be saved or changed (with a code, see ``CodedError``)."""


def export_formats(card: dict[str, Any]) -> list[str]:
    """The formats a saved model can be exported to.

    Args:
        card: the model's card (``model.json``).

    Returns:
        The catalog's export formats of the model; none for a public model (it has no weights here), an own
        model (its file stays as it was sent) or a model the catalog no longer has.
    """
    spec = get_model(str(card.get("model") or ""))
    if card.get("source") in ("public", "own") or spec is None:
        return []
    return list(spec.export_formats)


def savable(run: dict[str, Any]) -> bool:
    """Whether a run can be saved as a model (``ModelStore.save_run``).

    A finished run can; so can a grid or all-folds run that was canceled or failed after some of its
    trainings finished: they were ranked and the best one's weights are in the run's folder (#1934).

    Args:
        run: the run as stored.

    Returns:
        ``True`` when the run has weights it may give to a model.
    """
    status = run.get("status")
    return status == DONE or (status in (CANCELLED, FAILED) and bool(run.get("best_child")))


def _finite(value: Any) -> bool:
    """Whether a value read from a JSON file is a finite number (not a bool).

    Args:
        value: The value.

    Returns:
        True for an int or float that is finite.
    """
    return isinstance(value, int | float) and not isinstance(value, bool) and math.isfinite(value)


def suggested_thresholds(results: dict[str, Any]) -> dict[str, Any]:
    """The confidence thresholds the validation of a run suggests (#323), for the card of its model.

    Args:
        results: ``results.json`` of the run.

    Returns:
        ``suggested_threshold`` (best F1 of the mean of the classes) and ``suggested_thresholds`` (per class)
        when the run wrote them (detection, instance and keypoint runs since #323); otherwise empty.
    """
    val = results.get("val")
    if not isinstance(val, dict):
        return {}
    out: dict[str, Any] = {}
    if _finite(val.get("suggested_threshold")):
        out["suggested_threshold"] = float(val["suggested_threshold"])
    per_class = val.get("suggested_thresholds")
    if isinstance(per_class, dict):
        out["suggested_thresholds"] = {str(k): float(v) for k, v in per_class.items() if _finite(v)}
    return out


#: Per-target error that is already divided by the target's spread, by the metric a card names.
_NORMALISED_OF = {"rmse": "nrmse", "mae": "nmae"}


def _normalised_part(part: Any, metric: str) -> float | None:
    """The normalised error of a part of the results (validation or test), read or from its targets.

    Args:
        part: ``results["val"]`` or ``results["test"]`` (anything else gives None).
        metric: ``rmse`` or ``mae``.

    Returns:
        ``<metric>_norm`` when the part has it, else the mean of the targets' ``nrmse`` or ``nmae``, or None.
    """
    if not isinstance(part, dict):
        return None
    if _finite(part.get(f"{metric}_norm")):
        return float(part[f"{metric}_norm"])
    per_target = part.get("per_target")
    rows = (
        [r for r in per_target.values() if isinstance(r, dict) and r.get("count")]
        if isinstance(per_target, dict)
        else []
    )
    values: list[Any] = [r.get(_NORMALISED_OF[metric]) for r in rows]
    numbers = [float(v) for v in values if _finite(v)]
    return sum(numbers) / len(numbers) if numbers and len(numbers) == len(values) else None


def normalised_regression(card: dict[str, Any], results: dict[str, Any]) -> dict[str, Any]:
    """The regression card of two targets or more, shown by its normalised error (#2598, #3180).

    A model saved before the run was shown by ``rmse_norm`` or ``mae_norm`` names ``rmse`` or ``mae``: the
    mean of each target's error in its own unit, which a target in grams dominates over one in years. Its
    validation and test are recalculated in the normalised error, which the results hold (or the errors of the
    targets give back).

    Args:
        card: The card of the model (``model.json``).
        results: ``results.json`` of the model.

    Returns:
        ``{metric, value}`` to put over the card, ``{mixed_units: True}`` when the results cannot give the
        normalised error (the card keeps its value and the screen says what it is), or ``{}`` when the card
        needs nothing.
    """
    metric = card.get("metric")
    if (
        card.get("task_kind") != "regression"
        or metric not in _NORMALISED_OF
        or len(card.get("classes") or []) < 2
    ):
        return {}
    value = _normalised_part(results.get("val"), metric)
    if value is None:
        return {"mixed_units": True}
    return {"metric": f"{metric}_norm", "value": value}


def with_normalised_parts(results: dict[str, Any]) -> dict[str, Any]:
    """The results with ``rmse_norm`` and ``mae_norm`` filled in on validation and test from their targets.

    Args:
        results: ``results.json`` of a model.

    Returns:
        A copy whose ``val`` and ``test`` carry the normalised errors that their targets give (unchanged when
        they already carry them, or the results are not a regression's).
    """
    out = dict(results)
    for name in ("val", "test"):
        part = results.get(name)
        if not isinstance(part, dict) or not isinstance(part.get("per_target"), dict):
            continue
        filled = {m: _normalised_part(part, m) for m in _NORMALISED_OF if f"{m}_norm" not in part}
        out[name] = {**part, **{f"{m}_norm": v for m, v in filled.items() if v is not None}}
    return out


class ModelStore:
    """Saved models of one project."""

    def __init__(self, project_dir: Path) -> None:
        """Open the models of a project.

        Args:
            project_dir: folder of the project (the models are in ``models/`` inside it).
        """
        self.project_dir = project_dir
        self.dir = project_dir / "models"
        self._lock = _lock_for(self.dir)

    @property
    def lock(self) -> threading.RLock:
        """The lock of the project's models (re-entrant), for a change made of several steps.

        Returns:
            The lock every store object of this project shares.
        """
        return self._lock

    def path(self, number: int) -> Path:
        """Folder of a model.

        Args:
            number: number of the model.

        Returns:
            ``models/m<number>`` (it may not exist).
        """
        return self.dir / f"m{number}"

    def _numbers(self) -> builtins.list[int]:
        """Numbers of the model folders, oldest first.

        Returns:
            The numbers found in ``models/`` (empty when the folder does not exist).
        """
        if not self.dir.exists():
            return []
        return sorted(int(p.name[1:]) for p in self.dir.glob("m*") if p.is_dir() and p.name[1:].isdigit())

    def has(self, number: int) -> bool:
        """Whether a model exists (its folder holds ``model.json``).

        Args:
            number: number of the model.

        Returns:
            ``True`` when the model is saved in the project.
        """
        return (self.path(number) / "model.json").exists()

    def _require(self, number: int) -> Path:
        """Folder of a model that exists.

        Args:
            number: number of the model.

        Returns:
            The folder of the model.

        Raises:
            ModelNotFound: the model has no ``model.json``.
        """
        if not self.has(number):
            raise ModelNotFound(number)
        return self.path(number)

    def _reserve(self) -> tuple[int, Path]:
        """Create the folder of the next model (call with the lock held).

        Returns:
            The new number and its (empty) folder; the counter is moved past it.
        """
        number = next_number(self.dir, self._numbers())
        folder = self.path(number)
        folder.mkdir(parents=True)
        keep_number(self.dir, number)
        return number, folder

    def _first_is_current(self, number: int) -> None:
        """Make a new model the current one when the project has none (call with the lock held).

        Args:
            number: number of the new model.
        """
        if self.current() is None:
            write_json(self.dir / "current.json", {"model": number})

    def current(self) -> int | None:
        """Number of the current model, or ``None``.

        Returns:
            The number recorded in ``current.json`` when that model still exists, otherwise ``None``.
        """
        value = (read_json(self.dir / "current.json", {}) or {}).get("model")
        return value if isinstance(value, int) and (self.path(value) / "model.json").exists() else None

    def save_run(self, run_number: int, note: str = "") -> dict[str, Any]:
        """Save the best weights of a finished run (:func:`savable`) as the next model.

        The weights are moved, not copied: they exist once, in the model's folder (the run keeps its curves,
        results and log), and ``last.pt`` is removed. The first model becomes the current one. A grid or all-
        folds run is saved with the configuration of its best child (the one the weights were trained with:
        its ``config.yaml``, model and start); the run's own, with the lists of the grid, is kept as
        ``grid.yaml``.

        Args:
            run_number: number of the finished run.
            note: free text kept on the card.

        Returns:
            The card of the new model.

        Raises:
            RunNotFound: unknown run, or the best child of a grid run has no ``config.yaml``.
            ModelError: the run is not finished, has no weights, is already saved, or has no list of
                classes and its dataset version was deleted.
        """
        runs = RunStore(self.project_dir)
        run = runs.get(run_number)
        if not savable(run):
            raise ModelError("run_not_finished", "Only a finished training run can be saved as a model.")
        run_dir = runs.path(run_number)
        self._check_unsaved(run_number)
        if not (run_dir / WEIGHTS).exists():
            raise ModelError("run_no_weights", "This training run has no weights to save.")
        run_config = runs.config(run_number)
        best_child = run.get("best_child")
        config_file = runs.child_path(run_number, best_child) / RUN_CONFIG_FILE if best_child else None
        config = runs.child_config(run_number, best_child) if best_child else run_config
        results = runs.results(run_number) or {}
        spec = get_model(config.model)
        # a regression of two targets or more is shown by its normalized error (``selection``, #2598)
        metric = (
            results.get("selection")
            or results.get("metric")
            or config.metric
            or (spec.default_metric() if spec else "")
        )
        classes = self._run_classes(run, config.dataset)
        points = self._keypoints_of(spec, config.dataset)
        sha256 = file_sha256(run_dir / WEIGHTS)  # of the weights as they are moved below
        # the resize policy the weights were trained with (a grid run: that of its best child)
        children = run.get("children") or []
        best: dict[str, Any] = next((c for c in children if c.get("id") == run.get("best_child")), {})
        with self._lock:
            self._check_unsaved(run_number)
            number, folder = self._reserve()
            if config_file is None:
                shutil.copy2(run_dir / RUN_CONFIG_FILE, folder / RUN_CONFIG_FILE)
            else:  # the weights' own configuration; the grid's lists stay beside it
                shutil.copy2(config_file, folder / RUN_CONFIG_FILE)
                shutil.copy2(run_dir / RUN_CONFIG_FILE, folder / "grid.yaml")
            write_json(folder / RUN_RESULTS_FILE, results)
            card: dict[str, Any] = {
                "number": number,
                "created": now(),
                "note": str(note or "").strip(),
                "run": run_number,
                "child": best_child,
                "model": config.model,
                "task_kind": spec.task_kind if spec else "",
                "num_keypoints": points,
                "dataset": config.dataset,
                "fold": run_config.fold,
                "dataset_fingerprint": config.dataset_fingerprint,
                "start": config.start,
                "mode": run_config.mode,
                "metric": metric,
                "value": (run.get("best") or {}).get("value"),
                "best_fold_value": (run.get("best") or {}).get("best_fold_value"),
                "classes": classes,
                "device": run.get("device"),
                "resize": run.get("resize") or best.get("resize"),
                # the tiles it was trained on (#331): pre-annotation and evaluation start from them
                **({"tiling": tiles} if (tiles := run.get("tiling") or best.get("tiling")) else {}),
                "packages": run.get("packages"),
                "activelabel_version": run.get("activelabel_version"),  # the app that trained it (#2830)
                "size": (run_dir / WEIGHTS).stat().st_size,
                "sha256": sha256,
                "exports": {},
                **suggested_thresholds(results),
            }
            # the weights are in the model's folder before its card, and leave the run only after it (#4525):
            # a stop in between leaves a folder no card names, or the weights twice, never a card without them
            share_file(run_dir / WEIGHTS, folder / WEIGHTS)
            if (run_dir / ENVIRONMENT_FILE).exists():  # runs before #888 have none
                shutil.copy2(run_dir / ENVIRONMENT_FILE, folder / ENVIRONMENT_FILE)
            write_json(folder / "model.json", card)
            (run_dir / WEIGHTS).unlink(missing_ok=True)
            self._first_is_current(number)
        (run_dir / CHECKPOINT).unlink(missing_ok=True)
        return self.get(number)

    def _check_unsaved(self, run_number: int) -> None:
        """Refuse a run that is already saved as a model.

        Args:
            run_number: number of the run.

        Raises:
            ModelError: ``run_already_saved``, with the number of its model.
        """
        for existing in self.list():
            if existing.get("run") == run_number:
                raise ModelError(
                    "run_already_saved",
                    f"This training run is already saved as m{existing['number']}.",
                    model=existing["number"],
                )

    def _run_classes(self, run: dict[str, Any], dataset: int) -> builtins.list[str]:
        """The classes a run was trained with: recorded when it started (older runs: read from its version).

        Args:
            run: the run's ``run.json``.
            dataset: number of its dataset version.

        Returns:
            The classes, in the order of the model's outputs.

        Raises:
            ModelError: ``run_dataset_deleted`` when the run has no list and its version was deleted.
        """
        classes = run.get("classes")
        if not classes:
            try:
                classes = DatasetStore(self.project_dir).read(dataset)["classes"]
            except KeyError:  # DatasetNotFound, or a version without classes
                raise ModelError(
                    "run_dataset_deleted",
                    "The data split version of this run was deleted and the run has no list of classes.",
                ) from None
        return list(classes)

    def _keypoints_of(self, spec: Any, dataset: int) -> int | None:
        """Points per object a pose model was trained with (read from its dataset version's labels).

        Args:
            spec: catalog entry of the model, or ``None``.
            dataset: number of the dataset version.

        Returns:
            The common number of points, or ``None`` when the model is not a pose model, the version is
            gone, or the labels have no common count.
        """
        if spec is None or spec.task_kind != "keypoints":
            return None
        try:
            labels = DatasetStore(self.project_dir).read(dataset).get("labels") or {}
        except DatasetNotFound:
            return None
        return common_count(len(lb.get("keypoints") or []) for own in labels.values() for lb in own)

    def add_public(
        self, public_id: str, mapping: dict[str, str], project_classes: list[str], note: str = ""
    ) -> dict[str, Any]:
        """Add a public pretrained model (no local training) as the next model.

        An open-vocabulary model (#625) takes no mapping: it looks for the project's classes by name, so its
        card has ``open_vocabulary`` and no mapping or classes (it writes the project's current classes).

        Args:
            public_id: id in training.public_models.
            mapping: public category → project class; categories not in it are ignored (an
                open-vocabulary model ignores it).
            project_classes: the project's classes (every target of the mapping must be one).
            note: free text (at most 500 characters are kept).

        Returns:
            The card of the new model.

        Raises:
            ModelError: unknown public model, an empty mapping, a category or class that does not exist, or
                an open-vocabulary model for a project without classes.
        """
        model = get_public(public_id)
        if model is None:
            raise ModelError("public_model_not_found", "This public model does not exist.")
        if model.open_vocabulary:
            if not project_classes:
                raise ModelError(
                    "open_vocabulary_no_classes", "Add the project's classes first: the model looks for them."
                )
            mapping = {}
        mapping = {str(k): str(v) for k, v in (mapping or {}).items() if v}
        if not mapping and not model.open_vocabulary:
            raise ModelError(
                "mapping_empty", "Map at least one of the model's categories to a class of the project."
            )
        unknown = sorted(set(mapping) - set(model.classes()))
        if unknown:
            raise ModelError(
                "mapping_unknown_category",
                f"The model has no category named {', '.join(unknown)}.",
                categories=unknown,
            )
        missing = sorted(set(mapping.values()) - set(project_classes))
        if missing:
            raise ModelError(
                "mapping_unknown_class",
                f"The project has no class named {', '.join(missing)}.",
                classes=missing,
            )
        with self._lock:
            number, folder = self._reserve()
            card: dict[str, Any] = {
                "number": number,
                "created": now(),
                "note": str(note or "").strip()[:500],
                "source": "public",
                "public": model.id,
                "run": None,
                "model": model.builder,
                "label": model.label,
                "task_kind": model.task_kind,
                "num_keypoints": len(model.keypoints) or None,
                "mapping": mapping,
                "classes": [c for c in project_classes if c in set(mapping.values())],
                "open_vocabulary": model.open_vocabulary,
                "metric": "",
                "value": None,
                "size": None,
                "exports": {},
            }
            write_json(folder / "model.json", card)
            self._first_is_current(number)
        return self.get(number)

    def add_own(self, card: dict[str, Any], staged: Path | None) -> dict[str, Any]:
        """Add a model trained elsewhere (training.own_models) as the next model.

        Args:
            card: its card fields (``own_models.new_card``); ``number``, ``created`` and ``size`` are added.
            staged: a folder whose files become the model's (moved), or ``None`` (a Hugging Face Hub id).

        Returns:
            The card of the new model.
        """
        with self._lock:
            number, folder = self._reserve()
            if staged is not None:
                for item in staged.iterdir():
                    shutil.move(str(item), folder / item.name)
            size = sum(p.stat().st_size for p in folder.rglob("*") if p.is_file())
            write_json(
                folder / "model.json", {"number": number, "created": now(), **card, "size": size or None}
            )
            self._first_is_current(number)
        return self.get(number)

    def add_imported(self, card: dict[str, Any], staged: Path) -> dict[str, Any]:
        """Add a model from the package of another project (training.models.package_import) as the next model.

        Args:
            card: its card fields; ``number`` and ``created`` are added.
            staged: a folder whose files become the model's (moved).

        Returns:
            The card of the new model.
        """
        with self._lock:
            number, folder = self._reserve()
            for item in staged.iterdir():
                shutil.move(str(item), folder / item.name)
            full = {"number": number, "created": now(), **card}
            write_json(folder / "model.json", full)
            self._first_is_current(number)
        return self.get(number)

    def get(self, number: int) -> dict[str, Any]:
        """The card of a model, with ``current``.

        Args:
            number: number of the model.

        Returns:
            The card, with ``current`` telling whether it is the current model, and ``export_formats``.

        Raises:
            ModelNotFound: unknown number.
        """
        card = dict(read_json(self._require(number) / "model.json"))
        return {
            **card,
            "current": self.current() == number,
            "export_formats": export_formats(card),
        }

    def results(self, number: int) -> dict[str, Any]:
        """``results.json`` of a model (the run's results when it was saved).

        Args:
            number: number of the model.

        Returns:
            The results (empty when the file is missing or empty).

        Raises:
            ModelNotFound: unknown number.
        """
        return with_normalised_parts(dict(read_json(self._require(number) / RUN_RESULTS_FILE, {}) or {}))

    def list(self) -> builtins.list[dict[str, Any]]:
        """Cards of every model, newest first.

        Returns:
            One card per model, each with ``current`` and ``export_formats``.
        """
        current = self.current()
        out = []
        for n in reversed(self._numbers()):
            card = read_json(self.path(n) / "model.json")
            if card:
                out.append(
                    {
                        **card,
                        "current": current == n,
                        "export_formats": export_formats(card),
                    }
                )
        return out

    def update(self, number: int, **fields: Any) -> dict[str, Any]:
        """Change fields of ``model.json`` (``number``, ``created`` and ``run`` stay).

        Args:
            number: number of the model.
            **fields: fields to set; ``number``, ``created``, ``run`` and ``current`` are ignored.

        Returns:
            The card after the change.

        Raises:
            ModelNotFound: unknown number.
        """
        with self._lock:
            folder = self._require(number)
            card = dict(read_json(folder / "model.json"))
            card.update({k: v for k, v in fields.items() if k not in ("number", "created", "run", "current")})
            write_json(folder / "model.json", card)
        return self.get(number)

    def set_check(self, number: int, **fields: Any) -> dict[str, Any]:
        """Change the state of the check of an own model (``status``, ``error``, ``found``…; #728).

        Args:
            number: number of the model.
            **fields: fields merged into its ``check``.

        Returns:
            The card after the change.

        Raises:
            ModelNotFound: unknown number.
        """
        with self._lock:
            folder = self._require(number)
            card = dict(read_json(folder / "model.json"))
            card["check"] = {**(card.get("check") or {}), **fields}
            write_json(folder / "model.json", card)
        return self.get(number)

    def set_export(self, number: int, fmt: str, **fields: Any) -> dict[str, Any]:
        """Change the state of one export (``status``, ``error``, ``size``…).

        Args:
            number: number of the model.
            fmt: export format.
            **fields: fields merged into the export's state.

        Returns:
            The card after the change.

        Raises:
            ModelNotFound: unknown number.
        """
        with self._lock:
            folder = self._require(number)
            card = dict(read_json(folder / "model.json"))
            exports = dict(card.get("exports") or {})
            exports[fmt] = {**(exports.get(fmt) or {}), **fields}
            card["exports"] = exports
            write_json(folder / "model.json", card)
        return self.get(number)

    def set_current(self, number: int | None) -> None:
        """Mark a model as the current one (``None``: no current model).

        The curation and pre-annotation use it.

        Args:
            number: number of the model, or ``None``.

        Raises:
            ModelNotFound: unknown number.
        """
        with self._lock:
            if number is not None:
                self._require(number)
            write_json(self.dir / "current.json", {"model": number})

    def file(self, number: int, name: str) -> Path:
        """Path of the weights (``best.pt``) or of an export file of a model.

        Args:
            number: number of the model.
            name: file name (the weights or one of ``EXPORT_FILES``).

        Returns:
            The path of the existing file.

        Raises:
            ModelFileMissing: unknown model, or the file does not exist.
        """
        ref = f"{number}/{name}"
        if name not in (WEIGHTS, *EXPORT_FILES.values()):
            raise ModelFileMissing(ref)
        try:
            path = self._require(number) / name
        except ModelNotFound:
            raise ModelFileMissing(ref) from None
        if not path.exists():
            raise ModelFileMissing(ref)
        return path

    def delete(self, number: int) -> None:
        """Remove a model and its files (its number is not reused; a current model stops being current).

        Args:
            number: number of the model.

        Raises:
            ModelNotFound: unknown number.
            ModelError: an export of the model is running.
            OSError: a file of the model is in use (nothing was removed).
        """
        with self._lock:
            card = self.get(number)
            if any((e or {}).get("status") in UNFINISHED for e in (card.get("exports") or {}).values()):
                raise ModelError("export_running", "An export of this model is running: wait for it to end.")
            # renamed first: if a file is in use the rename fails and the model stays as it was
            trash = self.dir / f".deleting-m{number}"
            shutil.rmtree(trash, ignore_errors=True)
            self.path(number).rename(trash)
            shutil.rmtree(trash, ignore_errors=True)
            if card["current"]:
                write_json(self.dir / "current.json", {"model": None})
