"""Two ways of favouring rare classes that should not be stacked (#884).

``sampling`` (``balanced`` or ``repeat_factor``) draws the images of rare classes more often, and
``class_weights: inverse`` makes each example of a rare class weigh more in the loss. Each one alone corrects
the imbalance; both together correct it twice: with 900 and 100 images, balanced sampling already shows the
classes 50/50 and the 9x weight still multiplies the rare one, so the model leans towards it (its prior and
its calibration move). This is allowed, but the new-run dialog and the training log warn about it.

Standard library only: the training scripts import it as a sibling file, the application as a module.
"""

from __future__ import annotations

from collections.abc import Callable, Mapping
from typing import Any

#: Sampling modes that draw the images of rare classes more often.
REBALANCING = ("balanced", "repeat_factor")
#: Code of the warning (``tr.warn.double_compensation`` in the interface).
CODE = "double_compensation"


def compensates_twice(params: Mapping[str, Any]) -> bool:
    """Whether a training both draws rare classes more often and weighs them more in the loss.

    Args:
        params: The hyperparameters of the training (``sampling`` and ``class_weights``; missing ones take
            their defaults, ``uniform`` and ``none``).

    Returns:
        True when ``sampling`` is ``balanced`` or ``repeat_factor`` and ``class_weights`` is ``inverse``.
    """
    return str(params.get("sampling", "uniform")) in REBALANCING and params.get("class_weights") == "inverse"


def message(sampling: str) -> str:
    """The warning of the training log.

    Args:
        sampling: The sampling mode of the training.

    Returns:
        One line saying why the two together favour the rare classes twice.
    """
    return (
        f"Sampling '{sampling}' and inverse class weights are both on: the rare classes are drawn more often "
        "and also weigh more in the loss, so they are favoured twice and the model leans towards them. "
        "Keep one of the two unless this is meant."
    )


def warn(params: Mapping[str, Any], emit: Callable[..., None]) -> bool:
    """Send the warning (the run keeps it, the log shows it) when a training compensates twice.

    Args:
        params: The hyperparameters of the training.
        emit: The event printer of the worker (``common.emit``).

    Returns:
        Whether the warning was sent.
    """
    if not compensates_twice(params):
        return False
    sampling = str(params.get("sampling"))
    emit("warning", message=message(sampling), code=CODE, params={"sampling": sampling})
    return True
