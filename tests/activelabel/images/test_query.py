import numpy as np
import pytest

from activelabel.core.errors import CodedError
from activelabel.images import curation_record, filters, query
from activelabel.images import similarity_index as similarity
from activelabel.images.manifest import ImageRecord, Manifest
from activelabel.labels.geometry_checks import Limits
from activelabel.labels.geometry_ignores import set_ignored, shape_of
from activelabel.labels.model import AnnotationSet, Label
from activelabel.labels.tasks import Task


def _record(name: str, **fields) -> ImageRecord:
    fields.setdefault("added", "")
    return ImageRecord(id=name, name=name, file=f"{name}.jpg", width=1, height=1, size_bytes=1, **fields)


def test_flagged_keeps_a_status_a_flag_and_the_order_of_the_ids():
    records = [_record("a", issues=["blurry"]), _record("b", status="excluded"), _record("c")]
    assert [r.id for r in query.flagged(records, "active", "", None)] == ["a", "c"]
    assert [r.id for r in query.flagged(records, "all", "any", None)] == ["a"]
    assert [r.id for r in query.flagged(records, "all", "", "c,a")] == ["c", "a"]


def test_flagged_keeps_no_image_for_an_empty_list_of_ids():
    """An empty list is no image, not the whole project (#4530)."""
    records = [_record("a"), _record("b")]
    assert query.flagged(records, "all", "", "") == []
    assert [r.id for r in query.flagged(records, "all", "", None)] == ["a", "b"]


def test_any_skips_the_images_with_only_informative_checks():
    """Grayscale, small and odd aspect describe an image; they are not problems (#1735)."""
    records = [_record("gray", issues=["grayscale", "small"]), _record("dark", issues=["grayscale", "dark"])]
    assert [r.id for r in query.flagged(records, "all", "any", None)] == ["dark"]
    assert [r.id for r in query.flagged(records, "all", "grayscale", None)] == ["gray", "dark"]


def test_named_ignores_case_and_keeps_all_without_a_text():
    records = [_record("Cat"), _record("dog")]
    assert [r.id for r in query.named(records, " CAT ")] == ["Cat"]
    assert query.named(records, " ") == records


def test_among_keeps_the_order_of_the_members_or_of_the_records():
    records = [_record("a"), _record("b"), _record("c")]
    assert [r.id for r in query.among(records, ["c", "a", "x"])] == ["c", "a"]
    assert [r.id for r in query.among(records, ["c", "a"], reorder=False)] == ["a", "c"]


def test_similar_needs_a_similarity_map(tmp_path):
    with pytest.raises(CodedError) as error:
        query.similar(tmp_path, "a", 3)
    assert error.value.code == "similarity_map_needed"


def test_a_card_counts_reviewed_labels_and_suggestions_apart(tmp_path):
    """#1806: a card said "100 annotations" for an image with 100 suggestions waiting for review."""
    suggested = Label("a", bbox=[0, 0, 1, 1], score=0.9, model="m1")
    labels = {"half": [Label("a", bbox=[0, 0, 1, 1]), suggested, suggested], "pre": [suggested]}
    annotations = AnnotationSet(Task.DETECTION, ["a"], labels, {})
    page = [_record("half"), _record("pre"), _record("none")]
    items = query.page_items(tmp_path, Manifest(tmp_path).names, page, annotations, query.Ranks({}, {}), {})
    assert [(i["labels"], i["suggestions"], i["classes"]) for i in items] == [
        (1, 2, ["a"]),
        (0, 1, []),
        (0, 0, []),
    ]


def test_4079_a_card_of_a_project_of_shapes_counts_its_geometry_issues(tmp_path):
    """The chip Geometry issues of the annotator counts what the strip of each image lists."""
    tiny = Label("a", bbox=[0, 0, 0.001, 0.001])
    labels = {
        "tiny": [tiny, Label("a", bbox=[0.2, 0.2, 0.5, 0.5])],
        "fine": [Label("a", bbox=[0, 0, 0.5, 0.5])],
    }
    annotations = AnnotationSet(Task.DETECTION, ["a"], labels, {})
    page = [_record("tiny"), _record("fine"), _record("none")]
    names = Manifest(tmp_path).names
    items = query.page_items(tmp_path, names, page, annotations, query.Ranks({}, {}), {}, Limits())
    assert [i["geometry"] for i in items] == [1, 0, 0]
    looser = query.page_items(tmp_path, names, page, annotations, query.Ranks({}, {}), {}, Limits(min_area=0))
    assert looser[0]["geometry"] == 0, "the limits of the project decide"
    assert "geometry" not in query.page_items(tmp_path, names, page, annotations, query.Ranks({}, {}), {})[0]
    set_ignored(tmp_path, "tiny", "tiny", shape_of(tiny), True)
    ignoring = query.page_items(tmp_path, names, page, annotations, query.Ranks({}, {}), {}, Limits())
    assert ignoring[0]["geometry"] == 0, "a finding ignored on the strip does not count"
    assert [e["kind"] for e in ignoring[0]["geometry_ignored"]] == ["tiny"]


def test_sort_by_date_added_goes_both_ways():
    """The sorts "Oldest first" and "Newest first" are the two directions of the same column."""
    old, new = _record("old"), _record("new")
    old.added, new.added = "2026-01-01", "2026-02-01"
    assert [r.id for r in query.sort_records([new, old], "added", {}, {})] == ["old", "new"]
    assert [r.id for r in query.sort_records([old, new], "added_desc", {}, {})] == ["new", "old"]


def test_a_card_kept_in_curation_lists_its_kept_problems_apart(tmp_path):
    """#2939: an image kept as it is still showed "Blurry" on its card, as if it were still a problem."""
    curation_record.save_reviewed(tmp_path, {"kept": ["blurry"]})
    page = [_record("kept", issues=["blurry", "dark"]), _record("other", issues=["blurry"])]
    items = query.page_items(tmp_path, Manifest(tmp_path).names, page, None, query.Ranks({}, {}), {})
    assert [(i["issues"], i.get("kept")) for i in items] == [(["dark"], ["blurry"]), (["blurry"], None)]


def test_the_kept_filter_lists_the_images_kept_with_a_problem(tmp_path):
    """#2939: the images kept as they are can be listed again, to count them as problems once more."""
    reviewed = {"kept": ["blurry"], "fixed": ["dark"]}
    records = [
        _record("kept", issues=["blurry"]),
        _record("fixed", issues=[]),
        _record("other", issues=["blurry"]),
    ]
    assert [r.id for r in query.flagged(records, "all", query.KEPT, None, reviewed)] == ["kept"]
    assert [r.id for r in query.flagged(records, "all", "any", None, reviewed)] == ["other"]


def _facts(objects: int) -> filters.Facts:
    return filters.Facts(objects)


def test_sort_records_orders_by_name_date_objects_and_uniqueness():
    one, two, three = _record("b", added="2"), _record("A", added="1"), _record("c", added="3")
    records = [one, two, three]
    scores = {"b": 0.2, "A": 0.9}
    facts = {"b": _facts(1), "A": _facts(0), "c": _facts(5)}
    assert [r.id for r in query.sort_records(records, "name", scores, facts)] == ["A", "b", "c"]
    assert [r.id for r in query.sort_records(records, "added", scores, facts)] == ["A", "b", "c"]
    assert [r.id for r in query.sort_records(records, "added_desc", scores, facts)] == ["c", "b", "A"]
    assert [r.id for r in query.sort_records(records, "objects", scores, facts)] == ["c", "b", "A"]
    assert [r.id for r in query.sort_records(records, "uniqueness_desc", scores, facts)] == ["A", "b", "c"]
    assert [r.id for r in query.sort_records(records, "uniqueness_asc", scores, facts)] == ["b", "A", "c"]


def test_similar_gives_the_image_first_and_refuses_one_off_the_map(tmp_path, monkeypatch):
    vectors = np.array([[1.0, 0.0], [0.9, 0.1], [0.0, 1.0]])
    saved = (["a", "b", "c"], vectors, "m")
    monkeypatch.setattr(similarity.SimilarityStore, "load_map_vectors", lambda self: saved)
    near = query.similar(tmp_path, "a", 1)
    assert list(near) == ["a", "b"] and near["a"] == 0.0 and 0 < near["b"] < 0.1
    with pytest.raises(CodedError) as off:
        query.similar(tmp_path, "zzz", 1)
    assert off.value.code == "image_not_on_map"


def test_an_item_carries_the_values_ranks_tags_duplicate_and_task_of_its_image(tmp_path):
    manifest = Manifest(tmp_path)
    records = [_record("a", issues=["near_duplicate"]), _record("b", issues=["blurry"])]
    manifest.add(records)
    curation_record.save_duplicate_of(tmp_path, {"a": "b"})
    curation_record.save_reviewed(tmp_path, {"b": ["blurry"]})
    labels = {"a": [Label("age", value=30.0), Label("age", value=31.0, model="m1")]}
    annotations = AnnotationSet(Task.REGRESSION, ["age"], labels, {})
    ranks = query.Ranks(
        {"a": 0.5},
        {"a": {"label": "cat"}},
        distance={"a": 0.1},
        text_score={"a": 0.7},
        tags={"a": ["t"]},
    )
    items = query.page_items(
        tmp_path, manifest.names, records, annotations, ranks, {"a": {"id": 1, "name": "T"}}
    )
    first, second = items
    assert first["values"] == {"age": 30.0} and first["suggested"]["age"]["model"] == "m1"
    assert first["revision"] and first["duplicate_of"] == "b" and first["duplicate_of_name"] == "b"
    assert (first["uniqueness"], first["distance"], first["text_score"]) == (0.5, 0.1, 0.7)
    assert first["tags"] == ["t"] and first["zero_shot"] == {"label": "cat"} and first["task"]["id"] == 1
    assert second["issues"] == [] and second["kept"] == ["blurry"] and "classes" not in second
