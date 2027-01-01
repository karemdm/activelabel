"""One verb for a removal on every screen, and a toast that says where the restore is (#1637)."""

from __future__ import annotations

from activelabel.i18n import messages

REMOVAL_KEYS = (
    "ds.delete",
    "ds.delete_title",
    "ds.deleted",
    "ds.delete_used_confirm",
    "groups.delete",
    "groups.deleted",
    "ps.danger_button",
    "shapes.key_delete",
)


def test_removal_in_portuguese_says_apagar_never_excluir() -> None:
    """Models, runs, versions, groups and projects say "Apagar", like the CL (#3848)."""
    pt = messages("pt")
    for key in REMOVAL_KEYS:
        assert "xclu" not in pt[key], key
        assert "pagar" in pt[key] or "pagad" in pt[key] or "Apag" in pt[key], key


def test_a_project_goes_to_the_trash_in_every_word_of_its_removal() -> None:
    """The project menu, the text of the Danger zone and the dialog say the project goes to the Trash (#3953).

    The button of the Danger zone says "Delete project…", as in the Continuous Learning (#4066); what it
    does is said by the text beside it and by its dialog.
    """
    expected = {"pt": "Lixeira", "en": "Trash"}
    for lang, word in expected.items():
        texts = messages(lang)
        for key in (
            "projects.delete",
            "project.danger_text",
            "delete.title",
            "delete.confirm",
        ):
            assert word.lower() in texts[key].lower(), (lang, key)
        assert texts["projects.delete"].startswith(("Mover", "Move"))


def test_job_name_of_a_training_is_the_one_of_the_activity_filter() -> None:
    """The job in the popover and the filter of the Activity page call a run the same."""
    pt = messages("pt")
    assert pt["job.kind.training"] == pt["activity.type_training"]


def test_toast_of_the_gallery_names_the_step_that_restores() -> None:
    """The Excluded tab is in Curation: the gallery's and Explore's toast say so, in both languages."""
    for lang, step in (("pt", "Curadoria"), ("en", "Curation")):
        texts = messages(lang)
        for suffix in ("one", "other"):
            assert step in texts[f"cur.excluded_here_n_{suffix}"]


def test_outdated_notes_do_not_promise_new_images() -> None:
    """Images that left the project also make the map outdated: the note does not talk about new ones."""
    for lang in ("pt", "en"):
        texts = messages(lang)
        for key in ("sim.outdated", "uniq.outdated"):
            assert "novas" not in texts[key] and "new ones" not in texts[key]


def test_leaving_the_dataset_is_ignorar_and_deleting_is_apagar() -> None:
    """In pt "Apagar" only deletes; taking an image out of the dataset is "Ignorar" (#2626)."""
    pt = messages("pt")
    for key in ("lightbox.exclude", "cur.exclude", "bulk.confirm_one", "mgal.exclude", "scopeact.exclude"):
        assert "Ignorar" in pt[key] and "xclu" not in pt[key], key
    assert "Ignoradas" in pt["cur.tab_excluded"]


def test_deleting_says_delete_in_both_languages_and_trash_is_capitalised_only_as_a_screen() -> None:
    """Apagar/Delete destroys in pt and en; "Delete for good"; "lixeira"/"trash" in lower case (#4037)."""
    pt, en = messages("pt"), messages("en")
    assert en["classes.remove"] == "Delete class {name}" and pt["classes.remove"] == "Apagar a classe {name}"
    assert "Este apagamento não pode ser desfeito" in pt["error.confirm_required"]
    for key, text in en.items():
        assert "Delete permanently" not in text and "Move to Trash" not in text, key
    for key in (
        "trash.delete_text",
        "trash.bulk_delete_text",
        "ds.delete_text",
        "tr.delete_text",
        "md.delete_text",
    ):
        assert "removed" not in en[key], key
    for key in ("projects.delete", "delete.confirm"):
        assert pt[key] == "Mover para a lixeira" and en[key] == "Move to trash", key
    for key in ("settings.nav_trash", "trash.title", "trash.open"):
        assert "Lixeira" in pt[key] and "Trash" in en[key], key
