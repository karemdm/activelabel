"""Random search (#968): a number of trainings drawn from lists of values and ranges, repeatable from a seed.

A search is ``{"trials", "seed", "space"}``. ``space`` maps a hyperparameter to a list of values (each
training draws one of them) or to a range ``{"min", "max", "scale"}`` (``linear`` or ``log``); a whole-number
setting draws on a ``step`` (by default its multiple, else 1), a decimal one is rounded to three significant
digits.
The same search draws the same combinations (:func:`combinations`), so the plan of the new-run dialog shows
the trainings the run will make. Ranking, selection and the weights kept are those of a grid.
"""

from __future__ import annotations

import math
import random
from collections.abc import Collection, Mapping
from typing import Any

from activelabel.core.errors import CodedError
from activelabel.training.catalog.types import ModelSpec

#: most trainings a search draws (the run's limit of trainings still counts models and folds)
MAX_TRIALS = 50
#: the largest seed (the seeds of the workers are 32-bit)
MAX_SEED = 2**32 - 1
SCALES = ("linear", "log")
RANGE_KEYS = ("min", "max", "scale", "step")
#: draws per training before the search stops looking for combinations it has not drawn yet
ATTEMPTS = 200
#: significant digits of a decimal value drawn from a range
DIGITS = 3


def check(search: Any, models: list[ModelSpec], fixed: Collection[str]) -> dict[str, Any]:
    """Check a random search against the models of a run.

    Args:
        search: the ``search`` option of the configuration.
        models: the run's catalogue entries.
        fixed: the names of the fixed hyperparameters (a name cannot be fixed and searched).

    Returns:
        ``{trials, seed, space}`` with the values in their right Python type, the names sorted, ``scale``
        filled in and a ``step`` on whole-number ranges; names no model's library has are left out.

    Raises:
        CodedError: an invalid search, list or range, a seed among the searched names, a value not valid for
            one of the models, or more trainings than the space has distinct combinations.
    """
    if not isinstance(search, Mapping):
        raise CodedError(
            "search_not_mapping", "The random search must give the trials, the seed and the space."
        )
    unknown = sorted(map(str, set(search) - {"trials", "seed", "space"}))
    if unknown:
        raise CodedError(
            "search_unknown_options",
            f"Unknown random search option(s): {', '.join(unknown)}.",
            options=unknown,
        )
    trials = _whole(search.get("trials"), "trials", 1, MAX_TRIALS)
    seed = _whole(search.get("seed", 0), "seed", 0, MAX_SEED)
    space = search.get("space")
    if not isinstance(space, Mapping):
        raise CodedError(
            "search_space_empty", "The random search needs at least one list or range of values."
        )
    if "seed" in space:
        raise CodedError(
            "grid_seed_not_allowed",
            "The seed cannot be searched: keeping the luckiest seed gives an optimistic metric. "
            "Repeat the training with several seeds instead.",
        )
    checked: dict[str, Any] = {}
    for name in sorted(map(str, space)):
        owners = [m for m in models if name not in m.without]
        if not owners:
            continue
        if name in fixed:
            raise CodedError(
                "param_fixed_and_search",
                f"'{name}' is both a fixed value and searched: use only one.",
                name=name,
            )
        entry = space[name]
        checked[name] = (
            _range(name, entry, owners) if isinstance(entry, Mapping) else _list(name, entry, owners)
        )
    if not checked:
        raise CodedError(
            "search_space_empty", "The random search needs at least one list or range of values."
        )
    out = {"trials": trials, "seed": seed, "space": checked}
    room = capacity(checked)
    if room is not None and room < trials:
        raise CodedError(
            "search_trials_exceed_space",
            f"The lists and ranges have {room} distinct combinations: draw at most {room} trainings, "
            "or use the grid search.",
            trials=trials,
            max=room,
        )
    combinations(out)  # a narrow decimal range may still repeat its values
    return out


def combinations(search: Mapping[str, Any]) -> list[dict[str, Any]]:
    """The combinations a checked search draws, always the same ones for the same search.

    Args:
        search: a search checked by :func:`check`.

    Returns:
        ``trials`` distinct ``{name: value}`` combinations, in the order they were drawn.

    Raises:
        CodedError: ``search_trials_exceed_space`` when that many distinct combinations could not be drawn.
    """
    rng = random.Random(int(search["seed"]))
    space = search["space"]
    trials = int(search["trials"])
    seen: set[str] = set()
    out: list[dict[str, Any]] = []
    for _ in range(trials * ATTEMPTS):
        combo = {name: draw(rng, space[name]) for name in sorted(space)}
        key = repr(combo)
        if key not in seen:
            seen.add(key)
            out.append(combo)
            if len(out) == trials:
                return out
    raise CodedError(
        "search_trials_exceed_space",
        f"The lists and ranges gave only {len(out)} distinct combinations: draw fewer trainings.",
        trials=trials,
        max=len(out),
    )


def draw(rng: random.Random, entry: Any) -> Any:
    """One value of a list or of a range.

    Args:
        rng: the search's random generator.
        entry: a checked list, or a checked range ``{min, max, scale[, step]}``.

    Returns:
        A value of the list, or a value inside the range (on its step for a whole-number range).
    """
    if isinstance(entry, list):
        return rng.choice(entry)
    low, high = entry["min"], entry["max"]
    u = rng.random()
    if entry["scale"] == "log":
        value = math.exp(math.log(low) + u * (math.log(high) - math.log(low)))
    else:
        value = low + u * (high - low)
    if "step" in entry:
        step = entry["step"]
        return low + min(round((value - low) / step), (high - low) // step) * step
    return min(max(float(f"{value:.{DIGITS}g}"), low), high)


def capacity(space: Mapping[str, Any]) -> int | None:
    """How many distinct combinations a space has.

    Args:
        space: the checked lists and ranges.

    Returns:
        The number, or ``None`` when a decimal range makes it practically unlimited.
    """
    total = 1
    for entry in space.values():
        if isinstance(entry, list):
            total *= len(entry)
        elif "step" in entry:
            total *= (entry["max"] - entry["min"]) // entry["step"] + 1
        else:
            return None
    return total


def values(search: Mapping[str, Any]) -> dict[str, list[Any]]:
    """Every value each searched name takes in the drawn combinations, as grid lists.

    Args:
        search: a checked search.

    Returns:
        Name to its distinct drawn values, sorted (the checks of a grid apply to them).
    """
    drawn = combinations(search)
    return {name: sorted({c[name] for c in drawn}, key=repr) for name in search["space"]}


def _whole(value: Any, name: str, low: int, high: int) -> int:
    """A whole number of the search between two limits.

    Args:
        value: the given value.
        name: ``trials`` or ``seed``.
        low: the smallest allowed.
        high: the largest allowed.

    Returns:
        The value as an ``int``.

    Raises:
        CodedError: ``search_<name>_invalid``.
    """
    if isinstance(value, bool) or not isinstance(value, int) or not low <= value <= high:
        raise CodedError(
            f"search_{name}_invalid",
            f"The {name} of the random search must be a whole number from {low} to {high}.",
            min=low,
            max=high,
        )
    return value


def _value(name: str, value: Any, owners: list[ModelSpec]) -> Any:
    """Check one value against every model that has the hyperparameter.

    Args:
        name: the hyperparameter.
        value: the value.
        owners: the models whose library has it.

    Returns:
        The value in its right Python type (as the first model reads it).

    Raises:
        CodedError: the model has no such hyperparameter, or the value is not valid for it (``model`` names
            it).
    """
    out = []
    for model in owners:
        spec = model.param(name)
        if spec is None:
            raise CodedError(
                "param_unknown", f"'{name}' is not a hyperparameter of {model.id}.", name=name, model=model.id
            )
        try:
            out.append(spec.check(value))
        except CodedError as error:
            raise CodedError(error.code, str(error), **{**error.params, "model": model.id}) from None
    return out[0]


def _list(name: str, entry: Any, owners: list[ModelSpec]) -> list[Any]:
    """Check a list of values of the space.

    Args:
        name: the hyperparameter.
        entry: the given list.
        owners: the models whose library has it.

    Returns:
        The checked values.

    Raises:
        CodedError: not a list, empty, a repeated value or an invalid value.
    """
    if not isinstance(entry, list) or not entry:
        raise CodedError(
            "search_entry_invalid", f"'{name}' needs a list of values or a range (min, max).", name=name
        )
    checked = [_value(name, v, owners) for v in entry]
    if len({repr(v) for v in checked}) != len(checked):
        raise CodedError("search_list_repeats", f"The list of '{name}' repeats a value.", name=name)
    return checked


def _range(name: str, entry: Mapping[str, Any], owners: list[ModelSpec]) -> dict[str, Any]:
    """Check a range of the space.

    Args:
        name: the hyperparameter.
        entry: ``{min, max[, scale][, step]}``.
        owners: the models whose library has it.

    Returns:
        ``{min, max, scale}``, plus ``step`` for a whole-number setting.

    Raises:
        CodedError: an unknown key, a setting that is not a number, ``min`` not below ``max``, an unknown
            scale, a log scale from zero or below, or a step that is not a positive multiple of the setting's
            multiple.
    """
    spec = owners[0].param(name)
    if set(entry) - set(RANGE_KEYS) or spec is None or spec.kind not in ("int", "float"):
        raise CodedError("search_range_invalid", f"'{name}' takes a list of values, not a range.", name=name)
    low, high = _value(name, entry.get("min"), owners), _value(name, entry.get("max"), owners)
    if low >= high:
        raise CodedError(
            "search_range_order", f"The minimum of '{name}' must be below its maximum.", name=name
        )
    scale = entry.get("scale", "linear")
    if scale not in SCALES:
        raise CodedError("search_scale_invalid", "The scale must be linear or log.", name=name)
    if scale == "log" and low <= 0:
        raise CodedError(
            "search_log_needs_positive", f"A log scale of '{name}' needs a minimum above zero.", name=name
        )
    out: dict[str, Any] = {"min": low, "max": high, "scale": scale}
    multiple = spec.multiple or 1
    step = entry.get("step", multiple)
    if spec.kind == "float" and "step" in entry:
        raise CodedError("search_step_invalid", f"'{name}' takes no step.", name=name, multiple=multiple)
    if spec.kind == "int":
        if isinstance(step, bool) or not isinstance(step, int) or step < 1 or step % multiple:
            raise CodedError(
                "search_step_invalid",
                f"The step of '{name}' must be a whole multiple of {multiple}.",
                name=name,
                multiple=multiple,
            )
        out["step"] = step
    return out
