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

FiftyOne loads this folder on its own, outside the ``activelabel`` package, so it imports nothing from it;
its modules import each other relatively: ``texts`` (the texts in both languages), ``labels`` (what the
operators do to the labels) and this file (the operators and their dialogs).
The App side of the plugin (Annotate mode, select tool after a deletion) is ``dist/index.umd.js``.
"""

from __future__ import annotations

from typing import Any

import fiftyone.operators as foo
import fiftyone.operators.types as types

from .labels import PREDICTIONS, accept_predictions, candidates, count_chosen, delete_labels, restore_labels
from .texts import say

STORE = "activelabel_annotate"  # execution store of the dataset
UNDO_KEY = "last_deleted"  # what the last deletion or acceptance changed, for the undo
MIN_SCORE_KEY = "min_score"  # the minimum confidence used last, offered again
PICK_PREFIX = "label_"  # dialog field of each label: ``label_<sample id>_<label id>``
RELOAD_PAGE = "@activelabel/annotate/reload_page"  # the JS operator of dist/index.umd.js
SELECTED, IMAGE, VIEW = "selected", "image", "view"  # what *Aceitar pré-anotações* works on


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
        """Operator settings.

        Returns:
            The FiftyOne operator configuration (name, label and how the dialog behaves).
        """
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
        """Operator settings (the dialog is redrawn as the choices change, to count again).

        Returns:
            The FiftyOne operator configuration (name, label and how the dialog behaves).
        """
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
        """Operator settings.

        Returns:
            The FiftyOne operator configuration (name, label and how the dialog behaves).
        """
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
        """Operator settings.

        Returns:
            The FiftyOne operator configuration (name, label and how the dialog behaves).
        """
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
