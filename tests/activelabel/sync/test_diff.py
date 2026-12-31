import json

import pytest
from ann_helpers import make_project

from activelabel.annotations.links import label_hash
from activelabel.images.tags import load_tags, set_tags
from activelabel.labels.history import label_key
from activelabel.labels.model import AnnotationSet, Label, load_annotations, save_annotations
from activelabel.labels.tasks import Task
from activelabel.sync import diff as d
from activelabel.sync.contract import Pulled


def box(name, x=0.1, y=0.1, w=0.4, h=0.4):
    return Label(name, bbox=[x, y, w, h])


@pytest.fixture
def proj(tmp_path):
    store, project, manifest = make_project(tmp_path, ["a.png", "b.png"], classes=["cat", "dog"])
    ids = [r.id for r in manifest.all()]
    folder = store.dir(project.id)
    old = {ids[0]: [box("cat"), box("dog", 0.6, 0.6, 0.2, 0.2)]}
    save_annotations(folder, AnnotationSet(Task.DETECTION, ["cat", "dog"], old, {}))
    return store, project, manifest, ids, folder


def test_added_removed(proj):
    _, project, _, ids, folder = proj
    new = {
        ids[0]: [box("cat", 0.1, 0.1, 0.4, 0.4), box("cat", 0.0, 0.8, 0.1, 0.1)],  # dog removed, one added
        ids[1]: [],
    }
    r = d.diff(folder, ids, new, project)
    assert (r["images_changed"], r["added"], r["removed"], r["edited"]) == (1, 1, 1, 0)
    assert r["per_class"] == {
        "cat": {"added": 1, "removed": 0, "edited": 0, "accepted": 0},
        "dog": {"added": 0, "removed": 1, "edited": 0, "accepted": 0},
    }
    assert r["examples"][0]["image_id"] == ids[0] and r["problems"] == []


def test_moved_box_is_edited_small_tolerance_is_not(proj):
    _, project, _, ids, folder = proj
    keep_dog = box("dog", 0.6, 0.6, 0.2, 0.2)
    same = d.diff(folder, ids, {ids[0]: [box("cat", 0.102), keep_dog], ids[1]: []}, project)
    assert same["images_changed"] == 0
    moved = d.diff(folder, ids, {ids[0]: [box("cat", 0.15, 0.1, 0.4, 0.4), keep_dog], ids[1]: []}, project)
    assert moved["edited"] == 1 and moved["added"] == 0 and moved["removed"] == 0


def test_class_change_and_unknown_class(proj):
    _, project, _, ids, folder = proj
    new = {ids[0]: [box("dog"), box("Bird", 0.6, 0.6, 0.2, 0.2)], ids[1]: []}
    r = d.diff(folder, ids, new, project)
    assert r["edited"] == 2  # cat -> dog, and dog -> Bird, each at the same place
    assert r["added"] == 0 and r["removed"] == 0
    assert r["unknown_classes"] == ["Bird"]
    assert [p["code"] for p in r["problems"]] == ["unknown_class"]


def test_case_insensitive_class_matches_project(proj):
    _, project, _, ids, folder = proj
    new = {ids[0]: [box("CAT"), box("dog", 0.6, 0.6, 0.2, 0.2)], ids[1]: []}
    r = d.diff(folder, ids, new, project)
    assert r["images_changed"] == 0 and r["unknown_classes"] == []


def test_missing_image_and_no_geometry(proj):
    _, project, _, ids, folder = proj
    r = d.diff(folder, ids, {ids[0]: [Label("cat")]}, project)
    assert {p["code"] for p in r["problems"]} == {"missing_images", "no_geometry"}
    assert r["removed"] == 2


def test_classification(tmp_path):
    names = ["a", "b", "c", "d"]
    store, project, manifest = make_project(tmp_path, names, task="classification", classes=["x", "y"])
    ids = [r.id for r in manifest.all()]
    folder = store.dir(project.id)
    old = {ids[0]: [Label("x")], ids[1]: [Label("x")]}
    save_annotations(folder, AnnotationSet(Task.CLASSIFICATION, ["x", "y"], old, {}))
    new = {ids[0]: [Label("y")], ids[1]: [], ids[2]: [Label("x")], ids[3]: [Label("x"), Label("y")]}
    r = d.diff(folder, ids, new, project)
    assert (r["added"], r["removed"], r["edited"]) == (2, 1, 1)
    assert [p["code"] for p in r["problems"]] == ["multiple_classes"]


def test_keypoints_and_polygons(tmp_path):
    store, project, manifest = make_project(tmp_path, ["a"], task="keypoints", classes=["p"])
    (image,) = [r.id for r in manifest.all()]
    folder = store.dir(project.id)
    old = Label("p", keypoints=[[0.1, 0.1, 2], [0.5, 0.5, 2]])
    save_annotations(folder, AnnotationSet(Task.KEYPOINTS, ["p"], {image: [old]}, {}))
    same = Label("p", keypoints=[[0.1, 0.1, 1], [0.5, 0.5, 2]])  # hidden vs visible: same
    assert d.diff(folder, [image], {image: [same]}, project)["images_changed"] == 0
    moved = Label("p", keypoints=[[0.15, 0.1, 2], [0.5, 0.5, 2]])
    assert d.diff(folder, [image], {image: [moved]}, project)["edited"] == 1
    hidden = Label("p", keypoints=[[0.1, 0.1, 2], [0.0, 0.0, 0]])
    assert d.diff(folder, [image], {image: [hidden]}, project)["edited"] == 1

    ring = [[0.1, 0.1], [0.5, 0.1], [0.5, 0.5]]
    a = Label("p", polygons=[ring])
    b = Label("p", polygons=[[*ring, [0.1, 0.5]]])
    changes = d.compare_image(Task.SEGMENTATION, [a], [b])
    assert len(changes.edited) == 1


def test_apply(proj):
    store, project, manifest, ids, folder = proj
    new = {ids[0]: [box("cat"), box("Bird", 0.6, 0.6, 0.2, 0.2), Label("dog")], ids[1]: [box("dog")]}
    counts = d.apply(store, project.id, manifest, ids, new)
    assert counts["new_classes"] == ["Bird"] and counts["skipped"] == 1 and counts["images_updated"] == 2
    backups = list(folder.glob("annotations.*.bak.json"))
    assert len(backups) == 1 and counts["backup"] == backups[0].name
    assert len(json.loads(backups[0].read_text())["images"][ids[0]]) == 2  # the old version
    saved = load_annotations(folder)
    assert [x.label for x in saved.images[ids[0]]] == ["cat", "Bird"]
    assert [x.label for x in saved.images[ids[1]]] == ["dog"]
    assert saved.classes == ["cat", "dog", "Bird"]
    assert store.get(project.id).classes == ["cat", "dog", "Bird"]


def test_apply_creates_annotations_when_none(tmp_path):
    store, project, manifest = make_project(tmp_path, ["a"], classes=["cat"])
    (image,) = [r.id for r in manifest.all()]
    counts = d.apply(store, project.id, manifest, [image], {image: [box("cat")]})
    assert counts["backup"] == "" and load_annotations(store.dir(project.id)).task is Task.DETECTION


def test_settle_takes_everything_from_a_tool_that_cannot_tell_what_was_edited():
    pulled = {"a": [box("cat")], "b": []}
    assert d.settle(pulled, {"b": [box("dog")]}) == (pulled, [])


def test_settle_keeps_the_project_labels_of_images_not_edited_in_the_tool():
    sent, now = [box("cat")], [box("dog")]
    hashes = {"a": label_hash(sent), "b": label_hash(sent)}
    pulled = Pulled({"a": [box("cat", 0.3)], "b": sent, "c": []}, {"a"}, hashes)
    labels, conflicts = d.settle(pulled, {"a": sent, "b": now})
    assert labels == {"a": [box("cat", 0.3)], "b": now, "c": []}  # b changed only in the project: kept
    assert conflicts == []


def test_settle_lists_images_edited_on_both_sides(proj):
    _, project, _, ids, folder = proj
    sent = [box("cat", 0.5)]
    pulled = Pulled({ids[0]: [box("cat", 0.7)]}, {ids[0]}, {ids[0]: label_hash(sent)})
    labels, conflicts = d.settle(pulled, load_annotations(folder).images)
    assert labels == {ids[0]: [box("cat", 0.7)]} and conflicts == [ids[0]]
    problems = d.diff(folder, [ids[0]], labels, project, conflicts)["problems"]
    assert [(p["code"], p["count"]) for p in problems] == [("edited_on_both_sides", 1)]


def test_clean_labels_reports_each_geometry_problem(proj):
    _, project, _, _, _ = proj
    labels = [box("cat"), box("cat", w=0), Label("dog")]
    kept, dropped = d.clean_labels(project, labels)
    assert kept == [box("cat")] and dropped == {"no_geometry": 1, "multiple_classes": 0, "box_invalid": 1}


def test_pose_with_another_number_of_points_is_reported(tmp_path):
    store, project, manifest = make_project(tmp_path, ["a.png"], classes=["p"], task="keypoints")
    image = manifest.all()[0].id
    folder = store.dir(project.id)
    three = Label("p", keypoints=[[0.1, 0.1, 2], [0.2, 0.2, 2], [0.3, 0.3, 2]])
    save_annotations(folder, AnnotationSet(Task.KEYPOINTS, ["p"], {image: [three]}, {}))
    four = Label("p", keypoints=[*three.keypoints, [0.4, 0.4, 2]])
    r = d.diff(folder, [image], {image: [four]}, project)
    assert [p["code"] for p in r["problems"]] == ["keypoints_count_mismatch"]
    assert r["removed"] == 1  # the four-point pose is skipped: the person sees why


def test_problems_found_by_the_tool_are_listed(proj):
    _, project, _, ids, folder = proj
    r = d.diff(folder, [ids[1]], {ids[1]: []}, project, tool_problems={ids[1]: {"open_polyline": 2}})
    assert [(p["code"], p["count"]) for p in r["problems"]] == [("open_polyline", 2)]


def value(target: str, number: float) -> Label:
    return Label(target, value=number)


def test_regression_values_are_matched_by_target() -> None:
    old = [value("age", 31.0), value("height", 170.0), value("weight", 70.0)]
    new = [value("weight", 70.0), value("age", 32.0), value("shoe", 42.0)]
    changes = d.compare_image(Task.REGRESSION, old, new)
    assert [lb.label for lb in changes.added] == ["shoe"]
    assert [lb.label for lb in changes.removed] == ["height"]
    assert [(lb.label, lb.value) for lb in changes.edited] == [("age", 32.0)]


def test_regression_equal_values_are_no_change() -> None:
    old = [value("age", 31.0)]
    changes = d.compare_image(Task.REGRESSION, old, [value("age", 31.0 + 1e-12)])
    assert not changes


def test_clean_labels_drops_a_second_value_of_a_target(tmp_path) -> None:
    _, project, _ = make_project(tmp_path, ["a.png"], task="regression", classes=["age", "height"])
    labels = [value("age", 31.0), value("height", 170.0), value("age", 99.0)]
    out, dropped = d.clean_labels(project, labels)
    assert [(lb.label, lb.value) for lb in out] == [("age", 31.0), ("height", 170.0)]
    assert dropped["repeated_target"] == 1 and dropped["multiple_classes"] == 0


# -- tags -------------------------------------------------------------------------
def tagged(name, *tags, x=0.1):
    return Label(name, bbox=[x, 0.1, 0.4, 0.4], tags=list(tags) or None)


def test_tag_changes_counts_label_tags_as_a_multiset():
    old = [tagged("cat", "a", "b"), tagged("dog", "a")]
    assert d.tag_changes(old, old, [], None) == (0, 0)
    assert d.tag_changes(old, [tagged("cat", "a"), tagged("dog", "a", "c")], [], None) == (1, 1)
    assert d.tag_changes([box("cat")], [tagged("cat", "a"), tagged("dog", "a")], [], None) == (2, 0)
    assert d.tag_changes(old, [], [], None) == (0, 3)


def test_tag_changes_of_the_image_tags():
    assert d.tag_changes([], [], ["a"], None) == (0, 0)  # the tool has no image tags: nothing changes
    assert d.tag_changes([], [], ["a"], []) == (0, 1)  # the tool has none for this image
    assert d.tag_changes([], [], ["a", "b"], ["b", "c", "excluded", "exclude"]) == (1, 1)
    assert d.tag_changes([], [], [], ["x", "x"]) == (1, 0)
    assert d.tag_changes([tagged("c", "a")], [tagged("c", "b")], ["i"], ["j"]) == (2, 2)


def test_a_tag_only_change_is_in_the_diff(proj):
    _, project, _, ids, folder = proj
    keep = {ids[0]: [box("cat"), box("dog", 0.6, 0.6, 0.2, 0.2)], ids[1]: []}
    quiet = d.diff(folder, ids, keep, project, image_tags={ids[0]: [], ids[1]: []})
    assert quiet["images_changed"] == 0 and quiet["tags"] == {"added": 0, "removed": 0}
    result = d.diff(folder, ids, keep, project, image_tags={ids[0]: [], ids[1]: ["check", "excluded"]})
    assert result["images_changed"] == 1
    assert (result["added"], result["removed"], result["edited"]) == (0, 0, 0)
    assert result["tags"] == {"added": 1, "removed": 0}
    (example,) = result["examples"]
    assert example["image_id"] == ids[1] and (example["tags_added"], example["tags_removed"]) == (1, 0)
    assert result["per_class"] == {}


def test_label_tags_and_image_tags_in_the_summary(proj):
    _, project, _, ids, folder = proj
    d.apply(
        store=proj[0],
        project_id=project.id,
        manifest=proj[2],
        image_ids=ids,
        new_labels={},
        image_tags={ids[0]: ["old"]},
    )
    new = {ids[0]: [tagged("cat", "hard"), box("dog", 0.6, 0.6, 0.2, 0.2)], ids[1]: []}
    result = d.diff(folder, ids, new, project, image_tags={ids[0]: ["new"]})
    assert result["images_changed"] == 1
    assert result["tags"] == {"added": 2, "removed": 1}
    (example,) = result["examples"]
    assert (example["tags_added"], example["tags_removed"]) == (2, 1)
    assert d.diff(folder, ids, new, project)["tags"] == {"added": 1, "removed": 0}  # no image tags given


def test_apply_writes_the_image_tags_and_the_label_tags(proj):
    store, project, manifest, ids, folder = proj
    new = {ids[0]: [tagged("cat", "hard"), box("dog", 0.6, 0.6, 0.2, 0.2)], ids[1]: [box("dog")]}
    counts = d.apply(store, project.id, manifest, ids, new, image_tags={ids[0]: ["check"], "other": ["x"]})
    assert counts["tags"] == {"added": 2, "removed": 0}
    assert load_tags(folder) == {ids[0]: ["check"]}  # only the images of the session
    assert load_annotations(folder).images[ids[0]][0].tags == ["hard"]
    again = d.apply(store, project.id, manifest, ids, new, image_tags={ids[0]: []})
    assert again["tags"] == {"added": 0, "removed": 1}
    assert load_tags(folder) == {}


def test_apply_without_image_tags_leaves_tags_json_alone(proj):
    store, project, manifest, ids, folder = proj
    set_tags(folder, {ids[0]: ["keep"]})
    counts = d.apply(store, project.id, manifest, ids, {ids[0]: [box("cat")], ids[1]: []}, image_tags=None)
    assert counts["tags"] == {"added": 0, "removed": 0}
    assert load_tags(folder) == {ids[0]: ["keep"]}


def _hash(label):
    return label_hash([label])


def test_a_box_moved_far_with_its_origin_is_edited_not_added_and_removed():
    old, far = box("cat", 0.0, 0.0, 0.2, 0.2), box("cat", 0.7, 0.7, 0.2, 0.2)
    changes = d.compare_image(Task.DETECTION, [old], [far], [_hash(old)])
    assert (len(changes.added), len(changes.removed), changes.edited) == (0, 0, [far])
    plain = d.compare_image(Task.DETECTION, [old], [far])
    assert (len(plain.added), len(plain.removed), len(plain.edited)) == (1, 1, 0)


def test_an_origin_that_matches_no_project_label_falls_back_to_overlap():
    old = box("cat")
    moved = box("cat", 0.15, 0.1, 0.4, 0.4)
    changes = d.compare_image(Task.DETECTION, [old], [moved], ["not-a-hash"])
    assert (len(changes.added), len(changes.removed), changes.edited) == (0, 0, [moved])
    far = box("cat", 0.8, 0.8, 0.1, 0.1)
    changes = d.compare_image(Task.DETECTION, [old], [far], [None])
    assert (len(changes.added), len(changes.removed), len(changes.edited)) == (1, 1, 0)


def test_a_class_change_with_an_origin_is_edited_and_an_unchanged_label_is_not():
    old = box("cat")
    changes = d.compare_image(Task.DETECTION, [old], [box("dog")], [_hash(old)])
    assert [x.label for x in changes.edited] == ["dog"] and not changes.added and not changes.removed
    same = d.compare_image(Task.DETECTION, [old], [box("cat", 0.102)], [_hash(old)])
    assert not same


def test_origins_shorter_than_the_new_labels_leave_the_rest_to_overlap():
    first, second = box("cat", 0.0, 0.0, 0.2, 0.2), box("dog", 0.6, 0.6, 0.2, 0.2)
    new = [box("cat", 0.4, 0.4, 0.2, 0.2), second, box("cat", 0.0, 0.9, 0.05, 0.05)]
    changes = d.compare_image(Task.DETECTION, [first, second], new, [_hash(first)])
    assert len(changes.edited) == 1 and len(changes.added) == 1 and not changes.removed


def test_an_origin_of_a_label_already_paired_is_used_once():
    old = box("cat")
    new = [box("cat", 0.6, 0.6, 0.2, 0.2), box("cat", 0.0, 0.9, 0.05, 0.05)]
    changes = d.compare_image(Task.DETECTION, [old], new, [_hash(old), _hash(old)])
    assert len(changes.edited) == 1 and len(changes.added) == 1


def test_clean_indexed_keeps_the_positions_and_clean_labels_the_plain_labels(proj):
    _, project, _, _, _ = proj
    labels = [box("cat", w=0), box("CAT"), Label("dog"), box("dog", 0.5, 0.5, 0.2, 0.2)]
    kept, dropped = d.clean_indexed(project, labels)
    assert [(i, x.label) for i, x in kept] == [(1, "cat"), (3, "dog")]
    assert dropped["box_invalid"] == 1 and dropped["no_geometry"] == 1
    plain, same_dropped = d.clean_labels(project, labels)
    assert plain == [x for _, x in kept] and same_dropped == dropped


def test_diff_and_apply_map_origins_through_a_dropped_label(proj):
    store, project, manifest, ids, folder = proj
    cat, dog = box("cat"), box("dog", 0.6, 0.6, 0.2, 0.2)
    far = box("dog", 0.0, 0.8, 0.1, 0.1)
    new = {ids[0]: [box("cat", w=0), box("cat"), far], ids[1]: []}
    origins = {ids[0]: [None, _hash(cat), _hash(dog)]}
    r = d.diff(folder, ids, new, project, origins=origins)
    assert (r["added"], r["removed"], r["edited"]) == (0, 0, 1)
    without = d.diff(folder, ids, new, project)
    assert (without["added"], without["removed"]) == (1, 1)
    counts = d.apply(store, project.id, manifest, ids, new, origins=origins)
    assert (counts["added"], counts["removed"], counts["edited"]) == (0, 0, 1)
    assert load_annotations(folder).images[ids[0]] == [box("cat"), far]


# -- accepted pre-annotations (#701) -----------------------------------------------------
def pre(name, x=0.1, y=0.1, w=0.4, h=0.4, score=0.8):
    return Label(name, bbox=[x, y, w, h], score=score, model="m1")


def test_a_pre_annotation_that_comes_back_reviewed_is_accepted_not_edited():
    old, back = pre("cat"), box("cat")
    changes = d.compare_image(Task.DETECTION, [old], [back], [_hash(old)])
    assert (changes.accepted, changes.edited, changes.added, changes.removed) == ([back], [], [], [])
    assert changes  # an acceptance alone is a change
    unchanged = d.compare_image(Task.DETECTION, [old], [pre("cat")])
    assert not unchanged  # still a pre-annotation, untouched


def test_a_pre_annotation_moved_and_accepted_counts_both_and_one_left_as_is_counts_nothing():
    kept, moved = pre("dog", 0.6, 0.6, 0.2, 0.2), pre("cat")
    accepted = box("cat", 0.2, 0.1, 0.4, 0.4)
    still = pre("dog", 0.65, 0.6, 0.2, 0.2)  # moved but left in predictions: edited, not accepted
    changes = d.compare_image(Task.DETECTION, [moved, kept], [accepted, still], [_hash(moved), _hash(kept)])
    assert changes.accepted == [accepted] and changes.edited == [accepted, still]


def test_a_classification_pre_annotation_accepted():
    changes = d.compare_image(Task.CLASSIFICATION, [Label("x", score=0.9)], [Label("x")])
    assert len(changes.accepted) == 1 and not changes.edited


def test_diff_and_apply_count_the_accepted_pre_annotations(proj):
    store, project, manifest, ids, folder = proj
    save_annotations(
        folder,
        AnnotationSet(
            Task.DETECTION, ["cat", "dog"], {ids[1]: [pre("cat"), pre("dog", 0.6, 0.6, 0.2, 0.2)]}, {}
        ),
    )
    new = {ids[1]: [box("cat"), pre("dog", 0.6, 0.6, 0.2, 0.2)]}
    summary = d.diff(folder, [ids[1]], new, project)
    assert (summary["images_changed"], summary["accepted"], summary["edited"]) == (1, 1, 0)
    assert summary["per_class"]["cat"]["accepted"] == 1
    assert summary["examples"][0]["accepted"] == 1
    counts = d.apply(store, project.id, manifest, [ids[1]], new)
    assert counts["accepted"] == 1
    saved = load_annotations(folder).images[ids[1]]
    assert [(x.label, x.score, x.model) for x in saved] == [("cat", None, None), ("dog", 0.8, "m1")]


@pytest.fixture
def with_attributes(proj):
    """The ``proj`` project with a choice for cats and a number for every class."""
    store, project, manifest, ids, folder = proj
    attributes = [
        {"name": "color", "type": "choice", "options": ["red", "blue"], "classes": ["cat"]},
        {"name": "age", "type": "number", "default": 1},
    ]
    return store, store.update(project.id, attributes=attributes), manifest, ids, folder


def test_clean_indexed_cleans_the_attribute_values(with_attributes):
    """#702: unknown, other-class, wrongly typed and default values are dropped; the class is respelled."""
    _, project, _, _, _ = with_attributes
    labels = [
        Label("CAT", bbox=[0.1, 0.1, 0.4, 0.4], attributes={"color": "blue", "age": 3, "zzz": "x"}),
        Label("dog", bbox=[0.6, 0.6, 0.2, 0.2], attributes={"color": "blue", "age": "old"}),
        Label("cat", bbox=[0.2, 0.2, 0.2, 0.2], attributes={"color": "red", "age": 1.0}),
        Label("cat", bbox=[0.3, 0.3, 0.2, 0.2]),
    ]
    kept, _ = d.clean_indexed(project, labels)
    assert [(i, x.label, x.attributes) for i, x in kept] == [
        (0, "cat", {"color": "blue", "age": 3.0}),
        (1, "dog", None),
        (2, "cat", None),
        (3, "cat", None),
    ]


def test_compare_image_notes_the_labels_with_other_attribute_values():
    old = [Label("cat", bbox=[0.1, 0.1, 0.4, 0.4], attributes={"color": "red"}), box("dog")]
    new = [Label("cat", bbox=[0.1, 0.1, 0.4, 0.4], attributes={"color": "blue"}), box("dog")]
    changes = d.compare_image(Task.DETECTION, old, new)
    assert bool(changes) and changes.attributes == [new[0]] and not changes.edited and not changes.added
    gained = d.compare_image(Task.DETECTION, [box("cat", 0.1, 0.1, 0.4, 0.4)], [new[0]])
    assert gained.attributes == [new[0]] and not gained.edited
    lost = d.compare_image(Task.DETECTION, [old[0]], [box("cat", 0.1, 0.1, 0.4, 0.4)])
    assert len(lost.attributes) == 1 and lost.attributes[0].attributes is None
    same = [Label("cat", bbox=[0.1, 0.1, 0.4, 0.4], attributes={"color": "red"}), box("dog")]
    assert not d.compare_image(Task.DETECTION, old, same)


def test_a_label_edited_and_with_new_attributes_is_in_both_lists():
    new = [Label("cat", bbox=[0.15, 0.1, 0.4, 0.4], attributes={"age": 5.0})]
    changes = d.compare_image(Task.DETECTION, [box("cat", 0.1, 0.1, 0.4, 0.4)], new)
    assert changes.edited == new and changes.attributes == new


def test_an_attribute_only_change_counts_as_a_changed_image_but_not_as_an_edit(with_attributes):
    _, project, _, ids, folder = with_attributes
    blue = Label("cat", bbox=[0.1, 0.1, 0.4, 0.4], attributes={"color": "blue"})
    new = {ids[0]: [blue, box("dog", 0.6, 0.6, 0.2, 0.2)], ids[1]: []}
    r = d.diff(folder, ids, new, project)
    assert (r["images_changed"], r["edited"], r["added"], r["removed"], r["attributes"]) == (1, 0, 0, 0, 1)
    assert r["examples"][0]["attributes"] == 1 and r["examples"][0]["edited"] == 0
    assert r["per_class"].get("cat", {}).get("edited", 0) == 0


def test_every_default_filled_in_by_a_tool_is_no_change(with_attributes):
    _, project, _, ids, folder = with_attributes
    filled = {
        ids[0]: [
            Label("cat", bbox=[0.1, 0.1, 0.4, 0.4], attributes={"color": "red", "age": 1.0}),
            Label("dog", bbox=[0.6, 0.6, 0.2, 0.2], attributes={"color": "red", "age": 1.0}),
        ],
        ids[1]: [],
    }
    r = d.diff(folder, ids, filled, project)
    assert r["images_changed"] == 0 and r["attributes"] == 0


def test_a_diff_without_attribute_changes_reports_zero(proj):
    _, project, _, ids, folder = proj
    r = d.diff(folder, ids, {ids[0]: [box("cat"), box("dog", 0.6, 0.6, 0.2, 0.2)], ids[1]: []}, project)
    assert r["attributes"] == 0 and r["examples"] == []


def test_apply_stores_the_cleaned_attribute_values_and_counts_them(with_attributes):
    store, project, manifest, ids, folder = with_attributes
    new = {
        ids[0]: [
            Label("cat", bbox=[0.1, 0.1, 0.4, 0.4], attributes={"color": "blue", "age": 1.0, "x": "y"}),
            Label("dog", bbox=[0.6, 0.6, 0.2, 0.2], attributes={"color": "blue", "age": 4}),
        ],
        ids[1]: [],
    }
    counts = d.apply(store, project.id, manifest, ids, new)
    assert counts["attributes"] == 2 and counts["edited"] == 0
    saved = load_annotations(folder).images[ids[0]]
    assert [x.attributes for x in saved] == [{"color": "blue"}, {"age": 4.0}]


def test_a_hole_added_or_moved_is_an_edit():
    plain = Label("cat", polygons=[[[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]]])
    holed = Label(
        "cat",
        polygons=[[[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]]],
        holes=[[[0.4, 0.4], [0.6, 0.4], [0.6, 0.6], [0.4, 0.6]]],
    )
    assert d._moved(plain, holed) and d._moved(holed, plain)
    assert not d._moved(holed, holed.copy())
    shifted = Label(
        "cat",
        polygons=[[[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]]],
        holes=[[[0.45, 0.4], [0.6, 0.4], [0.6, 0.6], [0.4, 0.6]]],
    )
    assert d._moved(holed, shifted)


def test_4174_a_tool_brings_back_the_origin_of_a_label_unchanged_and_corrected_when_edited(proj):
    store, project, manifest, ids, folder = proj
    old = {
        ids[0]: [
            Label("cat", bbox=[0.1, 0.1, 0.4, 0.4], source="accepted_batch"),
            Label("dog", bbox=[0.6, 0.6, 0.2, 0.2], source="accepted_batch"),
        ],
        ids[1]: [Label("cat", bbox=[0.1, 0.1, 0.4, 0.4], source="confirmed"), box("dog", 0.6, 0.6, 0.2, 0.2)],
    }
    save_annotations(folder, AnnotationSet(Task.DETECTION, ["cat", "dog"], old, {}))
    new = {
        ids[0]: [box("cat", 0.1005), box("dog", 0.63, 0.6, 0.2, 0.2)],  # the cat in the noise, the dog moved
        ids[1]: [box("dog"), box("dog", 0.6, 0.6, 0.2, 0.2), box("cat", 0.7, 0.1, 0.1, 0.1)],  # renamed, new
    }
    d.apply(store, project.id, manifest, ids, new)
    saved = load_annotations(folder).images
    assert [lb.source for lb in saved[ids[0]]] == ["accepted_batch", "corrected"]
    assert [lb.source for lb in saved[ids[1]]] == ["corrected", None, None]


def test_4174_the_origin_of_a_class_and_of_a_value_comes_back_too():
    kept = d.compare_image(Task.CLASSIFICATION, [Label("cat", source="accepted_batch")], [Label("cat")])
    changed = d.compare_image(Task.CLASSIFICATION, [Label("cat", source="accepted_batch")], [Label("dog")])
    assert kept.sources == {0: "accepted_batch"} and changed.sources == {0: "corrected"}
    old = [Label("age", value=3.0, source="accepted_batch"), Label("size", value=1.0, source="confirmed")]
    values = d.compare_image(Task.REGRESSION, old, [Label("size", value=2.0), Label("age", value=3.0)])
    assert values.sources == {0: "corrected", 1: "accepted_batch"}


def test_a_label_back_unchanged_but_rounded_keeps_the_stamp_of_its_project_label():
    old = [
        Label("cat", bbox=[0.1, 0.2, 0.3, 0.4], source="confirmed"),
        Label("dog", bbox=[0.5, 0.5, 0.2, 0.2]),
    ]
    new = [Label("cat", bbox=[0.1, 0.2, 0.30000000000000004, 0.4]), Label("dog", bbox=[0.7, 0.7, 0.2, 0.2])]
    changes = d.compare_image(Task.DETECTION, old, new)
    assert set(changes.same) == {0}
    assert d.carried_keys(new, changes) == {label_key(new[0]): label_key(old[0])}
    values = d.compare_image(Task.REGRESSION, [Label("age", value=3.0)], [Label("age", value=3.0)])
    assert d.carried_keys([Label("age", value=3.0)], values) == {}
