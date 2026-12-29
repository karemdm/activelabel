"""How far a project's last steps are (versions, trainings, models), as a row of the project list shows it.

The list gives it with each project, so a row makes no request of its own (#2583).
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from activelabel.core.constants import DONE
from activelabel.core.storage import DamagedFile
from activelabel.datasets.store import DatasetStore
from activelabel.training.models.store import ModelStore, normalised_regression
from activelabel.training.runs.listing import is_active
from activelabel.training.runs.store import RunStore


def project_progress(project_dir: Path) -> dict[str, Any]:
    """The data versions, trainings and models of a project, so the list needs no read per row.

    A part whose files cannot be read is left out (None), so the row stays right about what the list said.

    Args:
        project_dir: The project folder.

    Returns:
        ``{versions, runs_done, runs_active, models, model}``: how many versions there are, how many runs
        finished and how many are queued or running, how many models are saved, and the current model as
        ``{number, metric, value}`` (``value`` is its validation result for ``metric``, None when unknown;
        ``model`` is None without a model). Without a current model it is the newest one, which is the one
        pre-annotation uses then, with ``latest`` true (#3699).
    """
    progress: dict[str, Any] = {
        "versions": None,
        "runs_done": None,
        "runs_active": None,
        "models": None,
        "model": None,
    }
    try:
        progress["versions"] = DatasetStore(project_dir).total()
    except (DamagedFile, OSError):
        pass
    try:
        runs = RunStore(project_dir).list()
    except (DamagedFile, OSError):
        runs = None
    if runs is not None:
        progress["runs_done"] = sum(
            1 for run in runs if run.get("status") == DONE
        )  # failed is not a training done
        progress["runs_active"] = sum(1 for run in runs if is_active(run))
    try:
        progress.update(_models(ModelStore(project_dir)))
    except (DamagedFile, OSError):
        pass
    return progress


def _models(store: ModelStore) -> dict[str, Any]:
    """How many models a project has and its current one.

    A regression model of two targets or more is named by its normalised error, as Models and Training
    name it (#3561).

    Args:
        store: The models of the project.

    Returns:
        ``{models, model}`` as :func:`project_progress` gives them.
    """
    cards = store.list()
    current = store.current()
    card = next((c for c in cards if c.get("number") == current), None)
    latest = card is None and bool(cards)
    if latest:  # no current model: pre-annotation uses the newest (the cards come newest first)
        card = cards[0]
        current = card.get("number")
    if card is None:
        return {"models": len(cards), "model": None}
    metric = str(card.get("metric") or "")
    results = store.results(current) if current is not None else {}
    value = (results.get("val") or {}).get(metric) if metric else None
    normalised = normalised_regression(card, results)
    if "metric" in normalised:
        metric, value = normalised["metric"], normalised["value"]
    model = {"number": current, "metric": metric, "value": value}
    return {"models": len(cards), "model": {**model, "latest": True} if latest else model}
