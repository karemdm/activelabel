"""The analyses of a project recorded as runs of its FiftyOne dataset (#605, #629).

FiftyOne keeps, per dataset, the *runs* that computed something on it: brain runs (the similarity map's
``compute_visualization``, ``compute_mistakenness``, ``compute_hardness``), evaluations, annotation runs and
custom runs. ActiveLabel records the analyses it computes itself (uniqueness, regrouping, the label check,
the text search and the zero-shot classification) as custom runs under stable keys (:data:`RUN_KEYS`), with
the parameters and the time, so the App and :func:`listing` show what was computed and how. A new
computation replaces the run of the same key; deleting a run (:func:`delete`) also removes the sample fields,
the evaluation and the saved view it wrote (#3647); deleting the project deletes its dataset and every run.
"""

from __future__ import annotations

from typing import Any

from activelabel.core.storage import now

#: Stable key of the run of each analysis ActiveLabel records (letters, digits and underscores only).
RUN_KEYS = {
    "uniqueness": "activelabel_uniqueness",
    "clustering": "activelabel_clustering",
    "mistakenness": "activelabel_label_check",
    "evaluation": "activelabel_evaluation",  # one run per model: the key ends with ``_m<N>`` (#611)
    "text_search": "activelabel_text_search",  # #624
    "zero_shot": "activelabel_zero_shot",
}
#: Saved view each analysis writes next to its field.
VIEWS = {"text_search": "curation - text search", "zero_shot": "curation - zero-shot"}
#: Saved view of the evaluation of model ``N`` (formatted with the model's number).
EVALUATION_VIEW = "evaluation m{}"
#: Fields an evaluation adds after its key (the matches of objects, the errors of a regression).
_EVALUATION_SUFFIXES = ("", "_tp", "_fp", "_fn", "_errors")
#: Kinds of FiftyOne runs listed, with the collection methods that list them and describe one.
_KINDS = (
    ("brain", "list_brain_runs", "get_brain_info"),
    ("evaluation", "list_evaluations", "get_evaluation_info"),
    ("annotation", "list_annotation_runs", "get_annotation_info"),
    ("run", "list_runs", "get_run_info"),
)


def is_ours(key: str) -> bool:
    """Whether a run key is one ActiveLabel records (a key of :data:`RUN_KEYS`, or one of them with a suffix).

    Args:
        key: a run key of the dataset.

    Returns:
        True for the keys of ActiveLabel's analyses (``activelabel_evaluation_m2`` is one).
    """
    return any(key == own or key.startswith(f"{own}_") for own in RUN_KEYS.values())


def record(dataset: Any, analysis: str, suffix: str = "", **params: Any) -> str:
    """Record (or replace) the run of an analysis on the dataset.

    Args:
        dataset: the project's FiftyOne dataset.
        analysis: a key of :data:`RUN_KEYS` (``uniqueness``, ``clustering``, ``mistakenness``,
            ``evaluation``, ``text_search``, ``zero_shot``).
        suffix: added to the key for an analysis that has one run per item (``_m2`` for model 2).
        **params: the parameters of the computation (JSON-ready), stored in the run's config.

    Returns:
        The run key.
    """
    key = RUN_KEYS[analysis] + suffix
    config = dataset.init_run(analysis=analysis, recorded=now(), **params)
    dataset.register_run(key, config, overwrite=True)
    return key


def _describe(info: Any) -> tuple[str, dict[str, Any]]:
    """The time and the parameters of a run, from FiftyOne's run info.

    Args:
        info: a FiftyOne ``RunInfo``.

    Returns:
        ``(timestamp in ISO format or "", config as a dict)``.
    """
    stamp = getattr(info, "timestamp", None)
    config = getattr(info, "config", None)
    serialized = config.serialize() if config is not None and hasattr(config, "serialize") else {}
    return (stamp.isoformat() if stamp is not None else ""), dict(serialized)


def listing(dataset: Any) -> list[dict[str, Any]]:
    """Every run of the dataset: brain runs, evaluations, annotation runs and custom runs.

    Args:
        dataset: the project's FiftyOne dataset.

    Returns:
        ``[{"type", "key", "timestamp", "config", "ours"}]`` sorted by type then key; ``ours`` is true for
        a run ActiveLabel records itself.
    """
    out: list[dict[str, Any]] = []
    for kind, list_name, info_name in _KINDS:
        for key in getattr(dataset, list_name)():
            timestamp, config = _describe(getattr(dataset, info_name)(key))
            out.append(
                {"type": kind, "key": key, "timestamp": timestamp, "config": config, "ours": is_ours(key)}
            )
    return sorted(out, key=lambda run: (run["type"], run["key"]))


def written_by(config: dict[str, Any]) -> tuple[list[str], str, str]:
    """What a run of ActiveLabel wrote on the dataset, from its recorded parameters.

    Args:
        config: the run's config (:func:`record`'s parameters, with ``analysis``).

    Returns:
        ``(sample fields, evaluation key or "", saved view or "")``.
    """
    fields = [str(f) for f in config.get("fields") or [] if f]
    if config.get("field"):
        fields.append(str(config["field"]))
    eval_key = str(config.get("eval_key") or "")
    fields += [f"{eval_key}{suffix}" for suffix in _EVALUATION_SUFFIXES if eval_key]
    view = VIEWS.get(str(config.get("analysis") or ""), "")
    if eval_key and config.get("model") is not None:
        view = EVALUATION_VIEW.format(config["model"])
    return list(dict.fromkeys(fields)), eval_key, view


def _remove_written(dataset: Any, config: dict[str, Any]) -> None:
    """Remove the sample fields, the evaluation and the saved view a run wrote (those still there).

    Args:
        dataset: the project's FiftyOne dataset.
        config: the run's config.
    """
    fields, eval_key, view = written_by(config)
    if eval_key and eval_key in dataset.list_evaluations():
        dataset.delete_evaluation(eval_key)
    for name in fields:
        if dataset.has_sample_field(name):
            dataset.delete_sample_field(name)
    if view and dataset.has_saved_view(view):
        dataset.delete_saved_view(view)


def delete(dataset: Any, key: str) -> bool:
    """Delete the run of one of ActiveLabel's analyses with what it wrote on the dataset (#3647).

    The sample fields, the evaluation and the saved view of the run go with it; the results kept by
    ActiveLabel stay. Only the runs ActiveLabel records (:func:`is_ours`) can be deleted here: the others
    belong to FiftyOne's own tools (an annotation run, for example, is tied to an annotation backend).

    Args:
        dataset: the project's FiftyOne dataset.
        key: the run key.

    Returns:
        True when the run existed and was deleted; False for an unknown key or a run that is not ours.
    """
    if not is_ours(key) or key not in dataset.list_runs():
        return False
    _, config = _describe(dataset.get_run_info(key))
    _remove_written(dataset, config)
    dataset.delete_run(key)
    return True
