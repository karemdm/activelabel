from sync_fakes import box

from activelabel.annotations import links
from activelabel.labels.model import AnnotationSet, save_annotations
from activelabel.labels.tasks import Task
from activelabel.sync import unsent

CAT = [box("cat")]
MOVED = [box("cat", 0.5, 0.5)]


def link(project_dir, items):
    links.save_link(project_dir, "cvat", links.new_link("http://x", "7", "P", items))


def entry(base, **extra):
    return {**links.base_entry("1:0", base), **extra}


def annotate(project_dir, images):
    save_annotations(project_dir, AnnotationSet(Task.DETECTION, ["cat"], images, {}))


def test_not_linked_is_none(tmp_path):
    assert unsent.unsent_images(tmp_path, "cvat") is None


def test_only_images_changed_here_are_listed(tmp_path):
    link(tmp_path, {"a": entry(CAT), "b": entry(CAT), "c": entry(CAT)})
    annotate(tmp_path, {"a": CAT, "b": MOVED, "c": []})
    assert unsent.unsent_images(tmp_path, "cvat") == ["b", "c"]


def test_a_move_inside_the_tolerance_counts_only_when_edited_in_activelabel(tmp_path):
    nudged = [box("cat", 0.1001)]
    link(tmp_path, {"a": entry(CAT)})
    annotate(tmp_path, {"a": nudged})
    assert unsent.unsent_images(tmp_path, "cvat") == []
    link(tmp_path, {"a": entry(CAT, edited=links.label_hash(nudged))})
    assert unsent.unsent_images(tmp_path, "cvat") == ["a"]


def test_an_older_link_with_only_the_hash_compares_exactly(tmp_path):
    link(
        tmp_path,
        {
            "a": {"key": "1:0", "base": links.label_hash(CAT)},
            "b": {"key": "1:1", "base": links.label_hash(CAT)},
        },
    )
    annotate(tmp_path, {"a": CAT, "b": MOVED})
    assert unsent.unsent_images(tmp_path, "cvat") == ["b"]


def test_removed_images_and_a_project_without_annotations_are_handled(tmp_path):
    link(tmp_path, {"a": entry(CAT, removed=True), "b": entry(CAT)})
    assert unsent.unsent_images(tmp_path, "cvat") == ["b"]  # no annotations file: b lost its labels
