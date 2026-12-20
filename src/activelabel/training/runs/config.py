"""Run configuration: what is needed to repeat a training run (see docs/TRAINING.md).

A configuration never holds a device or a path: those are decided when the run starts.
"""

from __future__ import annotations

import itertools
import math
from dataclasses import dataclass, field, replace
from typing import Any

import yaml

from activelabel.core.errors import CodedError
from activelabel.core.textcheck import message_of
from activelabel.labels.tasks import TILE_KINDS
from activelabel.training.catalog import augmentations
from activelabel.training.catalog.registry import get_model
from activelabel.training.catalog.types import METRICS, STARTS, TILE_PARAM_NAMES, ModelSpec
from activelabel.training.runs import search as random_search
from activelabel.training.workers import imbalance

#: The C YAML loader when PyYAML has it: it reads the configurations of a long runs list much faster (#1775).
_LOADER = getattr(yaml, "CSafeLoader", yaml.SafeLoader)

#: most trainings (models x combinations x folds) one run may make
MAX_GRID = 50
#: from this number of trainings the new-run dialog warns that the run is close to the limit (#730)
WARN_GRID = 40
MODES = ("single", "grid", "random", "replicas")
KEYS = (
    "dataset",
    "dataset_fingerprint",
    "fold",
    "model",
    "models",
    "start",
    "mode",
    "metric",
    "params",
    "grid",
    "search",
    "augmentations",
)


class ConfigError(CodedError):
    """The configuration is not valid (a :class:`~activelabel.core.errors.CodedError`, readable)."""


@dataclass
class RunConfig:
    """Options of a run.

    Attributes:
        dataset: dataset version number.
        dataset_fingerprint: fingerprint of that version when the run was created.
        fold: ``None`` (version without folds), ``"all"`` or a fold index (K-fold versions).
        model: catalogue id (with ``models``: the first of them in the order the run trains them).
        models: the catalogue ids the grid varies as one more dimension (#730), in the order the run trains
            them; ``None`` when the run has one model.
        start: ``transfer``, ``finetune`` or ``scratch``.
        mode: ``single``, ``grid``, ``random`` (a random search, #968) or ``replicas`` (one configuration
            trained with each seed of ``grid['seed']``, #965).
        params: hyperparameters set explicitly (the rest take the catalogue default).
        grid: hyperparameter name -> list of values (grid mode); ``start`` may be a grid key.
        search: ``{trials, seed, space}`` of a random search (:mod:`~activelabel.training.runs.search`);
            ``None`` in the other modes.
        metric: selection metric ("" = the default of the model's kind of task).
        augmentations: the augmentation techniques ``[{"name", "params"}]`` of the ``custom`` augmentation
            level; ``None`` with a preset level (configurations made before techniques could be chosen
            have none).
    """

    dataset: int
    model: str
    fold: int | str | None = None
    start: str = "transfer"
    mode: str = "single"
    params: dict[str, Any] = field(default_factory=dict)
    grid: dict[str, list[Any]] = field(default_factory=dict)
    metric: str = ""
    dataset_fingerprint: str = ""
    augmentations: list[dict[str, Any]] | None = None
    models: list[str] | None = None
    search: dict[str, Any] | None = None

    def to_dict(self) -> dict[str, Any]:
        """Plain dict in a stable key order (params and grid sorted by name).

        Returns:
            The options as a dict; ``models`` and ``augmentations`` only when there is a list, ``search`` only
            in a random search.
        """
        out: dict[str, Any] = {
            "dataset": self.dataset,
            "dataset_fingerprint": self.dataset_fingerprint,
            "fold": self.fold,
            "model": self.model,
        }
        if self.models is not None:
            out["models"] = list(self.models)
        out |= {
            "start": self.start,
            "mode": self.mode,
            "metric": self.metric,
            "params": {k: self.params[k] for k in sorted(self.params)},
            "grid": {k: list(self.grid[k]) for k in sorted(self.grid)},
        }
        if self.search is not None:
            out["search"] = dict(self.search)
        if self.augmentations is not None:
            out["augmentations"] = [dict(e) for e in self.augmentations]
        return out

    @classmethod
    def from_dict(cls, data: Any) -> RunConfig:
        """Build from a dict (API body or YAML).

        Args:
            data: the options (only the keys of ``KEYS`` are allowed).

        Returns:
            The configuration (not yet checked against the catalogue: see ``validate``).

        Raises:
            ConfigError: not a mapping, unknown key (for example a device or a path), a missing dataset or
                model (``models`` may take the place of ``model``), or ``models`` not a list of ids.
        """
        if not isinstance(data, dict):
            raise ConfigError("config_not_mapping", "The configuration must be a mapping of options.")
        unknown = set(data) - set(KEYS)
        if unknown:
            raise ConfigError(
                "config_unknown_options",
                f"Unknown option(s): {', '.join(sorted(map(str, unknown)))}.",
                options=sorted(map(str, unknown)),
            )
        models = _model_ids(data.get("models"))
        for key in ("dataset", "model"):
            if data.get(key) in (None, "") and not (key == "model" and models):
                raise ConfigError("config_choose", f"Choose the {key}.", field=key)
        params, grid = data.get("params") or {}, data.get("grid") or {}
        if not isinstance(params, dict) or not isinstance(grid, dict):
            raise ConfigError("config_params_not_mapping", "'params' and 'grid' must be mappings.")
        if any(not isinstance(v, list) for v in grid.values()):
            raise ConfigError("grid_entry_not_list", "Every grid entry must be a list of values.")
        dataset = data["dataset"]
        if isinstance(dataset, bool) or not isinstance(dataset, int):
            raise ConfigError("dataset_not_number", "The dataset version must be a number.")
        return cls(
            dataset=dataset,
            model=str(data.get("model") or (models or [""])[0]),
            fold=data.get("fold"),
            start=data.get("start") or "transfer",
            mode=data.get("mode") or "single",
            params=dict(params),
            grid={str(k): list(v) for k, v in grid.items()},
            metric=data.get("metric") or "",
            dataset_fingerprint=data.get("dataset_fingerprint") or "",
            augmentations=data.get("augmentations"),
            models=models,
            search=data.get("search"),
        )

    def to_yaml(self) -> str:
        """The ``config.yaml`` text.

        Returns:
            The configuration as YAML.
        """
        return yaml.safe_dump(self.to_dict(), sort_keys=False, allow_unicode=True)

    @classmethod
    def from_yaml(cls, text: str) -> RunConfig:
        """Inverse of :meth:`to_yaml`.

        Args:
            text: the ``config.yaml`` text.

        Returns:
            The configuration.

        Raises:
            ConfigError: invalid YAML or content.
        """
        try:
            return cls.from_dict(yaml.load(text, Loader=_LOADER))  # noqa: S506 - a safe loader
        except yaml.YAMLError:
            raise ConfigError("config_invalid_yaml", "The configuration is not valid YAML.") from None

    def model_ids(self) -> list[str]:
        """The catalogue ids this run trains, in the order it trains them.

        Returns:
            ``models``, or ``[model]`` when the run has one model.
        """
        return list(self.models) if self.models else [self.model]

    def effective_params(self, model: ModelSpec | None = None) -> dict[str, Any]:
        """Every parameter of the model (catalogue default unless set here), ``start`` included.

        Args:
            model: catalogue entry; by default the one named by ``self.model``.

        Returns:
            Parameter name to value.

        Raises:
            ConfigError: the model is unknown.
        """
        spec = model or get_model(self.model)
        if spec is None:
            raise ConfigError("model_unknown", f"Unknown model '{self.model}'.", model=self.model)
        values = {p.name: p.default for p in spec.param_specs()}
        values.update(self.params)
        values["start"] = self.start
        return values

    def is_composite(self) -> bool:
        """True for a grid, random search, replicas or a run over every fold: it trains several children.

        Returns:
            Whether the run has children.
        """
        return self.mode in ("grid", "random", "replicas") or self.fold == "all"

    def varied(self) -> list[str]:
        """The hyperparameters the combinations of this run vary, sorted.

        Returns:
            The names of the grid lists, or of the lists and ranges of a random search.
        """
        return sorted(self.search["space"] if self.search else self.grid)

    def children(self, folds: int) -> list[RunConfig]:
        """Single-mode, single-fold configurations of the trainings this run makes.

        Ordered by grid combination (models inside), then fold (``folds`` children per combination when the
        fold is ``"all"``; one otherwise).

        Args:
            folds: number of folds of the dataset version (used when the fold is ``"all"``).

        Returns:
            The single-mode configurations, each with one fold.
        """
        fold_list: list[int | str | None] = list(range(folds)) if self.fold == "all" else [self.fold]
        return [
            replace(c, fold=f, mode="single", grid={}, search=None) for c in self.expand() for f in fold_list
        ]

    def expand(self) -> list[RunConfig]:
        """One single-mode configuration per grid combination, in a deterministic order.

        Grid names are taken sorted; the first name changes slowest (``itertools.product``). A random search
        takes the combinations it draws (:func:`~activelabel.training.runs.search.combinations`, #968). With
        ``models`` each combination of values is trained with every model in turn (models inside, #730), and
        a model leaves out the settings its library has not got (``ModelSpec.without``). Without a grid, a
        search or models it returns this configuration alone.

        Returns:
            The configurations, one per combination.
        """
        if self.search:
            combos = random_search.combinations(self.search)
        elif self.grid or self.models:
            names = sorted(self.grid)
            combos = [
                dict(zip(names, c, strict=True)) for c in itertools.product(*(self.grid[n] for n in names))
            ]
        else:
            return [self]
        out = []
        for combo in combos:
            values = dict(combo)
            start = values.pop("start", self.start)
            for model_id in self.model_ids():
                spec = get_model(model_id)
                without = spec.without if spec else ()
                params = {k: v for k, v in {**self.params, **values}.items() if k not in without}
                out.append(
                    RunConfig(
                        dataset=self.dataset,
                        model=model_id,
                        fold=self.fold,
                        start=start,
                        mode="single",
                        params=params,
                        metric=self.metric,
                        dataset_fingerprint=self.dataset_fingerprint,
                        augmentations=self.augmentations,
                    )
                )
        return out


def validate(
    config: RunConfig, project_type: str, folds: int = 0, segmentation_mode: str | None = None
) -> RunConfig:
    """Check a configuration against the catalogue and the dataset version.

    With ``models`` (the model as one more dimension of a grid, #730) every fixed value and every grid value
    is checked against each model, the models must share their kind of task, and the trainings counted
    against :data:`MAX_GRID` are models x combinations x folds.

    Args:
        config: the configuration.
        project_type: ``classification``, ``detection``, ``segmentation`` or ``keypoints``.
        folds: number of folds of the dataset version (0 when it has none).
        segmentation_mode: ``instance`` or ``semantic`` for a segmentation project (``None``: no restriction);
            a semantic project cannot train an instance model (an instance one trains both kinds).

    Returns:
        A normalised copy: default metric filled in, fold ``"all"`` for a K-fold version, the ``custom``
        augmentation level set when a list of techniques is given, ``models`` in the order the run trains
        them (:func:`run_order`) with ``model`` the first of them (``models`` is ``None`` with one model).

    Raises:
        ConfigError: with a readable message (also for the augmentation techniques);
            ``model_instance_in_semantic`` (params ``models``) for an instance model in a semantic project.
    """
    models = run_order(_models_of(config, project_type))
    instance = [m.id for m in models if m.task_kind == "instance"]
    if segmentation_mode == "semantic" and instance:
        raise ConfigError(
            "model_instance_in_semantic",
            f"This project is semantic: it cannot train instance models ({', '.join(instance)}).",
            models=instance,
        )
    if config.mode not in MODES:
        raise ConfigError("mode_invalid", "The mode must be 'single', 'grid', 'random' or 'replicas'.")
    if config.start not in STARTS:
        raise ConfigError(
            "start_invalid", f"The start must be one of: {', '.join(STARTS)}.", choices=list(STARTS)
        )
    fold = _check_fold(config.fold, folds)
    metrics, default = METRICS[models[0].task_kind]
    metric = config.metric or default
    if metric not in metrics:
        raise ConfigError(
            "metric_invalid",
            f"The selection metric must be one of: {', '.join(metrics)}.",
            choices=list(metrics),
        )
    params: dict[str, Any] = {}
    for model in models:
        _check_tiles(model, config)
        params |= _check_values(model, config.params)
    grid = _check_grid(models, config)
    found = _check_search(models, config, params)
    lists = random_search.values(found) if found else grid  # every value a training of the run takes
    for model in models:
        _check_pretrained(model, config.start, lists)
        _check_schedule(model, params, lists)
    if models[0].task_kind == "semantic":
        batches = [params["batch_size"]] if "batch_size" in params else []
        batches += lists.get("batch_size", [])
        if any(b < 2 for b in batches):
            raise ConfigError(
                "segmentation_batch_size", "Segmentation models need a batch size of at least 2."
            )
    _check_mode(config.mode, grid, len(models))
    size = (found["trials"] if found else math.prod(len(v) for v in grid.values())) * len(models)
    total = size * (folds if fold == "all" else 1)
    if total > MAX_GRID:
        what = ("The search" if found else "The grid") + (
            " and the folds make" if fold == "all" else " makes"
        )
        raise ConfigError(
            "grid_too_big",
            f"{what} {total} trainings; at most {MAX_GRID} are allowed.",
            total=total,
            max=MAX_GRID,
            folds=fold == "all",
        )

    return RunConfig(
        dataset=config.dataset,
        model=models[0].id,
        fold=fold,
        start=config.start,
        mode=config.mode,
        params=params,
        grid=grid,
        metric=metric,
        dataset_fingerprint=config.dataset_fingerprint,
        augmentations=_check_augmentations(models[0], params, lists, config.augmentations),
        models=[m.id for m in models] if len(models) > 1 else None,
        search=found,
    )


def double_compensations(children: list[RunConfig]) -> int:
    """How many trainings favour rare classes twice: rebalanced sampling and inverse class weights (#884).

    Both together are allowed (the worker warns again in the training log), so this does not refuse the
    configuration: the new-run dialog shows it, for a single training or for the combinations of a grid.

    Args:
        children: The trainings of a validated configuration (:meth:`RunConfig.children`).

    Returns:
        The number of trainings with ``sampling`` ``balanced`` or ``repeat_factor`` and ``class_weights``
        ``inverse``.
    """
    return sum(1 for child in children if imbalance.compensates_twice(child.effective_params()))


def run_order(models: list[ModelSpec]) -> list[ModelSpec]:
    """The order a grid trains its models in: the smallest first, then the ones of unknown size (#730).

    Args:
        models: catalogue entries, in the order they were chosen.

    Returns:
        The models by ``params_m`` (ties and unknown sizes keep the order they were chosen in).
    """
    return sorted(models, key=lambda m: (m.params_m is None, m.params_m or 0.0))


def _model_ids(value: Any) -> list[str] | None:
    """The ``models`` option of a configuration, checked to be a list of ids.

    Args:
        value: the option as given (``None`` when absent).

    Returns:
        The ids, or ``None`` when the option is absent.

    Raises:
        ConfigError: ``models_not_list`` (not a list of non-empty texts, or an empty list).
    """
    if value is None:
        return None
    if not isinstance(value, list) or not value or any(not isinstance(v, str) or not v for v in value):
        raise ConfigError("models_not_list", "'models' must be a list of model ids.")
    return list(value)


def _models_of(config: RunConfig, project_type: str) -> list[ModelSpec]:
    """The catalogue entries of a configuration's models, checked against the project type.

    Args:
        config: the configuration (``models``, else ``model``).
        project_type: the project's type.

    Returns:
        The entries, in the order they were given.

    Raises:
        ConfigError: ``models_not_list``, ``models_repeat`` (params ``models``), ``model_unknown``,
            ``model_wrong_type`` or ``models_task_kind_mixed`` (params ``models``: the ids of another kind of
            task than ``model``, the first one).
    """
    ids = _model_ids(config.models) or [config.model]
    repeated = sorted({i for i in ids if ids.count(i) > 1})
    if repeated:
        raise ConfigError(
            "models_repeat", f"A model is chosen twice: {', '.join(repeated)}.", models=repeated
        )
    out = []
    for model_id in ids:
        model = get_model(model_id)
        if model is None:
            raise ConfigError("model_unknown", f"Unknown model '{model_id}'.", model=model_id)
        if project_type not in model.types:
            raise ConfigError(
                "model_wrong_type",
                f"The model '{model_id}' is not for {project_type} projects.",
                model=model_id,
                type=project_type,
            )
        out.append(model)
    other = [m.id for m in out if m.task_kind != out[0].task_kind]
    if other:
        raise ConfigError(
            "models_task_kind_mixed",
            f"The models of a grid must do the same kind of task as {out[0].id}: {', '.join(other)} do not.",
            models=other,
            model=out[0].id,
        )
    return out


def _check_fold(fold: Any, folds: int) -> int | str | None:
    """Check the fold of a configuration against the dataset version.

    Args:
        fold: the fold option (``None``, ``"all"`` or an index).
        folds: number of folds of the dataset version (0 when it has none).

    Returns:
        The fold; ``"all"`` for a K-fold version given none.

    Raises:
        ConfigError: ``fold_invalid`` or ``fold_not_allowed``.
    """
    if not folds:
        if fold is not None:
            raise ConfigError("fold_not_allowed", "This dataset version has no folds: leave the fold empty.")
        return None
    if fold is None:
        return "all"
    if fold != "all" and (isinstance(fold, bool) or not isinstance(fold, int) or not 0 <= fold < folds):
        raise ConfigError(
            "fold_invalid", f"The fold must be 'all' or a number from 0 to {folds - 1}.", last=folds - 1
        )
    return fold


def _check_grid(models: list[ModelSpec], config: RunConfig) -> dict[str, list[Any]]:
    """Check the grid lists against every model.

    Args:
        models: the run's catalogue entries.
        config: the configuration (its fixed values and grid lists).

    Returns:
        The checked lists, without the settings no model's library has (``ModelSpec.without``).

    Raises:
        ConfigError: ``grid_seed_not_allowed`` for a list of seeds outside the replicas mode (the best of
            them would be an optimistic metric), a name both fixed and a list, an empty list, a repeated value
            or a value not valid for one of the models.
    """
    if "seed" in config.grid and config.mode != "replicas":
        raise ConfigError(
            "grid_seed_not_allowed",
            "The seed cannot be a grid list: keeping the luckiest seed gives an optimistic metric. "
            "Repeat the training with several seeds instead.",
        )
    grid: dict[str, list[Any]] = {}
    for name, values in config.grid.items():
        owners = [m for m in models if name not in m.without]
        if not owners:
            continue
        if name in config.params:
            raise ConfigError(
                "param_fixed_and_grid",
                f"'{name}' is both a fixed value and a grid list: use only one.",
                name=name,
            )
        if not values:
            raise ConfigError("grid_list_empty", f"The grid list of '{name}' is empty.", name=name)
        checked = [[_check_one(m, name, v) for v in values] for m in owners][0]
        if len({repr(v) for v in checked}) != len(checked):
            raise ConfigError("grid_list_repeats", f"The grid list of '{name}' repeats a value.", name=name)
        grid[name] = checked
    return grid


def _check_search(
    models: list[ModelSpec], config: RunConfig, params: dict[str, Any]
) -> dict[str, Any] | None:
    """Check the random search of a configuration (#968).

    Args:
        models: the run's catalogue entries.
        config: the configuration (its mode, grid lists and search).
        params: the checked fixed hyperparameters.

    Returns:
        The checked search in the random mode, else ``None``.

    Raises:
        ConfigError: a search outside the random mode (``search_needs_random_mode``), grid lists in it
            (``random_has_grid``), or an invalid search (:func:`~activelabel.training.runs.search.check`).
    """
    if config.mode != "random":
        if config.search is not None:
            raise ConfigError("search_needs_random_mode", "A random search goes with the random mode.")
        return None
    if config.grid:
        raise ConfigError("random_has_grid", "A random search has no grid lists: put the lists in its space.")
    try:
        return random_search.check(config.search, models, set(params))
    except CodedError as error:
        raise ConfigError(error.code, message_of(error), **error.params) from None


def _check_pretrained(model: ModelSpec, start: str, grid: dict[str, list[Any]]) -> None:
    """Refuse a start from pretrained weights for a model that has none (the fixed start or a grid list).

    Args:
        model: catalogue entry.
        start: the fixed start of the configuration.
        grid: the checked grid lists (``start`` may be one).

    Raises:
        ConfigError: ``model_no_pretrained``.
    """
    starts = grid.get("start") or [start]
    if not model.supports_pretrained and any(s != "scratch" for s in starts):
        raise ConfigError(
            "model_no_pretrained",
            f"The model '{model.id}' has no pretrained weights: start from scratch.",
            model=model.id,
        )


def _check_mode(mode: str, grid: dict[str, list[Any]], models: int) -> None:
    """Check that the mode matches the grid lists and the number of models.

    Args:
        mode: ``single``, ``grid``, ``random`` or ``replicas``.
        grid: the checked grid lists.
        models: how many models the run trains.

    Raises:
        ConfigError: a single run with lists (``single_run_has_grid``) or with several models
            (``single_run_has_models``), a grid with neither (``grid_needs_lists``), or replicas without
            two seeds or more as their only list (``replicas_need_seeds``) or with several models
            (``replicas_one_model``).
    """
    if mode == "replicas" and (list(grid) != ["seed"] or len(grid["seed"]) < 2):
        raise ConfigError(
            "replicas_need_seeds", "Replicas need a list of two seeds or more, and no other list."
        )
    if mode == "replicas" and models > 1:
        raise ConfigError("replicas_one_model", "Replicas repeat one model: compare models in the grid mode.")
    if mode == "single" and grid:
        raise ConfigError(
            "single_run_has_grid", "A single run has no grid: use the grid mode or remove the lists."
        )
    if mode == "single" and models > 1:
        raise ConfigError(
            "single_run_has_models", "A single run trains one model: use the grid mode to compare models."
        )
    if mode == "grid" and not grid and models < 2:
        raise ConfigError("grid_needs_lists", "Grid mode needs at least one list of values or two models.")


def _values(model: ModelSpec, params: dict[str, Any], grid: dict[str, list[Any]], name: str) -> list[Any]:
    """Every value a hyperparameter takes in a run: the fixed one, the grid list or the model's default.

    Args:
        model: catalogue entry.
        params: the checked fixed hyperparameters.
        grid: the checked grid lists.
        name: the hyperparameter.

    Returns:
        The values (empty when the model has no such hyperparameter).
    """
    spec = model.param(name)
    if name in params:
        return [params[name]]
    return list(grid.get(name) or ([spec.default] if spec else []))


def _check_schedule(model: ModelSpec, params: dict[str, Any], grid: dict[str, list[Any]]) -> None:
    """Refuse a warmup or a patience that cannot fit in the epochs (any combination of a grid counts).

    Args:
        model: catalogue entry.
        params: the checked fixed hyperparameters.
        grid: the checked grid lists.

    Raises:
        ConfigError: ``warmup_epochs`` above ``epochs`` (the rate would still be rising when the run ends), or
            ``patience`` of ``epochs`` or more (the run could never stop early).
    """
    epochs, warmup, patience = (
        _values(model, params, grid, n) for n in ("epochs", "warmup_epochs", "patience")
    )
    if not epochs:
        return
    shortest = min(epochs)
    if warmup and max(warmup) > shortest:
        raise ConfigError(
            "warmup_exceeds_epochs",
            f"The warmup ({max(warmup)} epochs) is longer than the training ({shortest} epochs).",
            warmup=max(warmup),
            epochs=shortest,
        )
    if patience and max(patience) > 0 and max(patience) >= shortest:
        raise ConfigError(
            "patience_exceeds_epochs",
            f"The patience ({max(patience)} epochs) can never be reached in {shortest} epochs.",
            patience=max(patience),
            epochs=shortest,
        )


def _check_augmentations(
    model: ModelSpec, params: dict[str, Any], grid: dict[str, list[Any]], entries: Any
) -> list[dict[str, Any]] | None:
    """Check the ``augmentations`` list against the ``augmentation`` level.

    A list goes with the ``custom`` level (set in ``params`` when the level was left out); ``custom`` needs a
    list; the level cannot be a grid list together with a list of techniques.

    Args:
        model: catalogue entry.
        params: the checked fixed hyperparameters (``augmentation`` may be added to them).
        grid: the checked grid lists.
        entries: the ``augmentations`` option of the configuration (``None`` when not given).

    Returns:
        The checked techniques, in the order the workers apply them, or ``None`` without a list.

    Raises:
        ConfigError: a list with a preset level or a grid of levels, ``custom`` without a list, or an invalid
            list.
    """
    levels = grid.get("augmentation") or [params.get("augmentation")]
    if entries is None:
        if augmentations.CUSTOM in levels:
            raise ConfigError(
                "augmentation_custom_needs_list",
                "The augmentation level 'custom' needs the list of techniques.",
            )
        return None
    if "augmentation" in grid or params.get("augmentation", augmentations.CUSTOM) != augmentations.CUSTOM:
        raise ConfigError(
            "augmentation_list_needs_custom",
            "A list of augmentation techniques goes with the augmentation level 'custom'.",
        )
    params["augmentation"] = augmentations.CUSTOM
    try:
        return augmentations.validate(entries, model.task_kind)
    except CodedError as error:
        raise ConfigError(error.code, message_of(error), **error.params) from None


def _check_tiles(model: ModelSpec, config: RunConfig) -> None:
    """Refuse tile settings for a model that cannot train on tiles (#331).

    Args:
        model: catalogue entry.
        config: the configuration (its fixed values and grid lists).

    Raises:
        ConfigError: ``tiles_kind_unsupported`` when a tile setting is given to a model that is not for
            detection or instance segmentation.
    """
    if model.task_kind not in TILE_KINDS and set(TILE_PARAM_NAMES) & (set(config.params) | set(config.grid)):
        raise ConfigError(
            "tiles_kind_unsupported",
            "Tiles work with detection and instance segmentation models only.",
            kind=model.task_kind,
        )


def _check_one(model: ModelSpec, name: str, value: Any) -> Any:
    """Check one value of a hyperparameter against the model's parameter spec.

    Args:
        model: catalogue entry.
        name: name of the hyperparameter.
        value: the value to check.

    Returns:
        The value in its right Python type.

    Raises:
        ConfigError: the model has no such hyperparameter, or the value is not valid for it (the params
            name the model as ``model``, for a grid of several models).
    """
    spec = model.param(name)
    if spec is None:
        raise ConfigError(
            "param_unknown", f"'{name}' is not a hyperparameter of {model.id}.", name=name, model=model.id
        )
    try:
        return spec.check(value)
    except CodedError as error:
        raise ConfigError(error.code, message_of(error), **{**error.params, "model": model.id}) from None


def _check_values(model: ModelSpec, values: dict[str, Any]) -> dict[str, Any]:
    """Check every fixed hyperparameter of a configuration.

    Args:
        model: catalogue entry.
        values: hyperparameter name to value (``start`` is not allowed here).

    Returns:
        The checked values, without the ones the model does not offer (``ModelSpec.without``).

    Raises:
        ConfigError: ``start`` is among the values, or a value is not valid.
    """
    out = {}
    for name, value in values.items():
        if name == "start":
            raise ConfigError(
                "start_in_params", "Set the start with the 'start' option, not inside 'params'."
            )
        if (
            name in model.without
        ):  # a setting its library has not got: dropped, so older configurations run (#666)
            continue
        out[name] = _check_one(model, name, value)
    return out
