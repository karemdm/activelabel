from __future__ import annotations

import json
import os
import re
from pathlib import Path

import pytest
from frontend import js_source

from activelabel import i18n
from activelabel.sync import diff

I18N_DIR = Path(i18n.__file__).parent


def load(lang: str) -> dict[str, str]:
    return json.loads((I18N_DIR / f"{lang}.json").read_text(encoding="utf-8"))


def test_same_keys_in_both_languages():
    en, pt = load("en"), load("pt")
    assert set(en) == set(pt)
    assert all(en.values()) and all(pt.values())


def test_placeholders_match_between_languages():
    en, pt = load("en"), load("pt")
    for key in en:
        assert set(re.findall(r"\{(\w+)\}", en[key])) == set(re.findall(r"\{(\w+)\}", pt[key])), key


def test_translate_and_placeholders():
    assert i18n.translate("projects.title", "pt") == "Projetos"
    assert i18n.translate("classes.remove", "en", name="car") == "Remove class car"
    assert i18n.translate("classes.remove", "pt", name="car") == "Apagar a classe car"
    assert "{name}" in i18n.translate("classes.remove", "en")  # unknown placeholder stays


def test_fallbacks():
    assert i18n.translate("projects.title", "xx") == "Projects"
    assert i18n.translate("no.such.key", "pt") == "no.such.key"
    assert i18n.messages("xx") == i18n.messages("en")


@pytest.mark.parametrize(
    ("query", "cookie", "accept", "default", "expected"),
    [
        ("pt", "en", "en", "en", "pt"),
        (None, "pt", "en", "en", "pt"),
        (None, None, "pt-BR,pt;q=0.9,en;q=0.8", "en", "pt"),
        (None, None, "fr, en;q=0.5, pt;q=0.9", "en", "pt"),
        (None, None, "fr", "pt", "pt"),
        ("zz", "yy", None, "en", "en"),
        (None, None, None, "klingon", "en"),
        (None, None, "pt;q=0", "en", "en"),
    ],
)
def test_pick_language(query, cookie, accept, default, expected):
    assert i18n.pick_language(query, cookie, accept, default) == expected


def test_messages_follow_changes_to_the_files(tmp_path, monkeypatch):
    """A running server picks up new texts after an update (the screen code is read from disk too)."""
    (tmp_path / "en.json").write_text(json.dumps({"a": "A"}), encoding="utf-8")
    (tmp_path / "pt.json").write_text(json.dumps({"a": "Á"}), encoding="utf-8")
    monkeypatch.setattr(i18n, "_DIR", tmp_path)
    monkeypatch.setattr(i18n, "_CACHE", {})
    assert i18n.messages("pt") == {"a": "Á"}
    (tmp_path / "pt.json").write_text(json.dumps({"a": "Á", "b": "Bê"}), encoding="utf-8")
    stamp = (tmp_path / "pt.json").stat().st_mtime_ns + 10**9
    os.utime(tmp_path / "pt.json", ns=(stamp, stamp))
    assert i18n.messages("pt") == {"a": "Á", "b": "Bê"}
    assert i18n.messages("en") == {"a": "A"}  # English filled from its own file, unchanged


COUNTABLE = (
    "image imagem imagens object objeto class classe classes annotation anotação anotações mask máscara "
    "máscaras box boxes caixa training treino model modelo file arquivo frame video vídeo task project "
    "projeto label rótulo segment trecho point ponto pair par pares pre-annotation pré-anotação "
    "pré-anotações fold value valor valores epoch run group grupo target alvo step passo version versão "
    "versões tile photo foto clip"
).split()
COUNTED_TEXT = re.compile(
    r"\{(?:n|count|images)\}\s+(?:" + "|".join(re.escape(word) for word in COUNTABLE) + r")s?\b",
    re.IGNORECASE,
)


@pytest.mark.parametrize("lang", ["en", "pt"])
def test_counted_texts_have_both_plural_forms(lang):
    """A text that counts with ``{n}``, ``{count}`` or ``{images}`` followed by a countable noun needs
    ``_one`` and ``_other`` forms ("1 images" was shown in the screens, #1051). The base key stays for the
    server."""
    messages = load(lang)
    flagged = [
        key
        for key, text in messages.items()
        if not key.endswith(("_one", "_other")) and COUNTED_TEXT.search(text) and f"{key}_one" not in messages
    ]
    assert flagged == [], lang


def test_translate_takes_the_plural_form_of_the_count():
    """The server texts (the command line) follow the count the way the screens do."""
    assert i18n.translate("error.export_images_missing", "en", count=1).startswith("1 image of this version")
    assert i18n.translate("error.export_images_missing", "en", count=3).startswith("3 images of this version")
    assert i18n.translate("error.export_images_missing", "pt", count=1).startswith("1 imagem desta versão")
    assert i18n.translate("error.export_images_missing", "pt", count=2).startswith("2 imagens desta versão")


def test_every_key_the_screen_uses_exists():
    """Keys written literally in the JS and the templates (dynamic ones are checked by their tests)."""
    web = Path(i18n.__file__).parents[1] / "web"
    js = js_source()
    html = "".join(p.read_text(encoding="utf-8") for p in (web / "templates").glob("*.html"))
    used = set(re.findall(r"(?<![\w.])tr?\(\s*['\"`]([A-Za-z0-9_.]+)['\"`]", js)) | set(
        re.findall(r"(?<![\w.])t\(\s*['\"]([A-Za-z0-9_.]+)['\"]", html)
    )
    assert len(used) > 100
    assert sorted(used - set(load("en"))) == []


SRC = Path(i18n.__file__).parents[1]


def test_every_plural_key_has_both_forms():
    """``tn('key', n)`` reads ``key_one`` and ``key_other``: a missing form would show the raw key."""
    js = js_source()
    keys = set(re.findall(r"(?<![\w.])tn\(\s*'([A-Za-z0-9_.]+)'", js))
    assert len(keys) > 20
    en = load("en")
    missing = [f"{k}{s}" for k in keys for s in ("_one", "_other") if f"{k}{s}" not in en]
    assert missing == []


def test_every_job_kind_the_server_starts_is_named():
    """The activity bar names a job by ``job.kind.<kind>``: every kind submitted anywhere needs one."""
    kinds: set[str] = set()
    for path in SRC.rglob("*.py"):
        kinds |= set(re.findall(r"jobs\.submit\(\s*[\w.]+,\s*\"(\w+)\"", path.read_text(encoding="utf-8")))
    assert {"training", "export", "preannotate", "video_task", "analyze"} <= kinds
    for lang in ("en", "pt"):
        messages = load(lang)
        missing = [k for k in sorted(kinds) if f"job.kind.{k}" not in messages and k != "sync_plan"]
        assert missing == [], lang


def test_every_job_kind_has_its_three_forms_in_both_languages():
    """#4035: a job is named going on (``.running``), done (``.ended``) and as a noun (the key itself).

    As in the Continuous Learning: every kind has the three, in both languages, and the two states differ.
    """
    for lang in ("en", "pt"):
        messages = load(lang)
        kinds = {k.removeprefix("job.kind.") for k in messages if re.fullmatch(r"job\.kind\.\w+", k)}
        assert len(kinds) > 25, lang
        missing = [
            f"{k}.{form}"
            for k in sorted(kinds)
            for form in ("running", "ended")
            if f"job.kind.{k}.{form}" not in messages
        ]
        assert missing == [], lang
        same = [
            k for k in sorted(kinds) if messages[f"job.kind.{k}.running"] == messages[f"job.kind.{k}.ended"]
        ]
        assert same == [], lang
    pt = load("pt")
    assert pt["job.kind.project_export.running"] == "Exportando o projeto"
    assert pt["job.kind.project_export.ended"] == "Projeto exportado"
    assert pt["job.kind.project_export"] == "Exportação do projeto"


def test_each_item_of_the_activity_is_a_process():
    """#4035: "Atividade" names only the panel and the page; each job is a "processo", as in the CL."""
    pt = load("pt")
    named = sorted(k for k, text in pt.items() if re.search(r"\batividades?\b", text, re.IGNORECASE))
    titles = {
        "activity.title",
        "jobs.title",
        "queue.title",
        "nav.activity",
        "ovc.activity",
        "delete.busy_open",
    }
    pages = {"projects.export_activity", "sync.running_leave", "keymap.cmd_activity", "search.kw_activity"}
    pages |= {
        "delete.busy_text",
        "delete.busy_task_text",
        "queue.see_all",
    }  # "cancele em Atividade", its link
    bars = {"cur.fo_starting", "video.poll_lost"}  # the panel: "barra de atividade"
    assert set(named) <= titles | pages | bars, set(named) - titles - pages - bars
    assert pt["jobs.clear"] == pt["activity.clear"] == "Limpar processos finalizados"


def test_progress_messages_are_translated():
    """Fixed progress messages the server writes are looked up as ``jobmsg.<text>``; the ones that carry a
    tool name are matched by shape in the JavaScript (``jobmsg.reading``, ``jobmsg.writing``...)."""
    texts: set[str] = set()
    for path in SRC.rglob("*.py"):
        source = path.read_text(encoding="utf-8")
        texts |= set(re.findall(r"update\(.*message=\"([^\"{]+)\"", source))
        texts |= set(re.findall(r"update\(\d+, \d+, \"([^\"{]+)\"", source))
    texts.add("Cancelling…")  # written by the job queue itself
    assert "Measuring images" in texts
    for lang in ("en", "pt"):
        messages = load(lang)
        listed = {"Listing CVAT data"}  # shape "Listing {tool} data"
        missing = [m for m in sorted(texts - listed) if f"jobmsg.{m}" not in messages]
        assert missing == [], lang
    for key in (
        "jobmsg.listing",
        "jobmsg.reading",
        "jobmsg.reading_annotations_from",
        "jobmsg.writing",
        "jobmsg.sending",
    ):
        assert "{tool}" in load("en")[key]


def test_every_import_problem_code_has_a_text():
    """Problems found while reading annotations are shown by ``problem.<code>``."""
    codes: set[str] = set()
    for path in (SRC / "importing").rglob("*.py"):
        source = path.read_text(encoding="utf-8")
        codes |= set(re.findall(r"_problem\(\s*\"(\w+)\"", source))
        codes |= set(re.findall(r"Problem\(\s*\"\w+\",\s*\"(\w+)\"", source))
    assert {"converted_to_box", "images_missing", "dropped_other_kind"} <= codes
    for lang in ("en", "pt"):
        messages = load(lang)
        assert [c for c in sorted(codes) if f"problem.{c}" not in messages] == [], lang


def test_every_rejection_reason_has_a_text():
    """Files refused on upload carry a short reason; the screen shows it as ``reason.<reason>``."""
    source = (SRC / "images" / "ingest.py").read_text(encoding="utf-8")
    reasons = set(re.findall(r"reject\([^,]+,\s*\"([a-z_]+)\"\)", source))
    reasons |= set(re.findall(r"ValueError\(\"([a-z_]+)\"\)", source))
    reasons |= {"too_small"}
    assert {"corrupt", "unsupported", "unsafe_path", "too_large"} <= reasons
    assert "archive_too_large" in reasons and "invalid_name" in reasons
    for lang in ("en", "pt"):
        messages = load(lang)
        missing = [r for r in sorted(reasons) if f"reason.{r}" not in messages]
        assert missing == [], lang
    assert "reason.too_many_entries" in load("en")


def test_session_scopes_have_a_label():
    """A session shows its scope as ``annotate.scope.<scope>``."""
    sessions = (SRC / "fiftyone_bridge" / "sessions.py").read_text(encoding="utf-8")
    scopes = set(re.findall(r"scope == \"(\w+)\"", sessions))
    assert {"all", "unlabeled", "selected", "preannotated", "issue"} <= scopes
    assert [s for s in sorted(scopes) if f"annotate.scope.{s}" not in load("en")] == []


def test_every_problem_of_a_pulled_session_has_a_text():
    """The problems of a diff (``sync/diff.py``) are shown by ``problem.<code>``, not by their message."""

    for lang in ("en", "pt"):
        messages = load(lang)
        assert [c for c in sorted(diff.PROBLEM_MESSAGES) if f"problem.{c}" not in messages] == [], lang


DOCS_DIR = Path(__file__).resolve().parents[3] / "docs"


def test_fold_is_not_translated_in_portuguese():
    """#536: the term "fold" stays in English in Portuguese; "dobra(s)" must not come back."""
    texts = [f"pt.json {key}: {value}" for key, value in load("pt").items()]
    texts += [
        f"{path.name}: {line}"
        for path in DOCS_DIR.glob("*.pt-BR.md")
        for line in path.read_text("utf-8").splitlines()
    ]
    assert not [text for text in texts if re.search(r"\bdobras?\b", text, re.IGNORECASE)]


def test_no_text_names_label_studio_any_more():
    """Label Studio support was removed; the list of accepted formats still named "Label Studio JSON"."""
    assert not [k for lang in ("pt", "en") for k, v in load(lang).items() if "label studio" in v.lower()]


def test_help_texts_state_what_the_code_does():
    """Issue #545: split, transfer/finetune, rotation and mAP texts follow the code and the dataset guide."""
    for lang in ("en", "pt"):
        texts = load(lang)
        assert "backbone" in texts["tr.start_transfer_help"].lower()
        assert "only the last layer" not in texts["tr.start_transfer_help"]
        assert "só a última camada" not in texts["tr.start_transfer_help"]
        assert "every layer" not in texts["tr.start_finetune_help"]
        assert "todas as camadas" not in texts["tr.start_finetune_help"]
        assert "50-95" in texts["md.public_stats"]
        assert "accuracy" not in texts["md.public_stats"].lower()
        assert "precisão" not in texts["md.public_stats"].lower()
        assert "variedade" not in texts["ds.videos_help"] and "variety" not in texts["ds.videos_help"]
    assert "enclosing box" in load("en")["tr.augh.rotation_boxes"]
    assert "envolvente" in load("pt")["tr.augh.rotation_boxes"]


def test_deleting_a_dataset_version_uses_one_verb_in_portuguese():
    """#548, #3848: the version is "apagada" in every text of its deletion, as are projects and models."""
    texts = load("pt")
    keys = [k for k in texts if k.startswith("ds.delete") or k == "error.dataset_used_by_runs"]
    assert keys and not [k for k in keys if "xclu" in texts[k].lower()]


def test_unlabeled_count_says_it_counts_what_the_file_leaves_out():
    """#1627: the number is what the file leaves without a label, not the project's unannotated images."""
    assert "arquivo" in load("pt")["ann.unlabeled"].lower()
    assert "file" in load("en")["ann.unlabeled"].lower()


def test_open_keypoints_help_does_not_quote_the_button_of_the_fiftyone_plugin():
    """#2158: the plugin button follows the server language, so the interface text must not quote it."""
    assert "Editar no ActiveLabel" not in load("en")["open.fo_keypoints"]
    assert "Edit in ActiveLabel" not in load("pt")["open.fo_keypoints"]


def test_label_check_intro_is_not_about_the_class_of_an_image_only():
    """#2156: one text serves every project type: the label is not only the class of an image."""
    for lang, text in (("en", load("en")["lc.intro"]), ("pt", load("pt")["lc.intro"])):
        assert "class of each image" not in text and "classe de cada imagem" not in text, lang


def test_one_key_help_does_not_list_keys_that_depend_on_the_project_type():
    """#2157: the paragraph is shared by every project type, so it names no tool key (L, V, B)."""
    for lang in ("en", "pt"):
        assert "L, V, B" not in load(lang)["hotkeys.one_key_help"], lang


def test_the_help_address_of_the_error_texts_is_one_value_in_python_and_in_the_script():
    """#3852: "Help: {help}" is filled with the guide address, which is written once on each side."""
    assert i18n.translate("error.path_too_long", "en").endswith(i18n.HELP_URL)
    assert i18n.translate("error.path_too_long", "pt", help="X").endswith("Ajuda: X")
    script = js_source()
    assert f"HELP_URL = '{i18n.HELP_URL}'" in script
    assert not [k for k, v in load("en").items() if "https://github.com" in v and k.startswith("error.")]
