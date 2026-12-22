"""Tests of the pieces of the paged project list (``activelabel.web.core.project_list``; #1956)."""

from activelabel.web.core import project_list as pl


def base(project_id, name, task="detection", **more):
    return {
        "id": project_id,
        "name": name,
        "task": task,
        "description": "",
        "created": "",
        "updated": "",
        **more,
    }


def test_folded_drops_accents_and_case():
    assert pl.folded("  Inspeção São João ") == "inspecao sao joao"
    assert pl.folded(None) == ""


def test_matches_needs_every_word_and_the_type():
    gato = base(7, "Gatos", description="Colmeia", task="classification")
    assert pl.matches(gato, "gat colmeia", "")
    assert pl.matches(gato, "#7", "classification")
    assert pl.matches(gato, "classification", "")  # the type is searched too
    assert not pl.matches(gato, "gat cao", "")
    assert not pl.matches(gato, "", "detection")


def test_names_sort_naturally_and_ties_follow_the_direction_by_id():
    bases = [base(1, "P 10"), base(2, "P 2"), base(3, "p 1")]
    assert [b["id"] for b in pl.ordered(bases, "name", False, lambda _b: 0)] == [3, 2, 1]
    same = [base(5, "x", updated="t"), base(4, "y", updated="t")]
    assert [b["id"] for b in pl.ordered(same, "updated", True, lambda _b: 0)] == [
        5,
        4,
    ]  # the same moment, newest first: the larger id first (#2057)
    assert [b["id"] for b in pl.ordered(same, "updated", False, lambda _b: 0)] == [4, 5]


def test_counts_order_by_the_number_given():
    bases = [base(1, "a"), base(2, "b"), base(3, "c")]
    size = {1: 5, 2: 50, 3: 1}
    assert [b["id"] for b in pl.ordered(bases, "images", True, lambda b: size[b["id"]])] == [2, 1, 3]


def test_trimmed_keeps_the_first_classes_their_colours_and_the_total():
    names = [f"c{i}" for i in range(30)]
    item = pl.trimmed({"id": 1, "classes": names, "class_colors": {"c0": "#111", "c29": "#999"}})
    assert item["classes"] == names[: pl.CLASSES_SHOWN] and item["class_count"] == 30
    assert item["class_colors"] == {"c0": "#111"}  # the colour of a class that is not listed goes with it
    assert pl.trimmed({"id": 2})["class_count"] == 0
