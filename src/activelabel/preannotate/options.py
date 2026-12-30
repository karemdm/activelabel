"""Settings of a pre-annotation: which classes to write and the inference parameters of each kind of model.

Every kind of model describes its own parameters (:func:`schema`): name, type, default, range, step and
whether it is ``basic`` (shown first) or ``advanced``. A parameter that does not apply to a kind is not
listed, so the interface never shows it. :func:`resolve` checks the values a person sent against that
description and fills the rest with the defaults: the result is what the run stores and uses, so it can be
repeated exactly. A regression model (#712) has no parameter: it predicts one value per target, with no
confidence to filter by (only the targets to write are chosen).

The model process (``training/workers/predict.py``) applies the parameters of the network: confidence,
NMS, objects per image, smallest object, mask threshold and classification margin. ActiveLabel applies the
parameters of the mask outlines (``min_region``, ``simplify``) and, again, the class filter, so a class that
was not chosen is never written.

Test-time augmentation (``tta``, #325; off by default) runs the model on every image and on its mirror image
and merges the two answers (``training/workers/tta.py``): it takes about twice as long. A keypoint model needs
the project's left/right pairs for it (:func:`flip_pairs`, :func:`check_tta`): a flipped left wrist is a right
one.

Tiles (``tile_size``, ``tile_overlap``, ``tile_full_image``, #331; off by default) cut a large photo into
overlapping tiles so small objects keep their pixels; the model runs on each tile and the boxes are merged
(``training/workers/tiles.py``). Only detection and instance segmentation models have them: another kind of
model asking for them is refused with ``tiles_kind_unsupported`` (:func:`resolve`). A model trained on tiles
(``tiling`` on its card) starts from the tiles of its training (:func:`trained_tiles`).

A saved model whose validation suggested a confidence threshold (the best F1, #323: ``suggested_threshold`` on
its card) starts from that confidence instead of the kind's default (:func:`suggested_confidence`); the person
can still change it. An open-vocabulary model of the catalog starts from the confidence calibrated for it
(``PublicModel.confidence``, #3207); one without any starts from a lower confidence
(:data:`CONFIDENCE_OPEN_VOCABULARY`).

An open-vocabulary model (#625) looks for each class by a text: the class name by default, or the texts the
person wrote for it (several per class, separated by commas or lines), checked by :func:`resolve_prompts`. The
objects found by any text of a class are written with that class, never with the text.
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass
from typing import Any

from activelabel.core.errors import CodedError
from activelabel.labels.keypoints import schema_for
from activelabel.labels.tasks import TILE_KINDS
from activelabel.training.catalog.public_models import get_public

DETECTION_KINDS = ("detection", "keypoints", "instance", "obb")
MASK_KINDS = ("instance", "semantic")
#: The settings of the tiles.
TILE_OPTIONS = ("tile_size", "tile_overlap", "tile_full_image")
#: Kinds with test-time augmentation (an oriented-box model is not mirrored).
TTA_KINDS = ("classification", "detection", "keypoints", "instance", "semantic")
#: Kinds of model without inference parameters: a regression model predicts a value per target, no confidence.
NO_OPTIONS = ("regression",)
#: Default minimum confidence of every kind. A classifier's top class is only a suggestion to review, and the
#: scores of a model trained on few images sit just above chance (about 0.3 among four classes): a higher bar
#: would leave every image without a label.
CONFIDENCE_DEFAULT = 0.25
#: Default minimum confidence of an open-vocabulary model: a text scores lower than a trained class.
CONFIDENCE_OPEN_VOCABULARY = 0.1
CONFIDENCE_MIN = 0.001
CONFIDENCE_MAX = 0.999
#: Longest text an open-vocabulary model looks for (characters), and most texts per class.
PROMPT_MAX = 200
PROMPTS_PER_CLASS = 10


@dataclass(frozen=True)
class OptionSpec:
    """One inference parameter of a pre-annotation.

    Attributes:
        name: key in ``options`` (``confidence``, ``nms_iou``…).
        type: ``float``, ``int`` or ``bool``.
        default: value used when the person does not set one.
        minimum: lowest value accepted (numbers only).
        maximum: highest value accepted (numbers only).
        step: step of the input field (numbers only).
        kinds: kinds of model it applies to (empty: every kind).
        level: ``basic`` (shown first) or ``advanced`` (under "more settings").
    """

    name: str
    type: str
    default: float | int | bool
    minimum: float | None = None
    maximum: float | None = None
    step: float | None = None
    kinds: tuple[str, ...] = ()
    level: str = "advanced"


OPTIONS: tuple[OptionSpec, ...] = (
    OptionSpec(
        "confidence", "float", CONFIDENCE_DEFAULT, CONFIDENCE_MIN, CONFIDENCE_MAX, 0.01, level="basic"
    ),
    OptionSpec("mask_threshold", "float", 0.5, 0.1, 0.9, 0.05, ("instance",), "basic"),
    OptionSpec("tta", "bool", False, kinds=TTA_KINDS, level="basic"),
    OptionSpec("tile_size", "int", 0, 0, 4096, 32, TILE_KINDS, "basic"),
    OptionSpec("tile_overlap", "float", 0.2, 0.0, 0.5, 0.05, TILE_KINDS),
    OptionSpec("tile_full_image", "bool", True, kinds=TILE_KINDS),
    OptionSpec("margin", "float", 0.0, 0.0, 0.9, 0.05, ("classification",)),
    OptionSpec("nms_iou", "float", 0.5, 0.05, 0.95, 0.05, DETECTION_KINDS),
    OptionSpec("max_detections", "int", 100, 1, 1000, 1, DETECTION_KINDS),
    OptionSpec("class_agnostic_nms", "bool", False, kinds=DETECTION_KINDS),
    OptionSpec("min_size", "float", 0.0, 0.0, 0.5, 0.005, DETECTION_KINDS),
    OptionSpec("point_threshold", "float", 0.5, 0.05, 0.95, 0.05, ("keypoints",)),
    OptionSpec("min_region", "float", 0.0002, 0.0, 0.05, 0.0001, MASK_KINDS),
    OptionSpec("simplify", "float", 0.004, 0.0, 0.05, 0.001, MASK_KINDS),
)


def suggested_confidence(card: dict[str, Any]) -> float | None:
    """The confidence a saved model's validation suggested, inside the range the confidence accepts.

    Args:
        card: the saved model's card (``suggested_threshold``, absent on older models and public ones; a
            public model of the catalog with a calibrated ``confidence`` gives that one).

    Returns:
        The suggestion rounded to 3 decimals and kept within the confidence's limits, or ``None``.
    """
    value = card.get("suggested_threshold")
    if value is None and card.get("source") == "public":
        entry = get_public(str(card.get("public") or ""))
        value = entry.confidence if entry else None
    if isinstance(value, bool) or not isinstance(value, int | float) or not math.isfinite(value):
        return None
    return min(max(round(float(value), 3), CONFIDENCE_MIN), CONFIDENCE_MAX)


def trained_tiles(card: dict[str, Any]) -> dict[str, Any] | None:
    """The tiles a saved model was trained on (#331), as the defaults of its tile settings.

    Args:
        card: the saved model's card (``tiling``: ``size`` and ``overlap``; absent when it was trained on
            whole photos, and on older, public and own models).

    Returns:
        ``{"tile_size", "tile_overlap"}``, or None.
    """
    tiling = card.get("tiling")
    if not isinstance(tiling, dict) or not tiling.get("size"):
        return None
    return {"tile_size": int(tiling["size"]), "tile_overlap": float(tiling.get("overlap") or 0.0)}


def default_of(
    spec: OptionSpec,
    suggested: float | None = None,
    trained: dict[str, Any] | None = None,
    open_vocabulary: bool = False,
) -> float | int | bool:
    """Default of a parameter for a kind of model and saved model.

    Args:
        spec: the parameter.
        suggested: the confidence the model's validation suggested (:func:`suggested_confidence`), if any.
        trained: the tiles the model was trained on (:func:`trained_tiles`), if any.
        open_vocabulary: whether the model looks for classes by a text (#1809).

    Returns:
        The default value: for the confidence, the suggestion when there is one, else a lower one for an
        open-vocabulary model and :data:`CONFIDENCE_DEFAULT` for the others; for the tile size and overlap,
        those of the training when it was made on tiles.
    """
    if spec.name == "confidence":
        if suggested is not None:
            return suggested
        if open_vocabulary:
            return CONFIDENCE_OPEN_VOCABULARY
        return CONFIDENCE_DEFAULT
    if trained and spec.name in trained:
        return trained[spec.name]
    return spec.default


def specs_for(kind: str) -> list[OptionSpec]:
    """Parameters that apply to a kind of model.

    Args:
        kind: the kind of model (``classification``, ``detection``…; any other name gets the common ones;
            ``regression`` gets none).

    Returns:
        The parameters, in display order.
    """
    if kind in NO_OPTIONS:
        return []
    return [s for s in OPTIONS if not s.kinds or kind in s.kinds]


def schema(
    kind: str,
    suggested: float | None = None,
    trained: dict[str, Any] | None = None,
    open_vocabulary: bool = False,
) -> list[dict[str, Any]]:
    """Self-description of the parameters of a kind of model, for the interface.

    Args:
        kind: the kind of model.
        suggested: the confidence the model's validation suggested (:func:`suggested_confidence`), if any.
        trained: the tiles the model was trained on (:func:`trained_tiles`), if any.
        open_vocabulary: whether the model looks for classes by a text (its confidence starts lower).

    Returns:
        One dict per parameter: ``name``, ``type``, ``default``, ``min``, ``max``, ``step``, ``level``; the
        confidence also has ``suggested`` (whether its default is the model's suggestion), and the tile size
        and overlap ``trained`` (whether their default is the model's training's).
    """
    out = []
    for s in specs_for(kind):
        option: dict[str, Any] = {
            "name": s.name,
            "type": s.type,
            "default": default_of(s, suggested, trained, open_vocabulary),
            "min": s.minimum,
            "max": s.maximum,
            "step": s.step,
            "level": s.level,
        }
        if s.name == "confidence":
            option["suggested"] = suggested is not None
        if s.name in ("tile_size", "tile_overlap"):
            option["trained"] = bool(trained)
        out.append(option)
    return out


def _check(spec: OptionSpec, value: Any) -> float | int | bool:
    """One value checked against its parameter.

    Args:
        spec: the parameter.
        value: the value sent.

    Returns:
        The value with the parameter's type (floats rounded to 6 decimals after the range check).

    Raises:
        CodedError: ``option_not_bool``, ``option_not_number``, ``option_not_whole`` or ``option_range``.
    """
    if spec.type == "bool":
        if not isinstance(value, bool):
            raise CodedError("option_not_bool", f"'{spec.name}' must be true or false.", option=spec.name)
        return value
    if isinstance(value, bool) or not isinstance(value, int | float) or not math.isfinite(value):
        raise CodedError("option_not_number", f"'{spec.name}' must be a number.", option=spec.name)
    if spec.type == "int" and value != int(value):
        raise CodedError("option_not_whole", f"'{spec.name}' must be a whole number.", option=spec.name)
    assert spec.minimum is not None and spec.maximum is not None
    if (
        not spec.minimum <= value <= spec.maximum
    ):  # the value sent, before rounding: as the form checks it (#663)
        raise CodedError(
            "option_range",
            f"'{spec.name}' must be between {spec.minimum} and {spec.maximum}.",
            option=spec.name,
            min=spec.minimum,
            max=spec.maximum,
        )
    return int(value) if spec.type == "int" else round(float(value), 6)


def resolve(
    kind: str,
    given: dict[str, Any] | None,
    suggested: float | None = None,
    trained: dict[str, Any] | None = None,
    open_vocabulary: bool = False,
) -> dict[str, Any]:
    """The parameters a run uses: the values sent, checked, and the defaults for the rest.

    Args:
        kind: the kind of model.
        given: values sent by the person (``None`` or missing keys: the defaults).
        suggested: the confidence the model's validation suggested (:func:`suggested_confidence`), if any.
        trained: the tiles the model was trained on (:func:`trained_tiles`), if any.
        open_vocabulary: whether the model looks for classes by a text (its confidence starts lower).

    Returns:
        Every parameter of the kind with its value.

    Raises:
        CodedError: ``tiles_kind_unsupported`` for tiles asked of a kind that cannot run on them,
            ``option_unknown`` for another parameter the kind does not have, or an error of a value
            (see :func:`_check`).
    """
    given = dict(given or {})
    specs = specs_for(kind)
    unknown = sorted(set(given) - {s.name for s in specs})
    if kind not in TILE_KINDS and set(unknown) & set(TILE_OPTIONS):
        raise CodedError(
            "tiles_kind_unsupported",
            "Tiles work with detection and instance segmentation models only.",
            kind=kind,
        )
    if unknown:
        raise CodedError(
            "option_unknown",
            f"This model does not have these settings: {', '.join(unknown)}.",
            options=", ".join(unknown),
        )
    return {
        s.name: _check(s, given[s.name])
        if s.name in given
        else default_of(s, suggested, trained, open_vocabulary)
        for s in specs
    }


def flip_pairs(schema: dict[str, Any], points: int | None) -> list[list[int]] | None:
    """The left/right keypoint pairs a flip test-time augmentation of a keypoint model uses.

    Args:
        schema: the project's keypoint schema (``names``, ``flip_pairs``, ``skeleton``).
        points: keypoints per object of the model (None when its card does not say: the project's count).

    Returns:
        The pairs (``[]``: defined, no point has a twin), or None when the project has not defined them for
        that many points.
    """
    count = points or len(schema.get("names") or [])
    return schema_for(schema, count)["flip_pairs"] if count else None


def check_tta(kind: str, options: dict[str, Any], pairs: list[list[int]] | None) -> None:
    """Refuse a test-time augmentation that cannot flip the model's labels.

    Args:
        kind: the kind of model.
        options: the run's options (:func:`resolve`).
        pairs: the project's left/right keypoint pairs (:func:`flip_pairs`).

    Raises:
        CodedError: ``tta_needs_flip_pairs`` for a keypoint model without the pairs.
    """
    if options.get("tta") and kind == "keypoints" and pairs is None:
        raise CodedError(
            "tta_needs_flip_pairs",
            "Test-time augmentation of a keypoint model needs the left/right pairs of the project's "
            "keypoints: define them in the project first.",
        )


def model_classes(card: dict[str, Any], project_classes: list[str]) -> list[dict[str, Any]]:
    """Classes a saved model can write, with whether the project still has each one.

    A trained model knows the project's classes at its training; a public or own model only the project
    classes its categories are mapped to; an open-vocabulary model (#625) looks for every current class of the
    project by name.

    Args:
        card: the saved model's card (``classes``, or ``source`` ``public`` or ``own`` and ``mapping``, or
            ``open_vocabulary``).
        project_classes: the project's current classes.

    Returns:
        ``[{"name", "in_project"}]``, without repeats, in the model's order (the project's, for an
        open-vocabulary model).
    """
    if card.get("open_vocabulary"):
        names = list(project_classes)
    elif card.get("source") in ("public", "own"):
        names = list((card.get("mapping") or {}).values())
    else:
        names = list(card.get("classes") or [])
    return [
        {"name": n, "in_project": n in project_classes} for n in dict.fromkeys(str(n) for n in names if n)
    ]


def resolve_classes(available: list[dict[str, Any]], chosen: list[str] | None) -> list[str]:
    """Classes a run writes: the ones chosen, or every class of the model the project has.

    Args:
        available: the model's classes, from :func:`model_classes`.
        chosen: names chosen by the person (``None``: all).

    Returns:
        The class names, in the model's order.

    Raises:
        CodedError: ``class_not_in_model`` (a name the model cannot write into this project) or
            ``no_class_selected``.
    """
    usable = [c["name"] for c in available if c["in_project"]]
    if chosen is None:
        return usable
    wrong = [c for c in chosen if c not in usable]
    if wrong:
        raise CodedError(
            "class_not_in_model",
            f"This model cannot write these classes into this project: {', '.join(wrong[:5])}.",
            classes=", ".join(wrong[:5]),
        )
    picked = [c for c in usable if c in set(chosen)]
    if not picked:
        raise CodedError("no_class_selected", "Choose at least one class to pre-annotate.")
    return picked


def split_prompts(text: str | list[str]) -> list[str]:
    """The texts of one class: separated by commas or lines, trimmed, without empty ones or repeats.

    Args:
        text: what the person wrote (or a list of texts, as saved).

    Returns:
        The texts, in the order written.
    """
    pieces = text if isinstance(text, list) else re.split(r"[,\n]", text)
    return list(dict.fromkeys(p.strip() for p in pieces if isinstance(p, str) and p.strip()))


def resolve_prompts(given: dict[str, Any] | None, classes: list[str]) -> dict[str, list[str]]:
    """The texts an open-vocabulary model (#625) looks for, per class of the run.

    Args:
        given: texts per class name, as written (a string, comma or line separated, or a list); a class
            without texts is looked for by its name; names of other classes are ignored.
        classes: the classes the run writes (:func:`resolve_classes`).

    Returns:
        ``{class: [text, ...]}`` for every class of the run, in its order.

    Raises:
        CodedError: ``prompt_empty`` (a class whose texts are all blank), ``prompt_too_long`` (a text longer
            than ``PROMPT_MAX`` characters) or ``prompt_too_many`` (more than ``PROMPTS_PER_CLASS`` texts).
    """
    out: dict[str, list[str]] = {}
    for name in classes:
        raw = (given or {}).get(name)
        texts = [name] if raw is None else split_prompts(raw)
        if not texts:
            raise CodedError("prompt_empty", f"Write at least one text to look for '{name}'.", name=name)
        if any(len(t) > PROMPT_MAX for t in texts):
            raise CodedError(
                "prompt_too_long",
                f"A text of '{name}' is longer than {PROMPT_MAX} characters.",
                name=name,
                max=PROMPT_MAX,
            )
        if len(texts) > PROMPTS_PER_CLASS:
            raise CodedError(
                "prompt_too_many",
                f"'{name}' has more than {PROMPTS_PER_CLASS} texts.",
                name=name,
                max=PROMPTS_PER_CLASS,
            )
        out[name] = texts
    return out
