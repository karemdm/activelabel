"""Filters and facets of the image list (#901)."""

import pytest

from activelabel.core.errors import CodedError
from activelabel.images import filters
from activelabel.images.filters import (
    Facts,
    FilterError,
    ImageFilter,
    count_bucket,
    facets,
    facts_for,
    facts_of,
    keeps,
    parse,
    size_of,
    split_list,
)
from activelabel.labels.model import AnnotationSet, Label
from activelabel.labels.tasks import Task


def box(name, side):
    """A square box whose area is ``side**2`` of the image."""
    return Label(name, bbox=[0.0, 0.0, side, side])


def boxed(*pairs, objects=None):
    """The facts of an image with these ``(class, size)`` boxes."""
    return Facts(
        len(pairs) if objects is None else objects,
        frozenset(c for c, _ in pairs),
        frozenset(s for _, s in pairs),
        boxes=frozenset(pairs),
    )


@pytest.mark.parametrize(
    ("args", "code"),
    [
        (("maybe",), "image_filter_annotated"),
        (("", "", None, None, "huge"), "image_filter_size"),
        (("", "", 4, 2), "image_filter_range"),
    ],
)
def test_parse_refuses_unknown_values_with_a_code(args, code):
    with pytest.raises(FilterError) as caught:
        parse(*args)
    assert isinstance(caught.value, CodedError) and caught.value.code == code


def test_parse_reads_lists():
    flt = parse("yes", " cat, dog ,,", 1, 3, "tiny,large")
    assert flt == ImageFilter(
        frozenset({"yes"}), frozenset({"cat", "dog"}), 1, 3, frozenset({"tiny", "large"})
    )
    assert flt.active and not parse().active
    assert split_list("") == frozenset()


def test_sizes_follow_the_area_buckets_of_the_distributions():
    assert [size_of(box("a", s)) for s in (0.05, 0.2, 0.4, 0.6)] == ["tiny", "small", "medium", "large"]
    assert size_of(Label("a")) is None


def test_facts_of_each_task():
    labels = [box("cat", 0.05), box("dog", 0.6), box("cat", 0.6)]
    expected = boxed(("cat", "tiny"), ("dog", "large"), ("cat", "large"))
    assert facts_of(labels, Task.DETECTION) == expected
    assert facts_of([Label("cat"), Label("dog")], Task.CLASSIFICATION) == Facts(1, frozenset({"cat"}))
    assert facts_of([Label("t", value=1.0)], Task.REGRESSION) == Facts(1)
    assert facts_of(None, None) == Facts()


def test_groups_are_and_values_inside_a_group_are_or():
    cat = boxed(("cat", "tiny"))
    both = boxed(("cat", "large"), ("dog", "large"), objects=4)
    empty = Facts()
    flt = ImageFilter(classes=frozenset({"dog", "bird"}))
    assert [keeps(flt, f) for f in (cat, both, empty)] == [False, True, False]
    flt = ImageFilter(classes=frozenset({"cat"}), size=frozenset({"tiny", "medium"}))
    assert [keeps(flt, f) for f in (cat, both, empty)] == [True, False, False]
    flt = ImageFilter(annotated=frozenset({"no"}))
    assert [keeps(flt, f) for f in (cat, both, empty)] == [False, False, True]
    flt = ImageFilter(objects_min=2, objects_max=4)
    assert [keeps(flt, f) for f in (cat, both, empty)] == [False, True, False]
    assert not keeps(ImageFilter(objects_max=0), empty)  # not annotated yet is not "no objects" (#1680)
    assert keeps(ImageFilter(objects_max=0), Facts(reviewed=True))
    assert keeps(ImageFilter(classes=frozenset({"x"})), cat, skip="classes")


def test_count_buckets():
    assert [count_bucket(n) for n in (0, 1, 3, 10, 11, 500)] == ["0", "1", "2-3", "4-10", "11+", "11+"]


def test_each_facet_counts_the_images_the_other_groups_keep():
    facts = {
        "a": boxed(("cat", "tiny")),
        "b": boxed(("cat", "large"), ("dog", "large")),
        "c": boxed(("dog", "large")),
        "d": Facts(),
    }
    flt = ImageFilter(classes=frozenset({"cat"}), size=frozenset({"large"}))
    found = facets(flt, facts, ["a", "b", "c", "d", "unknown"], ["cat", "dog", "bird"])
    # classes: among the images with a large box (b, c); size: among the images with a cat (a, b)
    assert found["classes"] == {"cat": 1, "dog": 2, "bird": 0}
    assert found["size"] == {"tiny": 1, "small": 0, "medium": 0, "large": 1}
    # annotated and objects: among the images with a cat and a large box (b only)
    assert found["annotated"] == {"yes": 1, "progress": 0, "no": 0, "pre": 0}
    assert found["objects"] == {"0": 0, "1": 0, "2-3": 1, "4-10": 0, "11+": 0}
    plain = facets(ImageFilter(), facts, facts)
    assert plain["annotated"] == {"yes": 3, "progress": 0, "no": 1, "pre": 0}
    assert plain["classes"] == {"cat": 2, "dog": 2}


def test_facts_are_worked_out_once_per_version_of_the_labels(monkeypatch):
    """#1009: the facts of an image are kept while the shared annotation set is the same object."""
    labels = {"a": [Label("cat", bbox=[0, 0, 0.9, 0.9])], "b": []}
    current = AnnotationSet(Task.DETECTION, ["cat"], labels, {})
    calls = []
    real = filters.facts_of
    monkeypatch.setattr(filters, "facts_of", lambda found, task: calls.append(1) or real(found, task))
    first = facts_for(current, ["a", "b", "c"])
    assert first["a"] == boxed(("cat", "large")) and first["c"] == Facts()
    assert facts_for(current, ["a", "b"]) == {"a": first["a"], "b": first["b"]}
    assert len(calls) == 3  # the second page reads the memo
    edited = AnnotationSet(Task.DETECTION, ["cat"], {"a": []}, {})  # the file changed: a new shared set
    assert facts_for(edited, ["a"]) == {"a": Facts(reviewed=True)}
    assert len(calls) == 4
    assert facts_for(None, ["a"]) == {"a": Facts()}


def test_a_save_of_one_image_works_out_the_facts_of_that_image_only(monkeypatch):
    """#3646: a new set that keeps the other lists (a save of one image) keeps their facts."""
    kept = [Label("cat", bbox=[0, 0, 0.9, 0.9])]
    first = AnnotationSet(Task.DETECTION, ["cat"], {"a": kept, "b": []}, {})
    other = AnnotationSet(Task.DETECTION, ["cat"], {"a": [Label("cat", bbox=[0, 0, 0.01, 0.01])]}, {})
    calls = []
    real = filters.facts_of
    monkeypatch.setattr(filters, "facts_of", lambda found, task: calls.append(found) or real(found, task))
    before = facts_for(first, ["a", "b", "c"])
    facts_for(other, ["a"])  # another project, seen later: its lists are not shared
    saved = AnnotationSet(Task.DETECTION, ["cat"], {"a": kept, "b": [Label("cat")]}, {})
    calls.clear()
    after = facts_for(saved, ["a", "b", "c"])
    assert calls == [saved.images["b"]]  # only the list that changed
    assert after["a"] is before["a"] and after["c"] == Facts()
    assert after["b"] == Facts(1, frozenset({"cat"}), frozenset())
    other_task = AnnotationSet(Task.CLASSIFICATION, ["cat"], {"a": kept}, {})
    calls.clear()
    facts_for(other_task, ["a"])
    assert calls == [kept]  # the task changes the facts: nothing is carried


def test_facets_skip_an_image_that_two_groups_leave_out():
    facts = {
        "a": boxed(("dog", "tiny")),
        "b": Facts(1, frozenset({"cat"}), frozenset()),
    }
    flt = ImageFilter(classes=frozenset({"cat"}), size=frozenset({"large"}))
    found = facets(flt, facts, ["a", "b"], ["cat", "dog"])
    assert found["classes"] == {"cat": 0, "dog": 0}  # a has no large box, b has no box at all
    assert found["size"] == {
        "tiny": 0,
        "small": 0,
        "medium": 0,
        "large": 0,
    }  # only b has a cat, without a box
    assert found["annotated"] == {"yes": 0, "progress": 0, "no": 0, "pre": 0}


def test_no_objects_counts_only_the_images_confirmed_empty():
    """#1680: not annotated is in no bucket of objects per image; confirmed empty is in "0"."""
    current = AnnotationSet(Task.DETECTION, ["cat"], {"a": [box("cat", 0.2)], "b": []}, {})
    facts = facts_for(current, ["a", "b", "c"])  # c is not in the annotations
    assert facts["b"].reviewed and not facts["c"].reviewed
    found = facets(ImageFilter(), facts, ["a", "b", "c"], ["cat"])
    assert found["objects"] == {"0": 1, "1": 1, "2-3": 0, "4-10": 0, "11+": 0}
    assert found["annotated"] == {"yes": 2, "progress": 0, "no": 1, "pre": 0}  # empty is annotated (#2720)
    assert [keeps(ImageFilter(objects_min=0, objects_max=0), facts[i]) for i in "abc"] == [False, True, False]
    assert facts_of(None, Task.DETECTION) == Facts()


def test_an_image_with_suggestions_is_pre_annotated_not_annotated():
    """#1806: the facets said "Annotated 50 / Not annotated 0" while 9 images only had suggestions."""
    suggested = Label("a", bbox=[0.0, 0.0, 0.5, 0.5], score=0.9, model="m1")
    pre, half = (
        facts_of([suggested, suggested], Task.DETECTION),
        facts_of([box("a", 0.5), suggested], Task.DETECTION),
    )
    assert (pre, half) == (Facts(pending=2), Facts(pending=1))  # no objects, classes nor sizes
    assert pre.status == "pre" and facts_of([box("a", 0.5)], Task.DETECTION).status == "yes"
    every = {"p": pre, "y": facts_of([box("a", 0.5)], Task.DETECTION), "n": facts_of(None, Task.DETECTION)}
    assert facets(ImageFilter(), every, list(every))["annotated"] == {
        "yes": 1,
        "progress": 0,
        "no": 1,
        "pre": 1,
    }
    assert [i for i, f in every.items() if keeps(parse(annotated="pre"), f)] == ["p"]
    assert [i for i, f in every.items() if keeps(parse(annotated="yes"), f)] == ["y"]


def test_an_image_in_progress_is_neither_annotated_nor_not_annotated():
    """#3671: an image with shapes not marked complete counted as "Annotated" outside the annotator."""
    drawn = facts_of([box("a", 0.5)], Task.DETECTION)
    every = filters.with_drawing(
        {"d": drawn, "y": drawn, "n": facts_of(None, Task.DETECTION)}, ["d", "missing"]
    )
    assert every["d"].status == "progress" and every["y"].status == "yes" and drawn.status == "yes"
    assert "missing" not in every  # an id without facts is not added
    assert facets(ImageFilter(), every, list(every))["annotated"] == {
        "yes": 1,
        "progress": 1,
        "no": 1,
        "pre": 0,
    }
    assert [i for i, f in every.items() if keeps(parse(annotated="progress"), f)] == ["d"]
    assert [i for i, f in every.items() if keeps(parse(annotated="yes"), f)] == ["y"]


def test_several_states_keep_an_image_in_any_of_them():
    every = {
        "y": Facts(objects=1),
        "p": Facts(objects=1, drawing=True),
        "n": Facts(),
        "s": Facts(pending=1),
    }
    flt = parse(annotated="yes,progress")
    assert flt.annotated == frozenset({"yes", "progress"})
    assert [i for i, f in every.items() if keeps(flt, f)] == ["y", "p"]
    with pytest.raises(FilterError):
        parse(annotated="yes,done")


def test_the_tags_filter_keeps_an_image_with_any_of_the_tags_and_counts_them_as_a_facet():
    flt = parse(tags="night, check")
    assert flt.tags == frozenset({"night", "check"}) and flt.active
    facts = filters.with_tags(
        {"a": Facts(), "b": Facts(objects=1, classes=frozenset({"cat"})), "c": Facts()},
        {"a": ["night"], "b": ["check", "night"]},
    )
    assert facts["a"].tags == {"night"} and facts["c"].tags == frozenset()
    assert [i for i, f in facts.items() if keeps(flt, f)] == ["a", "b"]
    assert not keeps(parse(tags="other"), facts["a"])
    assert keeps(parse(tags="other"), facts["a"], skip="tags")  # the facet of the group leaves it aside
    # the counts of the tags are among the images the other groups keep, the tags themselves left aside
    found = facets(parse(classes="cat", tags="night"), facts, ["a", "b", "c"])
    assert found["tags"] == {"check": 1, "night": 1}
    assert facets(ImageFilter(), facts, ["a", "b", "c"])["tags"] == {"night": 2, "check": 1}
    assert facets(ImageFilter(), {}, [])["tags"] == {}


def test_a_class_and_a_size_must_be_on_the_same_box():
    """#3133: car + small keeps the images with a small car, not a car and a small person."""
    facts = {
        "small_person": boxed(("car", "tiny"), ("person", "small")),
        "small_car": boxed(("car", "small"), ("person", "large")),
        "medium_car": boxed(("car", "medium")),
        "person": boxed(("person", "small")),
    }
    car_small = ImageFilter(classes=frozenset({"car"}), size=frozenset({"small"}))
    assert [i for i, f in facts.items() if keeps(car_small, f)] == ["small_car"]
    assert keeps(car_small, facts["small_person"], skip="size")  # the size facet still counts it
    assert keeps(car_small, facts["small_person"], skip="classes")
    found = facets(car_small, facts, facts, ["car", "person"])
    # size: the sizes of the cars among the images with a car; classes: the classes of the small boxes
    assert found["size"] == {"tiny": 1, "small": 1, "medium": 1, "large": 0}
    assert found["classes"] == {"car": 1, "person": 2}
    assert found["annotated"] == {"yes": 1, "progress": 0, "no": 0, "pre": 0}  # small_car only
    car = facets(ImageFilter(classes=frozenset({"car"})), facts, facts, ["car", "person"])
    assert car["size"] == {"tiny": 1, "small": 1, "medium": 1, "large": 0}
    anything = facets(ImageFilter(size=frozenset({"small"})), facts, facts, ["car", "person"])
    assert anything["size"] == {"tiny": 1, "small": 3, "medium": 1, "large": 1}  # no class: every box
    assert keeps(ImageFilter(size=frozenset({"small"})), facts["small_person"])


def test_with_tags_keeps_the_facts_of_images_without_tags():
    """#3140: only the tagged images get new facts; a stale tag is cleared; the input is not changed."""
    plain, stale = Facts(1), Facts(2, tags=frozenset({"old"}))
    facts = {"a": plain, "b": Facts(3), "c": stale}
    out = filters.with_tags(facts, {"b": ["night"], "x": ["lost"], "a": []})
    assert out["a"] is plain and out["b"].tags == frozenset({"night"}) and out["c"].tags == frozenset()
    assert set(out) == {"a", "b", "c"} and facts["c"] is stale
