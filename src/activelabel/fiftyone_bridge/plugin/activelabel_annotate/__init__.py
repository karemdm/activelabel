"""FiftyOne plugin: delete several labels at once, accept pre-annotations, and undo either.

In the image window the App deletes one label at a time. The operator *Apagar rótulos* (a trash button in
the image window's toolbar, also in the operator browser) lists the boxes and polygons of ``ground_truth``
and of the pre-annotations (``predictions``) of the image shown, with the labels already selected in the App
ticked, and deletes the ticked ones in one go. Outside the image window it works on the labels selected in
the App.

The pre-annotations of a saved model are in ``predictions`` (#701), drawn next to ``ground_truth`` with their
confidence; they are moved, resized or relabelled with the mouse like any label. *Aceitar pré-anotações*
(a button in the image window's toolbar, and *Aceitar pré-anotações da vista* in the grid's toolbar) moves
pre-annotations to ``ground_truth``: the ones selected, those of the image shown or those of every image of
the view, at or above a minimum confidence, and can discard the others of those images.

What the last deletion or acceptance changed is kept in the dataset's execution store, so *Desfazer*
(shown only while there is something to undo) puts the labels back with their ids. Nothing reaches the
project before *Revisar e aplicar* (or *Enviar ao ActiveLabel*) in ActiveLabel.

FiftyOne loads this file on its own, outside the ``activelabel`` package, so it imports nothing from it.
The App side of the plugin (Annotate mode, select tool after a deletion) is ``dist/index.umd.js``.
"""

from __future__ import annotations

import os
from typing import Any

import fiftyone as fo
import fiftyone.operators as foo
import fiftyone.operators.types as types

FIELD = "ground_truth"  # the reviewed labels (activelabel.fiftyone_bridge.fields.GROUND_TRUTH)
PREDICTIONS = "predictions"  # the pre-annotations (activelabel.fiftyone_bridge.fields.PREDICTIONS)
FIELDS = (FIELD, PREDICTIONS)
MODEL_ATTRIBUTE = "activelabel_model"  # the model of a pre-annotation (annotate.fo_labels.MODEL_ATTRIBUTE)
LISTS = {"Detections": "detections", "Polylines": "polylines"}  # label list attribute of each list type
#: The values that hold pre-annotations to accept: the lists above and poses (shown, not edited, in the App).
ACCEPT_LISTS = {**LISTS, "Keypoints": "keypoints"}
STORE = "activelabel_annotate"  # execution store of the dataset
UNDO_KEY = "last_deleted"  # what the last deletion or acceptance changed, for the undo
MIN_SCORE_KEY = "min_score"  # the minimum confidence used last, offered again
PICK_PREFIX = "label_"  # dialog field of each label: ``label_<sample id>_<label id>``
RELOAD_PAGE = "@activelabel/annotate/reload_page"  # the JS operator of dist/index.umd.js
SELECTED, IMAGE, VIEW = "selected", "image", "view"  # what *Aceitar pré-anotações* works on

TEXT: dict[str, dict[str, str]] = {
    "pt": {
        "delete": "Apagar rótulos",
        "undo": "Desfazer a remoção",
        "pick_title": "Quais rótulos apagar?",
        "pick": "Marque os rótulos e clique no botão Execute. Para desfazer, use Desfazer a remoção "
        "(lixeira com seta).",
        "item": "{label} n.º {n} (canto em {x}%, {y}%)",
        "item_pre": "Pré-anotação {label} n.º {n}, {score}% (canto em {x}%, {y}%)",
        "none_title": "Nenhum rótulo para apagar",
        "none": "Abra uma imagem com caixas ou polígonos, ou selecione rótulos.",
        "nothing": "Nenhum rótulo marcado: nada foi apagado.",
        "deleted": "{n} rótulo(s) apagado(s). Para desfazer, use Desfazer a remoção.",
        "undo_title": "Pôr de volta os rótulos apagados",
        "undo_text": "{n} rótulo(s) apagado(s) por último voltam para as imagens.",
        "restored": "{n} rótulo(s) de volta.",
        "no_undo": "Não há nada para desfazer.",
        "accept": "Aceitar pré-anotações",
        "accept_view": "Aceitar pré-anotações da vista",
        "accept_title": "Aceitar pré-anotações",
        "accept_help": "As pré-anotações aceitas passam para ground_truth. Ajuste antes, com o mouse, as "
        "que precisarem (mover, redimensionar, trocar a classe ou apagar).",
        "scope": "Quais",
        "scope_selected": "As selecionadas ({n})",
        "scope_image": "As desta imagem",
        "scope_view": "As de todas as imagens da vista",
        "min_score": "Confiança mínima",
        "min_score_help": "De 0 a 1. Com 0, aceita todas.",
        "discard_rest": "Descartar as outras pré-anotações destas imagens",
        "preview": "{n} de {total} pré-anotação(ões) serão aceitas.",
        "preview_discard": "{n} de {total} pré-anotação(ões) serão aceitas; as outras {rest} serão "
        "descartadas.",
        "no_pre_title": "Nenhuma pré-anotação",
        "no_pre": "Estas imagens não têm pré-anotações (campo predictions). Pré-anote no ActiveLabel "
        "(Modelo, passo Modelos) e envie as imagens ao FiftyOne.",
        "accepted": "{n} pré-anotação(ões) aceita(s). Para desfazer, use Desfazer a aceitação.",
        "accepted_discarded": "{n} pré-anotação(ões) aceita(s) e {rest} descartada(s). Para desfazer, use "
        "Desfazer a aceitação.",
        "nothing_accepted": "Nenhuma pré-anotação nesta escolha: nada mudou.",
        "undo_accept": "Desfazer a aceitação",
        "undo_accept_title": "Voltar as pré-anotações",
        "undo_accept_text": "Voltam a ser pré-anotações: {n} rótulo(s) aceito(s) ou descartado(s) por "
        "último.",
    },
    "en": {
        "delete": "Delete labels",
        "undo": "Undo the deletion",
        "pick_title": "Which labels to delete?",
        "pick": "Tick the labels and click the Execute button. To undo, use Undo the deletion "
        "(trash can with an arrow).",
        "item": "{label} no. {n} (corner at {x}%, {y}%)",
        "item_pre": "Pre-annotation {label} no. {n}, {score}% (corner at {x}%, {y}%)",
        "none_title": "No label to delete",
        "none": "Open an image with boxes or polygons, or select labels.",
        "nothing": "No label ticked: nothing was deleted.",
        "deleted": "{n} label(s) deleted. To undo, use Undo the deletion.",
        "undo_title": "Put the deleted labels back",
        "undo_text": "The {n} label(s) deleted last go back to their images.",
        "restored": "{n} label(s) back.",
        "no_undo": "There is nothing to undo.",
        "accept": "Accept pre-annotations",
        "accept_view": "Accept the pre-annotations of the view",
        "accept_title": "Accept pre-annotations",
        "accept_help": "Accepted pre-annotations move to ground_truth. Fix the ones that need it first, with "
        "the mouse (move, resize, change the class or delete).",
        "scope": "Which",
        "scope_selected": "The selected ones ({n})",
        "scope_image": "Those of this image",
        "scope_view": "Those of every image of the view",
        "min_score": "Minimum confidence",
        "min_score_help": "From 0 to 1. With 0, all are accepted.",
        "discard_rest": "Discard the other pre-annotations of these images",
        "preview": "{n} of {total} pre-annotation(s) will be accepted.",
        "preview_discard": "{n} of {total} pre-annotation(s) will be accepted; the other {rest} will be "
        "discarded.",
        "no_pre_title": "No pre-annotation",
        "no_pre": "These images have no pre-annotations (field predictions). Pre-annotate in ActiveLabel "
        "(Model, Models step) and send the images to FiftyOne.",
        "accepted": "{n} pre-annotation(s) accepted. To undo, use Undo the acceptance.",
        "accepted_discarded": "{n} pre-annotation(s) accepted and {rest} discarded. To undo, use Undo the "
        "acceptance.",
        "nothing_accepted": "No pre-annotation in this choice: nothing changed.",
        "undo_accept": "Undo the acceptance",
        "undo_accept_title": "Bring the pre-annotations back",
        "undo_accept_text": "Back to pre-annotations: the {n} label(s) accepted or discarded last.",
    },
}


def say(key: str, **values: Any) -> str:
    """A text of the plugin in the language of ActiveLabel (``ACTIVELABEL_LANG``; English by default).

    Args:
        key: the name of the text.
        **values: values to put in the text.

    Returns:
        The text, in one language only.
    """
    lang = "pt" if os.environ.get("ACTIVELABEL_LANG", "").strip().lower().startswith("pt") else "en"
    return TEXT[lang][key].format(**values)


def label_list(value: Any, lists: dict[str, str] = LISTS) -> list[Any] | None:
    """The list of labels of a label value (boxes or polygons, or the types of ``lists``).

    Args:
        value: the value of the field (``Detections``, ``Polylines`` or anything else).
        lists: the list attribute of each label type that holds a list.

    Returns:
        The list held by the value, or None when the value holds no such list.
    """
    attr = lists.get(type(value).__name__)
    return None if attr is None else getattr(value, attr)


def field_value(sample: Any, name: str) -> Any:
    """The value of a label field of a sample, or None when the dataset has no such field.

    Args:
        sample: the sample.
        name: the field.

    Returns:
        The value, or None.
    """
    return sample[name] if sample.has_field(name) else None


def corner(label: Any) -> tuple[int, int]:
    """Where a label starts on the image, in percent, to tell labels of the same class apart.

    Args:
        label: a ``Detection`` (its ``bounding_box``) or a ``Polyline`` (its first point).

    Returns:
        ``(x, y)`` in whole percents; ``(0, 0)`` when the label has no position.
    """
    box = getattr(label, "bounding_box", None)
    if box:
        return round(box[0] * 100), round(box[1] * 100)
    points = getattr(label, "points", None) or []
    first = points[0][0] if points and points[0] else None
    return (round(first[0] * 100), round(first[1] * 100)) if first else (0, 0)


def score_of(label: Any) -> float:
    """The confidence of a pre-annotation (0 when it has none, e.g. one drawn in the App).

    Args:
        label: a FiftyOne label.

    Returns:
        The confidence, from 0 to 1.
    """
    value = getattr(label, "confidence", None)
    return float(value) if isinstance(value, (int, float)) and value == value else 0.0


def item_text(name: str, label: Any, n: int) -> str:
    """How the delete dialog names a label: class, number, and for a pre-annotation its confidence.

    Args:
        name: the field of the label.
        label: the label.
        n: its number among the labels of its class in that field.

    Returns:
        The text.
    """
    x, y = corner(label)
    if name == PREDICTIONS:
        return say("item_pre", label=label.label, n=n, score=round(score_of(label) * 100), x=x, y=y)
    return say("item", label=label.label, n=n, x=x, y=y)


def candidates(dataset: Any, current: str | None, selected: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The labels the dialog offers: those of the image shown, or else the labels selected in the App.

    Args:
        dataset: the dataset open in the App.
        current: id of the sample shown in the image window, or None.
        selected: the labels selected in the App (``sample_id``, ``field``, ``label_id``).

    Returns:
        ``{sample_id, label_id, text, ticked}`` per label: ``ground_truth`` first, then the
        pre-annotations, each in the order of the image's list.
    """
    ours = [s for s in selected if s.get("field") in FIELDS]
    chosen = {s.get("label_id") for s in ours}
    samples = [current] if current else sorted({s["sample_id"] for s in ours})
    out: list[dict[str, Any]] = []
    for sample_id in samples:
        sample = dataset[sample_id]
        for name in FIELDS:
            labels = label_list(field_value(sample, name)) or []
            if not current:
                labels = [x for x in labels if x.id in chosen]
            counts: dict[str, int] = {}
            for label in labels:
                counts[label.label] = counts.get(label.label, 0) + 1
                out.append(
                    {
                        "sample_id": sample_id,
                        "label_id": label.id,
                        "text": item_text(name, label, counts[label.label]),
                        "ticked": label.id in chosen,
                    }
                )
    return out


def delete_labels(dataset: Any, picked: list[tuple[str, str]]) -> list[dict[str, Any]]:
    """Delete labels of ``ground_truth`` or ``predictions`` and return what was deleted, to undo it.

    Args:
        dataset: the dataset.
        picked: ``(sample_id, label_id)`` of the labels to delete.

    Returns:
        ``{sample_id, field, kind, labels}`` per image and field; ``labels`` holds the deleted labels as
        dicts, with their ids.
    """
    by_sample: dict[str, set[str]] = {}
    for sample_id, label_id in picked:
        by_sample.setdefault(sample_id, set()).add(label_id)
    removed: list[dict[str, Any]] = []
    for sample_id, ids in by_sample.items():
        sample = dataset[sample_id]
        found = []
        for name in FIELDS:
            value = field_value(sample, name)
            labels = label_list(value)
            gone = [x for x in labels or [] if x.id in ids]
            if not gone:
                continue
            setattr(value, LISTS[type(value).__name__], [x for x in labels or [] if x.id not in ids])
            found.append(
                {
                    "sample_id": sample_id,
                    "field": name,
                    "kind": type(value).__name__,
                    "labels": [x.to_dict() for x in gone],
                }
            )
        if found:
            sample.save()
            removed += found
    return removed


def take_back(sample: Any, entry: dict[str, Any]) -> None:
    """Take out of ``ground_truth`` the labels an acceptance moved there (part of its undo).

    Args:
        sample: the sample (saved by the caller).
        entry: what :func:`accept_predictions` recorded for that sample (``moved``, ``replaced``).
    """
    moved = set(entry.get("moved") or [])
    value = field_value(sample, FIELD)
    if value is None or not moved:
        return
    if type(value).__name__ == "Classification":
        if value.id in moved:
            replaced = entry.get("replaced")
            sample[FIELD] = fo.Label.from_dict(replaced) if replaced else None
        return
    labels = label_list(value, ACCEPT_LISTS)
    if labels is not None:
        setattr(value, ACCEPT_LISTS[type(value).__name__], [x for x in labels if x.id not in moved])


def restore_labels(dataset: Any, removed: list[dict[str, Any]]) -> int:
    """Undo :func:`delete_labels` or :func:`accept_predictions`; a label whose id is there again is skipped.

    Args:
        dataset: the dataset.
        removed: what :func:`delete_labels` or :func:`accept_predictions` returned (an entry without
            ``field`` is of ``ground_truth``, as an older version recorded it).

    Returns:
        How many labels came back.
    """
    count = 0
    for entry in removed:
        sample = dataset[entry["sample_id"]]
        name = entry.get("field", FIELD)
        kind = entry["kind"]
        take_back(sample, entry)
        back = [fo.Label.from_dict(d) for d in entry["labels"]]
        value = field_value(sample, name)
        if kind == "Classification":
            if back and (value is None or value.id != back[0].id):
                sample[name] = back[0]
                count += 1
            sample.save()
            continue
        if value is None:
            value = getattr(fo, kind)()
        labels = label_list(value, ACCEPT_LISTS)
        if labels is None:
            continue
        have = {x.id for x in labels}
        back = [x for x in back if x.id not in have]
        setattr(value, ACCEPT_LISTS[kind], labels + back)
        sample[name] = value
        sample.save()
        count += len(back)
    return count


def predictions_in(value: Any) -> list[Any]:
    """The pre-annotations a ``predictions`` value holds.

    Args:
        value: a ``Classification``, a list type of :data:`ACCEPT_LISTS`, or None.

    Returns:
        The labels (one for a classification), or an empty list.
    """
    if value is None:
        return []
    if type(value).__name__ == "Classification":
        return [value] if value.label else []
    return list(label_list(value, ACCEPT_LISTS) or [])


def reviewed_copy(label: Any) -> Any:
    """A pre-annotation as a reviewed label: the same label and id, without confidence or model.

    Args:
        label: the pre-annotation.

    Returns:
        A new FiftyOne label.
    """
    data = label.to_dict()
    data.pop(MODEL_ATTRIBUTE, None)
    data["confidence"] = None
    return fo.Label.from_dict(data)


def chosen(labels: list[Any], picked: set[str] | None, min_score: float) -> list[Any]:
    """The pre-annotations to accept among ``labels``.

    Args:
        labels: the pre-annotations of one image.
        picked: ids of the labels chosen in the App, or None for all of them.
        min_score: the lowest confidence accepted.

    Returns:
        The labels chosen with at least that confidence, in their order.
    """
    return [x for x in labels if (picked is None or x.id in picked) and score_of(x) >= min_score]


def count_chosen(
    dataset: Any, sample_ids: list[str], picked: set[str] | None, min_score: float
) -> tuple[int, int]:
    """How many pre-annotations of these images an acceptance would take, of how many.

    Args:
        dataset: the dataset.
        sample_ids: the images.
        picked: ids of the labels chosen in the App, or None for all of them.
        min_score: the lowest confidence accepted.

    Returns:
        ``(accepted, pre-annotations of the images)``.
    """
    if not dataset.has_sample_field(PREDICTIONS) or not sample_ids:
        return 0, 0
    accepted = total = 0
    for value in dataset.select(sample_ids).values(PREDICTIONS):
        labels = predictions_in(value)
        total += len(labels)
        accepted += len(chosen(labels, picked, min_score))
    return accepted, total


def accept_predictions(
    dataset: Any,
    sample_ids: list[str],
    picked: set[str] | None = None,
    min_score: float = 0.0,
    discard_rest: bool = False,
) -> list[dict[str, Any]]:
    """Move pre-annotations from ``predictions`` to ``ground_truth``, keeping their ids.

    An accepted label loses its confidence and model: it is a reviewed label now. A classification
    replaces the class of the image.

    Args:
        dataset: the dataset.
        sample_ids: the images to work on.
        picked: ids of the pre-annotations chosen in the App, or None for all of those images.
        min_score: the lowest confidence accepted.
        discard_rest: also delete the pre-annotations of those images that were not accepted.

    Returns:
        What changed, for the undo (:func:`restore_labels`): ``{sample_id, field, kind, labels, moved,
        replaced}`` per image, where ``labels`` are the pre-annotations taken out of ``predictions`` (as
        dicts), ``moved`` the ids now in ``ground_truth`` and ``replaced`` the class a classification
        replaced (or None).
    """
    if not dataset.has_sample_field(PREDICTIONS):
        return []
    changes: list[dict[str, Any]] = []
    for sample_id in sample_ids:
        sample = dataset[sample_id]
        value = sample[PREDICTIONS]
        labels = predictions_in(value)
        accepted = chosen(labels, picked, min_score)
        taken = {x.id for x in accepted}
        rest = [x for x in labels if x.id not in taken]
        dropped = rest if discard_rest else []
        if not accepted and not dropped:
            continue
        kind = type(value).__name__
        entry = {
            "sample_id": sample_id,
            "field": PREDICTIONS,
            "kind": kind,
            "labels": [x.to_dict() for x in accepted + dropped],
            "moved": [x.id for x in accepted],
            "replaced": None,
        }
        truth = sample[FIELD]
        if kind == "Classification":
            if accepted:
                entry["replaced"] = truth.to_dict() if truth is not None else None
                sample[FIELD] = reviewed_copy(accepted[0])
            sample[PREDICTIONS] = None
        else:
            if accepted:
                truth = truth if truth is not None else getattr(fo, kind)()
                attr = ACCEPT_LISTS[kind]
                setattr(truth, attr, list(getattr(truth, attr)) + [reviewed_copy(x) for x in accepted])
                sample[FIELD] = truth
            setattr(value, ACCEPT_LISTS[kind], [] if discard_rest else rest)
        sample.save()
        changes.append(entry)
    return changes


def notice(inputs: Any, title: str, text: str) -> Any:
    """A dialog that only says something.

    Args:
        inputs: the dialog's object.
        title: the title.
        text: the text.

    Returns:
        The dialog.
    """
    inputs.view("notice", types.Notice(label=title, description=text))
    return types.Property(inputs)


def show_again(ctx: Any) -> None:
    """Make the App show the changed images.

    Neither ``reload_samples`` nor ``reload_dataset`` refreshes the image window, whose Annotate mode keeps
    its own copy of the labels, so the page is reloaded (``reload_page`` of ``dist/index.umd.js``); the
    image window comes back by itself, its id being in the address.

    Args:
        ctx: the operator context.
    """
    ctx.trigger(RELOAD_PAGE)


def is_acceptance(entries: list[dict[str, Any]]) -> bool:
    """Whether what can be undone is an acceptance of pre-annotations (not a deletion).

    Args:
        entries: what the last deletion or acceptance recorded.

    Returns:
        True for an acceptance.
    """
    return any("moved" in entry for entry in entries)


def selected_predictions(ctx: Any) -> list[dict[str, Any]]:
    """The pre-annotations selected in the App.

    Args:
        ctx: the operator context.

    Returns:
        The selected labels of ``predictions`` (``sample_id``, ``label_id``).
    """
    return [s for s in ctx.selected_labels or [] if s.get("field") == PREDICTIONS]


def scopes(ctx: Any) -> list[str]:
    """What *Aceitar pré-anotações* can work on here, the most specific first.

    Args:
        ctx: the operator context.

    Returns:
        ``selected`` when pre-annotations are selected, ``image`` in the image window, and ``view``.
    """
    out = [SELECTED] if selected_predictions(ctx) else []
    if ctx.current_sample:
        out.append(IMAGE)
    return [*out, VIEW]


def targets(ctx: Any, scope: str) -> tuple[list[str], set[str] | None]:
    """The images and labels a scope means.

    Args:
        ctx: the operator context.
        scope: ``selected``, ``image`` or ``view``.

    Returns:
        The sample ids, and the ids of the labels chosen (None: every pre-annotation of the images).
    """
    if scope == SELECTED:
        picked = selected_predictions(ctx)
        return sorted({s["sample_id"] for s in picked}), {s["label_id"] for s in picked}
    if scope == IMAGE and ctx.current_sample:
        return [ctx.current_sample], None
    return list(ctx.view.values("id")), None


def accept_params(ctx: Any) -> tuple[str, float, bool]:
    """The choices of the *Aceitar pré-anotações* dialog, with their defaults.

    Args:
        ctx: the operator context.

    Returns:
        ``(scope, min_score, discard_rest)``; the minimum confidence defaults to the one used last.
    """
    params = ctx.params or {}
    available = scopes(ctx)
    asked = str(params.get("scope") or "")
    scope = asked if asked in available else available[0]
    last = ctx.store(STORE).get(MIN_SCORE_KEY)
    found = params.get("min_score", last if last is not None else 0.0)
    min_score = min(1.0, max(0.0, float(found or 0.0)))
    return scope, min_score, bool(params.get("discard_rest", False))


class DeleteLabels(foo.Operator):
    """*Apagar rótulos*: tick several labels of the image shown (or of the selection) and delete them."""

    @property
    def config(self) -> Any:
        """Operator settings."""
        return foo.OperatorConfig(name="delete_labels", label=say("delete"))

    def resolve_placement(self, ctx: Any) -> Any:
        """A trash button in the image window's toolbar.

        Args:
            ctx: the operator context.

        Returns:
            The placement.
        """
        button = types.Button(label=say("delete"), icon="delete_outline", prompt=True)
        return types.Placement(types.Places.SAMPLES_VIEWER_ACTIONS, button)

    def resolve_input(self, ctx: Any) -> Any:
        """One tick box per label (those selected in the App already ticked), or a notice when there is none.

        Args:
            ctx: the operator context.

        Returns:
            The dialog.
        """
        inputs = types.Object()
        found = candidates(ctx.dataset, ctx.current_sample, list(ctx.selected_labels or []))
        if not found:
            return notice(inputs, say("none_title"), say("none"))
        inputs.view("intro", types.Notice(label=say("pick_title"), description=say("pick")))
        for item in found:
            inputs.bool(
                f"{PICK_PREFIX}{item['sample_id']}_{item['label_id']}",
                default=item["ticked"],
                label=item["text"],
            )
        return types.Property(inputs)

    def execute(self, ctx: Any) -> dict[str, Any]:
        """Delete the ticked labels, keep them for the undo and reload the images.

        Args:
            ctx: the operator context.

        Returns:
            ``{deleted}``: how many labels were deleted.
        """
        picked = [
            tuple(key[len(PICK_PREFIX) :].split("_", 1))
            for key, value in (ctx.params or {}).items()
            if key.startswith(PICK_PREFIX) and value is True
        ]
        if not picked:
            ctx.ops.notify(say("nothing"))
            return {"deleted": 0}
        removed = delete_labels(ctx.dataset, picked)
        count = sum(len(entry["labels"]) for entry in removed)
        if removed:
            ctx.store(STORE).set(UNDO_KEY, removed)
        show_again(ctx)
        ctx.ops.notify(say("deleted", n=count), variant="success")
        return {"deleted": count}


class AcceptPredictions(foo.Operator):
    """*Aceitar pré-anotações*: move pre-annotations to ``ground_truth`` (image window's toolbar)."""

    @property
    def config(self) -> Any:
        """Operator settings (the dialog is redrawn as the choices change, to count again)."""
        return foo.OperatorConfig(name="accept_predictions", label=say("accept"), dynamic=True)

    def placement(self) -> tuple[Any, str]:
        """Where the button goes and its text.

        Returns:
            The place and the label of the button.
        """
        return types.Places.SAMPLES_VIEWER_ACTIONS, say("accept")

    def resolve_placement(self, ctx: Any) -> Any:
        """A button with a tick, only for a dataset with pre-annotations.

        Args:
            ctx: the operator context.

        Returns:
            The placement, or None when the dataset has no ``predictions``.
        """
        if not ctx.dataset.has_sample_field(PREDICTIONS):
            return None
        place, label = self.placement()
        return types.Placement(place, types.Button(label=label, icon="done_all", prompt=True))

    def resolve_input(self, ctx: Any) -> Any:
        """Which pre-annotations (selected, this image, the view), the minimum confidence and what is counted.

        Args:
            ctx: the operator context.

        Returns:
            The dialog, or a notice when the images have no pre-annotations.
        """
        inputs = types.Object()
        scope, min_score, discard = accept_params(ctx)
        sample_ids, picked = targets(ctx, scope)
        accepted, total = count_chosen(ctx.dataset, sample_ids, picked, min_score)
        if not total and scope != SELECTED:
            return notice(inputs, say("no_pre_title"), say("no_pre"))
        inputs.view("intro", types.Notice(label=say("accept_title"), description=say("accept_help")))
        group = types.RadioGroup()
        texts = {
            SELECTED: say("scope_selected", n=len(selected_predictions(ctx))),
            IMAGE: say("scope_image"),
            VIEW: say("scope_view"),
        }
        for name in scopes(ctx):
            group.add_choice(name, label=texts[name])
        inputs.enum("scope", group.values(), default=scope, label=say("scope"), view=group)
        inputs.float(
            "min_score",
            default=min_score,
            min=0.0,
            max=1.0,
            label=say("min_score"),
            description=say("min_score_help"),
        )
        inputs.bool("discard_rest", default=discard, label=say("discard_rest"))
        rest = total - accepted
        text = (
            say("preview_discard", n=accepted, total=total, rest=rest)
            if discard and rest
            else say("preview", n=accepted, total=total)
        )
        inputs.view("preview", types.Notice(label=text))
        return types.Property(inputs)

    def execute(self, ctx: Any) -> dict[str, Any]:
        """Accept the chosen pre-annotations, keep what changed for the undo and reload the images.

        Args:
            ctx: the operator context.

        Returns:
            ``{accepted, discarded}``: how many pre-annotations moved to ``ground_truth`` and how many were
            deleted.
        """
        scope, min_score, discard = accept_params(ctx)
        sample_ids, picked = targets(ctx, scope)
        store = ctx.store(STORE)
        store.set(MIN_SCORE_KEY, min_score)
        changes = accept_predictions(ctx.dataset, sample_ids, picked, min_score, discard)
        accepted = sum(len(entry["moved"]) for entry in changes)
        discarded = sum(len(entry["labels"]) for entry in changes) - accepted
        if not changes:
            ctx.ops.notify(say("nothing_accepted"))
            return {"accepted": 0, "discarded": 0}
        store.set(UNDO_KEY, changes)
        show_again(ctx)
        text = (
            say("accepted_discarded", n=accepted, rest=discarded)
            if discarded
            else say("accepted", n=accepted)
        )
        ctx.ops.notify(text, variant="success")
        return {"accepted": accepted, "discarded": discarded}


class AcceptPredictionsInView(AcceptPredictions):
    """*Aceitar pré-anotações da vista*: the same, from the grid's toolbar (every image of the view)."""

    @property
    def config(self) -> Any:
        """Operator settings."""
        return foo.OperatorConfig(name="accept_predictions_view", label=say("accept_view"), dynamic=True)

    def placement(self) -> tuple[Any, str]:
        """Where the button goes and its text.

        Returns:
            The place and the label of the button.
        """
        return types.Places.SAMPLES_GRID_ACTIONS, say("accept_view")


class RestoreLabels(foo.Operator):
    """*Desfazer*: put back the labels deleted, or the pre-annotations accepted, last."""

    @property
    def config(self) -> Any:
        """Operator settings."""
        return foo.OperatorConfig(name="restore_labels", label=say("undo"), dynamic=True)

    def resolve_placement(self, ctx: Any) -> Any:
        """A button in the image window's toolbar, only while there is something to undo.

        Args:
            ctx: the operator context.

        Returns:
            The placement, or None when there is nothing to undo.
        """
        entries = ctx.store(STORE).get(UNDO_KEY)
        if not entries:
            return None
        accepted = is_acceptance(entries)
        label = say("undo_accept") if accepted else say("undo")
        button = types.Button(label=label, icon="undo" if accepted else "restore_from_trash", prompt=True)
        return types.Placement(types.Places.SAMPLES_VIEWER_ACTIONS, button)

    def resolve_input(self, ctx: Any) -> Any:
        """Say how many labels come back.

        Args:
            ctx: the operator context.

        Returns:
            The dialog.
        """
        removed = ctx.store(STORE).get(UNDO_KEY) or []
        count = sum(len(entry["labels"]) for entry in removed)
        if not count:
            return notice(types.Object(), say("undo_title"), say("no_undo"))
        if is_acceptance(removed):
            return notice(types.Object(), say("undo_accept_title"), say("undo_accept_text", n=count))
        return notice(types.Object(), say("undo_title"), say("undo_text", n=count))

    def execute(self, ctx: Any) -> dict[str, Any]:
        """Put the labels back, forget the change and reload the images.

        Args:
            ctx: the operator context.

        Returns:
            ``{restored}``: how many labels came back.
        """
        store = ctx.store(STORE)
        count = restore_labels(ctx.dataset, store.get(UNDO_KEY) or [])
        store.delete(UNDO_KEY)
        show_again(ctx)
        ctx.ops.notify(say("restored", n=count), variant="success")
        return {"restored": count}


def register(p: Any) -> None:
    """Register the operators with FiftyOne.

    Args:
        p: the FiftyOne plugin context.
    """
    p.register(DeleteLabels)
    p.register(RestoreLabels)
    p.register(AcceptPredictions)
    p.register(AcceptPredictionsInView)
