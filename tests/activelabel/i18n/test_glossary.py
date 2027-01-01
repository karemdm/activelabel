"""One Portuguese term per English term: the glossary of the interface (#2017).

The page changes language in place by swapping each text for the same key of the other language, so two
keys with the same English text must read the same in Portuguese, or the swap shows one of them wrong. The
glossary below lists the terms that were written two ways; a new key with one of these texts must use it.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from activelabel import i18n

I18N_DIR = Path(i18n.__file__).parent

#: English text -> the Portuguese term every key with that text uses.
GLOSSARY = {
    "Running": "Em andamento",
    "Done": "Concluído",
    "Failed": "Falhou",
    "Canceled": "Cancelado",
    "Waiting in the queue…": "Aguardando na fila…",
    "Search": "Buscar",
    "Settings": "Configurações",
    "Start from": "Começar de",
    "Check again": "Verificar de novo",
    "Preview": "Prévia",
    "Letterbox": "Letterbox",
    "Augmentation techniques": "Técnicas de aumento de dados",
    "Class folders": "Pastas por classe",
    "Zoom in": "Aumentar zoom",
    "Zoom out": "Diminuir zoom",
    "Created": "Criado em",
    "Updated": "Atualizado em",
    "Show less": "Mostrar menos",
    "Near duplicates": "Quase duplicatas",
    "Near duplicate": "Quase duplicata",
    "Compute map": "Calcular mapa",
    "Train": "Treinamento",
    "Training": "Treinamento",
}


#: Keys that name the same word in another number or form on purpose (a list of tasks, a phase, the verb on
#: the start button, the filter of the Activity that keeps the processes done: "Concluídos", as in the
#: Continuous Learning, #4067).
EXCEPTIONS = frozenset({"tasks.progress_done", "tr.ph_training", "tr.train_start", "activity.chip_done"})


def _texts(code: str) -> dict[str, str]:
    """Reads the texts of one language.

    Args:
        code: ``pt`` or ``en``.

    Returns:
        The texts by key.
    """
    return json.loads((I18N_DIR / f"{code}.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("term", sorted(GLOSSARY))
def test_one_portuguese_term_per_english_term(term: str) -> None:
    """Every key whose English text is the term reads the glossary term in Portuguese (#2017)."""
    en, pt = _texts("en"), _texts("pt")
    wrong = {
        key: pt[key]
        for key, text in en.items()
        if text == term and key not in EXCEPTIONS and pt[key] != GLOSSARY[term]
    }
    assert not wrong, f"{term!r} must read {GLOSSARY[term]!r} in Portuguese: {wrong}"


def test_a_finished_state_is_not_named_two_ways_in_english() -> None:
    """The state of a job that ended well is "Done" in every English text, not "Finished" (#2017)."""
    en = _texts("en")
    assert not {
        key
        for key, text in en.items()
        if text in {"Finished", "In progress"} and key.startswith(("rt.status", "job.status"))
    }
