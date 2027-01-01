"""What some interface texts must say (and not say), per language (#2093)."""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest

from activelabel import i18n

I18N = Path(i18n.__file__).parent


def _messages(lang: str) -> dict[str, str]:
    return json.loads((I18N / f"{lang}.json").read_text(encoding="utf-8"))


def test_the_portuguese_texts_keep_task_and_say_no_english_for_boxes():
    """Task (the unit of images) stays "task", never "tarefa"; "caixas delimitadoras" has no English gloss."""
    pt = (I18N / "pt.json").read_text(encoding="utf-8")
    assert "bounding box" not in pt.lower()
    assert not re.search(r"tarefa", pt, re.I)


def test_the_texts_for_non_technical_people_use_one_name_per_idea():
    """No statistics jargon, and the safety gap has a single name (#432)."""
    for lang in ("pt", "en"):
        messages = _messages(lang)
        names = ("intervalo", "segurança") if lang == "pt" else ("safety gap",)
        for key in ("ds.gap", "ds.err_gap", "error.gap_not_number", "error.gap_range"):
            assert all(name in messages[key].lower() for name in names), (lang, key)
        assert "margem" not in " ".join(messages.values()).lower()
        assert not re.search(r"median|mediana", messages["threshold.blur_relative"], re.I)
        assert "64" not in messages["threshold.phash_distance"]
        note = messages["tr.packages_note"]
        assert "{list}" in note and "internet" in note


def test_the_help_texts_state_only_what_is_true():
    """The proposal network is named only for R-CNN, the factor only where it applies, no "Ctrl" to clear a
    mapping, no promise that something comes later (#653, #650)."""
    for lang in ("pt", "en"):
        messages = _messages(lang)
        general = messages["tr.start_transfer_help"] + messages["tr.start_finetune_help"]
        assert "propost" not in general and "proposal" not in general
        assert "fator" not in general and "factor" not in general
        assert "Ctrl" not in messages["md.mapping_help"]
        assert not re.search(r"comes later|virá depois|fica para depois", " ".join(messages.values()))
        assert "kind_later" not in messages
        assert messages["tr.err_list_sep"].count("{example}") == 1
    assert "ponto e vírgula" in _messages("pt")["tr.mode_grid_help"]


def test_the_texts_name_their_placeholders_and_how_to_add_a_class():
    for lang, enter in (("pt", "Enter ou vírgula"), ("en", "Enter or a comma")):
        messages = _messages(lang)
        assert enter in messages["new.classes_hint"]
        assert (
            "{server}" in messages["annotate.connected_as"] and "{user}" in messages["annotate.connected_as"]
        )
        assert "token" in messages["annotate.field_password"].lower()
        assert "{tool}" in messages["sync.remote_images_other"]
        assert "{part}" in messages["ds.err_pct_range"] and "{n}" in messages["ds.err_sum_is"]
        assert "{n}" in messages["error.annotations_changed_one"]
        assert messages["project.rename_cvat"].endswith(".")
        text = messages["problem.no_images_matched"].lower()
        assert "folder" in text or "pasta" in text, (
            "the text says the file name must match, also for class folders"
        )


def test_a_plural_portuguese_text_does_not_end_in_a_singular_pronoun():
    """The plural export error read as one image ("exportá-la"): the plural texts say "exportá-las"."""
    messages = _messages("pt")
    for key in ("error.export_images_missing", "error.export_images_missing_other"):
        assert messages[key].rstrip(".").endswith("exportá-las"), key


def test_the_texts_name_the_step_and_never_number_it():
    """The sidebar has no step numbers, so no text sends the person to "etapa 3" or "step 5" (#2722)."""
    numbered = {
        "pt": re.compile(r"\b(etapa|passo)s? \d", re.I),
        "en": re.compile(r"\b(step|stage)s? \d", re.I),
    }
    for lang, pattern in numbered.items():
        found = [key for key, text in _messages(lang).items() if pattern.search(text)]
        assert not found, found


def test_the_portuguese_texts_keep_frame_grid_and_batch_in_english():
    """No "quadros", "grade" or "lote": frames, grid and batch stay in English (#3844)."""
    for key, text in _messages("pt").items():
        assert not re.search(r"\b(quadros?|grade|lotes?)\b", text, re.I), key


def test_the_texts_do_not_name_the_equipment():
    """The recommended model, the public models and the memory and restart texts do not talk about the
    computer or the GPU (#3845)."""
    keys = [
        "tr.recommended_why",
        "md.pub.coco_fasterrcnn_mobilenet_v3",
        "md.pub.imagenet_mobilenet_v3_large",
        "md.pub.voc_lraspp_mobilenet_v3_large",
        "error.host_out_of_memory",
        "settings.auto_resume_help",
    ]
    for lang in ("pt", "en"):
        messages = _messages(lang)
        for key in keys:
            assert not re.search(r"comput|GPU", messages[key], re.I), (lang, key)


def test_a_stopped_run_goes_on_with_one_verb_and_no_text_is_written_twice():
    """Pre-annotation says "Retomar"/"Resume" like the training and Activity do, and its paused and canceled
    results have no second key with the same text (#3846)."""
    for lang, verb, old in (("pt", "Retomar", "Continuar"), ("en", "Resume", "Continue")):
        messages = _messages(lang)
        for key in ("pre.resume_one", "pre.resume_other", "pre.resume_aria_one", "pre.resume_aria_other"):
            assert verb in messages[key] and old not in messages[key], (lang, key)
        assert verb in messages["pre.pause_hint"] and old not in messages["pre.pause_hint"]
        assert "pre.result_paused_values" not in messages
        assert "pre.result_cancelled_values" not in messages


def test_the_portuguese_texts_use_epoch_in_the_feminine():
    """In pt the word "epoch" is feminine ("a última epoch", "da epoch"), like in the CL texts (#3847)."""
    masculine = re.compile(r"\b(o|do|um|algum|nenhum|outro) (último |melhor )?epochs?\b", re.I)
    found = [key for key, text in _messages("pt").items() if masculine.search(text)]
    assert not found, found


def test_the_portuguese_texts_say_apagar_and_apagar_de_vez_like_the_cl():
    """One verb deletes ("Apagar", never "Excluir") and "de vez" means without a way back; leaving an image
    out of the training is "Ignorar" (#3848)."""
    messages = _messages("pt")
    found = [
        key
        for key, text in messages.items()
        if key != "search.kw_trash"
        and re.search(r"\bexclu(ir|i|a|indo|íd[oa]s?|í-\w+)\b|exclusão", text, re.I)
    ]
    assert not found, found
    assert messages["trash.delete"] == "Apagar de vez" and messages["cur.delete"] == "Apagar de vez"
    assert not re.search(r"definitivamente", " ".join(messages.values()))


@pytest.mark.parametrize("lang", ["pt", "en"])
def test_the_delete_key_is_called_del_and_the_space_key_is_not_abbreviated(lang):
    """ "Del" (never "Delete" for the key) and "Espaço"/"Space" in full, in both languages."""
    for key, text in _messages(lang).items():
        assert not re.search(r"\((Delete)\)|tecla Delete|Delete key|Esp\.", text), key
    assert _messages("pt")["shapes.tool_pan_key"] == "Espaço"
    assert _messages("en")["annotator.delete_named"].endswith("(Del)")


def test_holding_a_key_is_said_with_one_verb():
    """ "segurar" in pt and "hold" in en: no "pressionado", "pressed" or "held" for a key kept down."""
    for key, text in _messages("pt").items():
        assert not re.search(r"Espaço pressionado|\(pressionado\)|enquanto pressionado", text), key
    for key, text in _messages("en").items():
        assert not re.search(r"Space held|\(held\)|only while pressed", text), key


def test_the_limits_and_options_are_in_the_texts_that_need_them():
    """The size limit and the list of resize policies reach the person, as the other limits do."""
    for lang in ("pt", "en"):
        messages = _messages(lang)
        assert "{limit}" in messages["error.annotation_too_large"]
        assert "{options}" in messages["error.own_model_resize"]


def test_an_error_of_any_tool_has_one_text_with_the_tool_name_as_a_value():
    """No text of its own for CVAT: ``error.tool_error`` takes ``{tool}``."""
    for lang in ("pt", "en"):
        messages = _messages(lang)
        assert "error.cvat_error_other" not in messages
        assert "{tool}" in messages["error.tool_error"] and "{reason}" in messages["error.tool_error"]


def test_an_unknown_name_is_written_the_same_in_pt_and_en():
    """ "Unknown model: 'x'" like "Modelo desconhecido: 'x'", the tool with its colon in both."""
    assert _messages("en")["error.model_unknown"].startswith("Unknown model: ")
    assert _messages("pt")["error.model_unknown"].startswith("Modelo desconhecido: ")
    assert _messages("en")["error.tool_unknown"].startswith("Unknown annotation tool: ")
    assert _messages("pt")["error.tool_unknown"].startswith("Ferramenta de anotação desconhecida: ")


def test_single_quotes_are_not_used_double_ranges_say_to_and_pt_has_no_english_gloss():
    """Names are curly-quoted (#4039), not single-quoted; "0 a 1", not "0..1"; no "(custom)" in pt (#3852)."""
    for lang in ("pt", "en"):
        messages = _messages(lang)
        for key, text in messages.items():
            assert not (key.startswith("error.") and re.search(r"(?<!\w)'[^'\n]+'(?!\w)", text)), (lang, key)
            assert "0..1" not in text, (lang, key)
    assert "(custom)" not in " ".join(_messages("pt").values())
    assert '"both"' in _messages("pt")["error.direction_invalid"]


def test_a_model_is_named_m_n_without_the_word_model_before_it():
    """No text says "modelo m2" or "model m2": the name is enough, as in Continuous Learning (#4042)."""
    for lang in ("pt", "en"):
        text = " ".join(_messages(lang).values())
        assert not re.search(r"\bmodel(o)? m\{", text, re.I), lang


def test_the_images_grid_is_called_grid_and_the_tab_is_called_images():
    """The Images tab is "Imagens"/"Images"; the grid is "grid"; pt and en use the same verb (#4036)."""
    pt, en = _messages("pt"), _messages("en")
    assert (pt["images.tab_gallery"], en["images.tab_gallery"]) == ("Imagens", "Images")
    assert "galeria" not in " ".join(pt.values()).lower()
    assert "gallery" not in " ".join(en.values()).lower()
    assert pt["vclip.open_gallery"] == "Mostrar no grid" and en["vclip.open_gallery"] == "Show in the grid"


def test_clearing_a_selection_a_search_or_a_filter_says_clear_as_in_continuous_learning():
    """ "Limpar seleção", "Limpar a busca", "Limpar este filtro"; "Remover" takes one value out (#4034)."""
    for lang in ("pt", "en"):
        messages = _messages(lang)
        text = " ".join(messages.values())
        pt_banned = ("Desmarcar (", "Desmarcar todas", "Remover filtros", "Remover busca")
        for banned in (*pt_banned, "Selecionar os {n} mostrados"):
            assert banned not in text, (lang, banned)
        for banned in ("Deselect (", "Unmark all", "Remove filters", "Remove search", "Remove the filter"):
            assert banned not in text, (lang, banned)
    pt, en = _messages("pt"), _messages("en")
    for key in ("gal.clear_n", "mgal.unmark_all", "trash.clear_selection", "ds.tasks_none", "cmp.clear"):
        assert pt[key].startswith("Limpar seleção") and en[key].startswith("Clear selection"), key
    assert pt["gal.remove"] == "Remover {name} do filtro"
    assert en["gal.remove"] == "Remove {name} from the filter"


def test_portuguese_says_treinamento_execucao_sugestao_remover_and_cluster() -> None:
    """Training is "treinamento", one of them an "execução", the model "sugere"; no "Tirar" (#3965)."""
    pt = _messages("pt")
    for key, text in pt.items():
        if key == "search.kw_train":  # the typed word "treino" still finds the step
            continue
        assert not re.search(r"\btreinos?\b", text, re.I), key
        assert not re.search(r"\bpredi|\bprevis|\bTir(ar|a|e)\b|agrupamento", text, re.I) or key in {
            "tr.alert.only_background",
            "ds.w_background_heavy",
            "tr.ph.loss",
            "annotate.fo_mouse_hint",
            "annotate.fo_mouse_hint_semantic",
        }, key
    assert pt["rt.run"] == "Execução" and pt["rs.runs"] == "Execuções"
