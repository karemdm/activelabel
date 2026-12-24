"""One verb for a removal on every screen, and a toast that says where the restore is (#1637)."""

from __future__ import annotations

from activelabel.i18n import messages

REMOVAL_KEYS = (
    "projects.delete",
    "project.danger_text",
    "ds.delete",
    "ds.delete_title",
    "ds.deleted",
    "ds.delete_used_confirm",
    "groups.delete",
    "groups.delete_more",
    "groups.delete_title",
    "groups.deleted",
    "ps.delete",
    "ps.nav_delete",
    "shapes.key_delete",
)


def test_removal_in_portuguese_says_excluir_never_apagar() -> None:
    """Models, runs, versions, groups and projects say "Excluir"; "Apagar" is for the permanent one."""
    pt = messages("pt")
    for key in REMOVAL_KEYS:
        assert "pagar" not in pt[key] and "pagad" not in pt[key], key
        assert "xclu" in pt[key], key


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


def test_leaving_the_dataset_is_ignorar_and_deleting_is_excluir() -> None:
    """In pt "Excluir" only deletes; taking an image out of the dataset is "Ignorar" (#2626)."""
    pt = messages("pt")
    for key in ("lightbox.exclude", "cur.exclude", "bulk.confirm_one", "mgal.exclude", "scopeact.exclude"):
        assert "Ignorar" in pt[key] and "xclu" not in pt[key], key
    assert "Ignoradas" in pt["cur.tab_excluded"]
