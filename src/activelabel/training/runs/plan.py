"""What a training selection makes before it is created: count, breakdown, limit, download and time (#730).

The count and its factors come from the raw selection, so they are known even when the selection is not
valid (more than :data:`~activelabel.training.runs.config.MAX_GRID` trainings, a value out of range). The time
is an estimate from the finished trainings of the project (see :func:`estimate`).
"""

from __future__ import annotations

import math
import statistics
from collections.abc import Mapping
from typing import Any

from activelabel.core.constants import DONE
from activelabel.datasets.store import DatasetNotFound, DatasetStore
from activelabel.training.catalog.registry import get_model
from activelabel.training.catalog.types import ModelSpec
from activelabel.training.runs import search
from activelabel.training.runs.config import MAX_GRID, WARN_GRID, RunConfig, run_order
from activelabel.training.runs.listing import duration_ms
from activelabel.training.runs.store import RunNotFound, RunStore

#: seconds a training spends outside its epochs (start of the process, data loading, evaluation, weights) when
#: no finished training of the project tells it (:attr:`History.overhead`)
OVERHEAD_SECONDS = 10.0
#: a training whose time outside its epochs is longer than this says nothing about the next one (a pause)
MAX_OVERHEAD_SECONDS = 600.0
#: the image size the time per image is brought to, so trainings at other sizes compare
REFERENCE_SIZE = 224
#: low and high factors of the estimate's range, by its basis
RANGES = {"history": (0.75, 1.3), "similar": (0.5, 2.0)}


def factors(data: Mapping[str, Any], folds: int) -> list[dict[str, Any]]:
    """The dimensions of a selection with two values or more, in the order the run trains them.

    Read from the raw selection (an API body), without validating it: a list that is not a list counts as
    one value.

    Args:
        data: the selection (``models``, ``grid``, ``fold``, ...).
        folds: number of folds of the dataset version (0 when it has none).

    Returns:
        ``{name, count, values}`` per dimension: ``model`` first (ids in run order), the grid names sorted
        (``trials`` instead, without values, for a random search, #968), ``fold`` last (when ``fold`` is
        ``"all"``, or absent on a K-fold version).
    """
    out: list[dict[str, Any]] = []
    models = data.get("models")
    if isinstance(models, list) and len(models) > 1:
        out.append({"name": "model", "count": len(models), "values": _model_order(models)})
    grid = data.get("grid")
    asked = data.get("search")
    trials = asked.get("trials") if isinstance(asked, Mapping) else None
    if (
        data.get("mode") == "random"
        and isinstance(trials, int)
        and not isinstance(trials, bool)
        and trials > 1
    ):
        out.append({"name": "trials", "count": trials, "values": []})
    elif isinstance(grid, Mapping):
        for name in sorted(map(str, grid)):
            values = grid[name]
            if isinstance(values, list) and len(values) > 1:
                out.append({"name": name, "count": len(values), "values": list(values)})
    if folds > 1 and data.get("fold") in ("all", None):
        out.append({"name": "fold", "count": folds, "values": list(range(folds))})
    return out


def _model_order(ids: list[Any]) -> list[Any]:
    """Model ids in the order a run trains them (unknown ids last, as given).

    Args:
        ids: the ids as chosen.

    Returns:
        The ids, smallest model first.
    """
    known = [m for i in ids if isinstance(i, str) and (m := get_model(i)) is not None]
    ordered = [m.id for m in run_order(known)]
    return ordered + [i for i in ids if i not in ordered]


def level(count: int) -> str:
    """How a number of trainings stands against the limit.

    Args:
        count: trainings of the selection.

    Returns:
        ``ok`` below :data:`WARN_GRID`, ``warn`` up to :data:`MAX_GRID`, ``over`` above it.
    """
    if count > MAX_GRID:
        return "over"
    return "warn" if count >= WARN_GRID else "ok"


def download_mb(config: RunConfig) -> float | None:
    """Size of the pretrained weights a run downloads (once per model per run).

    Args:
        config: the validated configuration.

    Returns:
        The sum of the models' file sizes in MB; 0 when every training starts from scratch; ``None`` when a
        model's size is unknown.
    """
    if all(c.start == "scratch" for c in config.expand()):
        return 0.0
    total = 0.0
    for model_id in config.model_ids():
        model = get_model(model_id)
        size = model.as_dict()["file_mb"] if model else None
        if size is None:
            return None
        total += float(size)
    return round(total, 1)


def drawn(config: RunConfig) -> list[dict[str, Any]] | None:
    """The combinations a random search will train, for the plan to show before the run is queued (#968).

    Args:
        config: the validated configuration.

    Returns:
        ``{name: value}`` per drawn combination, in the order the run trains them; ``None`` in the other
        modes.
    """
    return search.combinations(config.search) if config.mode == "random" and config.search else None


def train_images(version: dict[str, Any], fold: Any) -> int:
    """Number of training images of a training on a dataset version.

    Args:
        version: the stored dataset version (``parts``, ``folds``).
        fold: the training's fold (an index on a K-fold version).

    Returns:
        The images of the training part (the other folds on a K-fold version).
    """
    folds = version.get("folds")
    if folds:
        index = fold if isinstance(fold, int) and 0 <= fold < len(folds) else 0
        return sum(len(f) for k, f in enumerate(folds) if k != index)
    return len((version.get("parts") or {}).get("train") or [])


class History:
    """Seconds per training image per epoch of the finished trainings of a project, per model.

    The time of an epoch grows with the number of training images and with the image's area, so each finished
    training gives a *rate*: the median seconds of its epochs over (images x (size / 224)^2).
    """

    def __init__(self, project_dir: Any) -> None:
        """Read the finished single runs and grid children of a project.

        Args:
            project_dir: folder of the project.
        """
        self.rates: dict[str, list[float]] = {}
        self.overheads: list[float] = []
        store = RunStore(project_dir)
        datasets = DatasetStore(project_dir)
        versions: dict[int, dict[str, Any] | None] = {}
        for run in store.list():
            for config, metrics, spent in _finished(store, run):
                if config.dataset not in versions:
                    try:
                        versions[config.dataset] = datasets.read(config.dataset)
                    except DatasetNotFound:
                        versions[config.dataset] = None
                version = versions[config.dataset]
                rate = _rate(config, metrics, version) if version else None
                if rate is not None:
                    self.rates.setdefault(config.model, []).append(rate)
                    outside = _overhead(metrics, spent)
                    if outside is not None:
                        self.overheads.append(outside)

    @property
    def overhead(self) -> float:
        """Seconds a training spends outside its epochs: the median of the finished ones, else the default.

        Returns:
            The seconds (the default :data:`OVERHEAD_SECONDS` without a finished training that was timed).
        """
        return statistics.median(self.overheads) if self.overheads else OVERHEAD_SECONDS

    def seconds(self, child: RunConfig, images: int) -> tuple[float, str] | None:
        """Estimated seconds of one training.

        Args:
            child: the training's single-mode configuration.
            images: its training images.

        Returns:
            ``(seconds, basis)``: ``history`` from trainings of the same model, ``similar`` from other models
            of the same kind of task scaled by their number of parameters; ``None`` without either.
        """
        model = get_model(child.model)
        if model is None:
            return None
        rate, basis = self._rate_of(model)
        if rate is None:
            return None
        params = child.effective_params(model)
        area = (float(params.get("image_size") or model.image_size) / REFERENCE_SIZE) ** 2
        return int(params["epochs"]) * rate * images * area + self.overhead, basis

    def _rate_of(self, model: ModelSpec) -> tuple[float | None, str]:
        """The rate of a model: its own, else that of similar models scaled by size.

        Args:
            model: catalog entry.

        Returns:
            ``(rate, basis)``; the rate is ``None`` when no finished training can tell.
        """
        own = self.rates.get(model.id)
        if own:
            return statistics.median(own), "history"
        if not model.params_m:
            return None, "similar"
        scaled = []
        for other_id, rates in self.rates.items():
            other = get_model(other_id)
            if other and other.task_kind == model.task_kind and other.params_m:
                scaled += [r * model.params_m / other.params_m for r in rates]
        return (statistics.median(scaled) if scaled else None), "similar"

    def runs(self, ids: list[str]) -> int:
        """How many finished trainings of these models the history has.

        Args:
            ids: catalog ids.

        Returns:
            The number of finished trainings of those models (of any model when none of them has one).
        """
        own = sum(len(self.rates.get(i, [])) for i in ids)
        return own or sum(len(r) for r in self.rates.values())


def _finished(
    store: RunStore, run: dict[str, Any]
) -> list[tuple[RunConfig, list[dict[str, Any]], float | None]]:
    """The finished trainings of a run: the run itself, or its finished children.

    Args:
        store: the project's runs.
        run: ``run.json`` of the run.

    Returns:
        ``(configuration, metrics per epoch, seconds the training took)`` of each finished single training
        (unreadable ones left out; the seconds are ``None`` when it was not timed).
    """
    number = run["number"]
    try:
        if run.get("children"):
            return [
                (store.child_config(number, c["id"]), store.metrics(number, c["id"]), _spent(c))
                for c in run["children"]
                if c.get("status") == DONE
            ]
        if run.get("status") == DONE:
            return [(store.config(number), store.metrics(number), _spent(run))]
    except (RunNotFound, OSError, ValueError):
        pass
    return []


def _spent(run: dict[str, Any]) -> float | None:
    """Seconds a finished training took, from its start to its end.

    Args:
        run: the run or the child as stored.

    Returns:
        The seconds, or ``None`` when it was not timed.
    """
    ms = duration_ms(run)
    return None if ms is None else ms / 1000


def _overhead(metrics: list[dict[str, Any]], spent: float | None) -> float | None:
    """Seconds a finished training spent outside its epochs (process start, data, evaluation, export).

    Args:
        metrics: its metrics per epoch (``seconds`` of each epoch).
        spent: the seconds it took, or ``None`` when it was not timed.

    Returns:
        The seconds, or ``None`` when they cannot be told (not timed, or longer than a training would take).
    """
    if spent is None:
        return None
    epochs = sum(
        float(m["seconds"])
        for m in metrics
        if isinstance(m.get("seconds"), (int, float)) and math.isfinite(m["seconds"]) and m["seconds"] > 0
    )
    outside = spent - epochs
    return outside if 0 < outside <= MAX_OVERHEAD_SECONDS else None


def _rate(config: RunConfig, metrics: list[dict[str, Any]], version: dict[str, Any]) -> float | None:
    """Seconds per training image per epoch at the reference size, of one finished training.

    Args:
        config: its single-mode configuration.
        metrics: its metrics per epoch (``seconds`` of each epoch).
        version: its stored dataset version.

    Returns:
        The rate, or ``None`` when the training recorded no time or had no images.
    """
    seconds = [
        float(m["seconds"])
        for m in metrics
        if isinstance(m.get("seconds"), (int, float)) and math.isfinite(m["seconds"]) and m["seconds"] > 0
    ]
    images = train_images(version, config.fold)
    model = get_model(config.model)
    if not seconds or not images or model is None:
        return None
    size = float(config.params.get("image_size") or model.image_size)
    return statistics.median(seconds) / (images * (size / REFERENCE_SIZE) ** 2)


def estimate(history: History, children: list[RunConfig], version: dict[str, Any]) -> dict[str, Any] | None:
    """Time range of the trainings of a run, from the history of the project.

    Args:
        history: finished trainings of the project.
        children: the single-mode configurations the run trains.
        version: the stored dataset version.

    Returns:
        ``{seconds, seconds_low, seconds_high, basis, runs}`` (``basis`` ``similar`` as soon as one
        training has no history of its own model), or ``None`` when a training cannot be estimated.
    """
    total = 0.0
    bases = set()
    for child in children:
        found = history.seconds(child, train_images(version, child.fold))
        if found is None:
            return None
        total += found[0]
        bases.add(found[1])
    if not children:
        return None
    basis = "similar" if "similar" in bases else "history"
    low, high = RANGES[basis]
    ids = sorted({c.model for c in children})
    return {
        "seconds": round(total),
        "seconds_low": round(total * low),
        "seconds_high": round(total * high),
        "basis": basis,
        "runs": history.runs(ids),
    }
