"""The texts of the plugin in Portuguese and English, and the one shown in the language of ActiveLabel."""

from __future__ import annotations

import os
from typing import Any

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
