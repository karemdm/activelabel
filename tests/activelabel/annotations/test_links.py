import pytest
from sync_fakes import box

from activelabel.annotations import links
from activelabel.annotations.links import same_labels
from activelabel.labels.model import Label


def test_hash_ignores_order_noise_and_score():
    a = [box("cat", 0.1, 0.1, 0.3, 0.3), box("dog", 0.5, 0.5, 0.2, 0.2)]
    b = [box("dog", 0.500004, 0.5, 0.2, 0.2), box("cat", 0.1, 0.100002, 0.3, 0.3)]
    scored = [Label("cat", bbox=[0.1, 0.1, 0.3, 0.3], score=0.9), a[1]]
    assert links.label_hash(a) == links.label_hash(b) == links.label_hash(scored)
    assert len(links.label_hash(a)) == 64


def test_hash_detects_real_changes():
    base = links.label_hash([box("cat")])
    assert links.label_hash([box("dog")]) != base
    assert links.label_hash([box("cat", 0.11)]) != base
    assert links.label_hash([box("cat"), box("cat")]) != base
    assert links.label_hash([]) != base
    assert links.label_hash([]) == links.label_hash([])


def test_hash_covers_polygons_and_keypoints():
    ring = [[0.1, 0.1], [0.5, 0.1], [0.5, 0.6]]
    poly = Label("cat", polygons=[ring])
    kp = Label("cat", keypoints=[[0.1, 0.2, 2], [0.3, 0.4, 1]])
    assert len({links.label_hash([poly]), links.label_hash([kp]), links.label_hash([Label("cat")])}) == 3
    moved = Label("cat", polygons=[[[0.1, 0.1], [0.5, 0.1], [0.5, 0.7]]])
    assert links.label_hash([poly]) != links.label_hash([moved])


def test_store_roundtrip(tmp_path):
    assert links.load_links(tmp_path) == {}
    assert links.get_link(tmp_path, "cvat") is None
    link = links.new_link("http://cvat", "7", "Pets", {"a": {"key": "1:0", "base": "h"}})
    links.save_link(tmp_path, "cvat", link)
    links.save_link(tmp_path, "labelstudio", links.new_link("http://ls", "3", "Pets LS"))
    assert links.get_link(tmp_path, "cvat")["items"]["a"]["key"] == "1:0"
    view = links.public_view("cvat", links.get_link(tmp_path, "cvat"))
    assert view["tool"] == "cvat" and view["remote_id"] == "7" and view["images"] == 1
    assert set(view) == {"tool", "url", "remote_id", "remote_name", "last_sync", "images"}
    assert links.remove_link(tmp_path, "cvat") is True
    assert links.remove_link(tmp_path, "cvat") is False
    assert set(links.load_links(tmp_path)) == {"labelstudio"}


def test_same_labels_tolerates_round_trip_noise():
    a = [Label("cat", bbox=[0.1, 0.2, 0.3, 0.4]), Label("dog", bbox=[0.5, 0.5, 0.1, 0.1])]
    noisy = [Label("dog", bbox=[0.5008, 0.4995, 0.1, 0.1]), Label("cat", bbox=[0.1001, 0.2, 0.3, 0.4])]
    assert same_labels(a, noisy)
    assert not same_labels(a, [Label("cat", bbox=[0.12, 0.2, 0.3, 0.4]), a[1]])
    assert not same_labels(a, [Label("bird", bbox=[0.1, 0.2, 0.3, 0.4]), a[1]])
    assert not same_labels(a, a[:1])


def test_same_labels_ignores_the_derived_box_of_a_polygon():
    """#589: a COCO box is one pixel wider than the box of its polygon; the polygon decides."""
    ring = [[0.1, 0.1], [0.4, 0.1], [0.4, 0.5], [0.1, 0.5]]
    coco = [Label("pessoa", bbox=[0.1, 0.1, 0.303, 0.403], polygons=[ring])]
    from_tool = [Label("pessoa", bbox=[0.1, 0.1, 0.3, 0.4], polygons=[ring])]
    assert same_labels(coco, from_tool)
    moved = [
        Label(
            "pessoa", bbox=[0.1, 0.1, 0.3, 0.4], polygons=[[[0.1, 0.1], [0.4, 0.1], [0.4, 0.6], [0.1, 0.6]]]
        )
    ]
    assert not same_labels(coco, moved)


def test_save_link_counts_revisions(tmp_path):
    links.save_link(tmp_path, "cvat", links.new_link("u", "1", "n"))
    assert links.get_link(tmp_path, "cvat")["revision"] == 1
    links.save_link(tmp_path, "cvat", links.new_link("u", "1", "n"))
    assert links.get_link(tmp_path, "cvat")["revision"] == 2


def test_carry_predictions_only_for_the_same_untouched_label():
    scored = Label("cat", bbox=[0.1, 0.1, 0.2, 0.2], score=0.9, model="m1")
    other = Label("cat", bbox=[0.6, 0.6, 0.2, 0.2], score=0.7, model="m1")
    new = [
        Label("cat", bbox=[0.1005, 0.1, 0.2, 0.2], track=4),  # same place (track id ignored)
        Label("dog", bbox=[0.1, 0.1, 0.2, 0.2]),  # another class: a person's label
        Label("cat", bbox=[0.3, 0.3, 0.2, 0.2]),  # moved: reviewed
    ]
    out = links.carry_predictions([scored, other], new)
    assert [(lb.score, lb.model) for lb in out] == [(0.9, "m1"), (None, None), (None, None)]
    assert out[0].track == 4 and new[0].score is None  # a copy: the input is not modified
    assert links.carry_predictions([scored], [Label("cat", bbox=[0.1, 0.1, 0.2, 0.2])] * 2)[1].score is None


def test_carry_pose_boxes_keeps_the_box_of_a_pose_whose_points_did_not_move() -> None:
    kps = [[0.1, 0.2, 2.0], [0.5, 0.25, 1.0]]
    coco = Label("cat", bbox=[0.05, 0.1, 0.9, 0.8], keypoints=kps)
    read = Label("cat", bbox=[0.1, 0.2, 0.4, 0.05], keypoints=[list(k) for k in kps])
    moved = Label("cat", bbox=[0.1, 0.2, 0.5, 0.05], keypoints=[[0.1, 0.2, 2.0], [0.6, 0.25, 1.0]])
    box = Label("dog", bbox=[0.1, 0.1, 0.2, 0.2])
    out = links.carry_pose_boxes([coco], [read, moved, box])
    assert out[0].bbox == coco.bbox and out[1].bbox == moved.bbox and out[2] is box
    assert links.carry_pose_boxes([coco], [read, read])[1].bbox == read.bbox  # each old pose used once
    boxless = Label("cat", keypoints=kps)
    assert links.carry_pose_boxes([boxless], [read])[0].bbox is None, "#3385: no box stays no box"
    by_hand = Label("cat", bbox=[0.0, 0.0, 0.9, 0.9], keypoints=kps, box_fixed=True)
    assert links.carry_pose_boxes([by_hand], [read])[0].box_fixed is True, (
        "#3373: the tool keeps no such mark"
    )


def test_hash_covers_the_regression_value() -> None:
    base = links.label_hash([Label("age", value=31.0)])
    assert links.label_hash([Label("age", value=32.0)]) != base
    assert links.label_hash([Label("age", value=31.0)]) == base
    assert links.label_hash([Label("age")]) != base


def test_hash_of_labels_without_value_is_the_same_for_equal_labels() -> None:
    assert links.label_hash([box("cat")]) == links.label_hash([box("cat")])
    assert links.label_hash([Label("cat")]) == links.label_hash([Label("cat", value=None)])


def test_same_labels_compares_the_value() -> None:
    assert same_labels([Label("age", value=31.0)], [Label("age", value=31.0)])
    assert not same_labels([Label("age", value=31.0)], [Label("age", value=32.0)])
    assert not same_labels([Label("age", value=31.0)], [Label("age")])


def test_carry_predictions_needs_the_same_value() -> None:
    scored = Label("age", value=31.0, score=0.8, model="m1")
    same = links.carry_predictions([scored], [Label("age", value=31.0)])
    assert (same[0].score, same[0].model) == (0.8, "m1")
    changed = links.carry_predictions([scored], [Label("age", value=40.0)])
    assert (changed[0].score, changed[0].model) == (None, None)


def linked(tmp_path, tool, image_id, base):
    entry = {"key": "1:0", "base": links.label_hash(base)}
    links.save_link(tmp_path, tool, links.new_link("http://x", "7", "P", {image_id: entry}))


def test_mark_edited_marks_every_link_that_holds_the_image(tmp_path):
    linked(tmp_path, "cvat", "a", [box("cat")])
    linked(tmp_path, "other", "a", [box("cat")])
    before = links.get_link(tmp_path, "cvat")["revision"]
    edited = [box("cat", 0.1001)]
    assert sorted(links.mark_edited(tmp_path, "a", edited)) == ["cvat", "other"]
    link = links.get_link(tmp_path, "cvat")
    assert link["items"]["a"]["edited"] == links.label_hash(edited)
    assert link["revision"] == before


def test_mark_edited_without_a_link_holding_the_image(tmp_path):
    assert links.mark_edited(tmp_path, "a", [box("cat")]) == []
    linked(tmp_path, "cvat", "b", [box("cat")])
    assert links.mark_edited(tmp_path, "a", [box("cat")]) == []
    assert "edited" not in links.get_link(tmp_path, "cvat")["items"]["b"]


def test_mark_edited_many_marks_every_image_with_one_write(tmp_path, monkeypatch):
    """#1810: a batch accept writes the links once."""
    links.save_link(
        tmp_path,
        "cvat",
        links.new_link(
            "http://x", "7", "P", {i: links.base_entry(f"1:{n}", [box("cat")]) for n, i in enumerate("ab")}
        ),
    )
    writes = []
    real = links.write_json
    monkeypatch.setattr(links, "write_json", lambda *a: (writes.append(1), real(*a))[1])
    edited = {"a": [box("cat", 0.2)], "b": [box("cat", 0.3)], "c": [box("dog")]}
    assert links.mark_edited_many(tmp_path, edited) == ["cvat"]
    items = links.get_link(tmp_path, "cvat")["items"]
    assert [items[i]["edited"] for i in "ab"] == [links.label_hash(edited[i]) for i in "ab"]
    assert "c" not in items and len(writes) == 1


def test_edited_here_only_while_the_labels_are_the_marked_ones():
    base, edited = [box("cat")], [box("cat", 0.5)]
    entry = {"key": "1:0", "base": links.label_hash(base), "edited": links.label_hash(edited)}
    assert links.edited_here(entry, edited)
    assert not links.edited_here(entry, base)  # edited back to the base
    assert not links.edited_here(entry, [box("cat", 0.7)])  # changed again, elsewhere
    assert not links.edited_here({"key": "1:0", "base": entry["base"]}, edited)
    assert not links.edited_here(None, edited)
    same_as_base = {"key": "1:0", "base": links.label_hash(edited), "edited": links.label_hash(edited)}
    assert not links.edited_here(same_as_base, edited)


def _ring(x: float) -> list[list[float]]:
    """A small triangle starting at ``x``.

    Args:
        x: Left side, relative.

    Returns:
        The ring.
    """
    return [[x, 0.1], [x + 0.2, 0.1], [x + 0.1, 0.4]]


def test_rejoin_parts_joins_loose_rings_of_an_object_of_the_reference() -> None:
    """Loose single-ring objects that are all the rings of a project's object are that object (#649)."""
    whole = Label("dog", bbox=[0.1, 0.1, 0.7, 0.3], polygons=[_ring(0.1), _ring(0.6)])
    loose = [
        Label("dog", bbox=[0.6, 0.1, 0.2, 0.3], polygons=[_ring(0.6)]),
        Label("cat", bbox=[0.0, 0.0, 0.1, 0.1], polygons=[[[0, 0], [0.1, 0], [0, 0.1]]]),
        Label("dog", bbox=[0.1, 0.1, 0.2, 0.3], polygons=[_ring(0.1)]),
    ]
    out = links.rejoin_parts([whole], loose)
    assert [lb.label for lb in out] == ["cat", "dog"]
    assert out[1].polygons == [_ring(0.1), _ring(0.6)] and out[1].bbox == pytest.approx([0.1, 0.1, 0.7, 0.3])
    assert links.same_labels([whole, out[0]], out)  # as the project has them


def test_rejoin_parts_leaves_alone_what_is_not_all_the_parts() -> None:
    whole = Label("dog", bbox=[0.1, 0.1, 0.7, 0.3], polygons=[_ring(0.1), _ring(0.6)])
    only_one = [Label("dog", bbox=[0.1, 0.1, 0.2, 0.3], polygons=[_ring(0.1)])]
    other_class = [Label("cat", polygons=[_ring(0.1)]), Label("cat", polygons=[_ring(0.6)])]
    assert links.rejoin_parts([whole], only_one) == only_one
    assert links.rejoin_parts([whole], other_class) == other_class


def test_the_hash_of_a_label_without_attributes_is_the_one_of_before_them():
    """#702: the literals were computed with the label_hash of the version before the attributes."""
    plain = Label("cat", bbox=[0.1, 0.1, 0.3, 0.3])
    assert links.label_hash([plain]) == "b36d0078fc4b757a85548974e38145e9f2119c7e40655a7efe5ed672e435b858"
    two = [
        Label("cat", bbox=[0.1, 0.1, 0.3, 0.3], track=2),
        Label("dog", polygons=[[[0.1, 0.1], [0.5, 0.1], [0.5, 0.6]]]),
    ]
    assert links.label_hash(two) == "76d387bc8a91d52a521e8d344418d736938c7cd3d31f0abe93d61ea4969a8afc"
    empty = Label("cat", bbox=[0.1, 0.1, 0.3, 0.3], attributes={})
    assert links.label_hash([empty]) == links.label_hash([plain])


def test_the_hash_covers_the_attribute_values():
    plain = Label("cat", bbox=[0.1, 0.1, 0.3, 0.3])
    red = Label("cat", bbox=[0.1, 0.1, 0.3, 0.3], attributes={"color": "red"})
    blue = Label("cat", bbox=[0.1, 0.1, 0.3, 0.3], attributes={"color": "blue"})
    reordered = Label("cat", bbox=[0.1, 0.1, 0.3, 0.3], attributes={"b": 1.0, "a": True})
    same = Label("cat", bbox=[0.1, 0.1, 0.3, 0.3], attributes={"a": True, "b": 1.0})
    assert len({links.label_hash([x]) for x in (plain, red, blue)}) == 3
    assert links.label_hash([reordered]) == links.label_hash([same])


def test_labels_with_other_attribute_values_are_not_the_same():
    plain = [Label("cat", bbox=[0.1, 0.2, 0.3, 0.4])]
    red = [Label("cat", bbox=[0.1, 0.2, 0.3, 0.4], attributes={"color": "red"})]
    blue = [Label("cat", bbox=[0.1, 0.2, 0.3, 0.4], attributes={"color": "blue"})]
    assert same_labels(red, [Label("cat", bbox=[0.1, 0.2, 0.3, 0.4], attributes={"color": "red"})])
    assert not same_labels(red, blue) and not same_labels(red, plain) and not same_labels(plain, red)
    assert same_labels(plain, [Label("cat", bbox=[0.1, 0.2, 0.3, 0.4], attributes=None)])


def test_rejoin_parts_takes_a_loose_part_moved_a_little_but_not_far() -> None:
    """A ring moved in the tool before grouping still joins while its box overlaps the old one (#649)."""
    whole = Label("dog", bbox=[0.1, 0.1, 0.7, 0.3], polygons=[_ring(0.1), _ring(0.6)])
    near = [
        Label("dog", polygons=[_ring(0.1)]),
        Label("dog", polygons=[_ring(0.62)]),
    ]
    (joined,) = links.rejoin_parts([whole], near)
    assert joined.polygons == [_ring(0.1), _ring(0.62)] and joined.bbox == pytest.approx(
        [0.1, 0.1, 0.72, 0.3]
    )
    far = [Label("dog", polygons=[_ring(0.1)]), Label("dog", polygons=[_ring(0.3)])]
    assert links.rejoin_parts([whole], far) == far
    both_moved = [Label("dog", polygons=[_ring(0.12)]), Label("dog", polygons=[_ring(0.62)])]
    assert links.rejoin_parts([whole], both_moved) == both_moved  # one part at least must be unchanged


def test_holes_count_in_the_hash_and_comparison_only_when_there_are_some():
    plain = Label("cat", polygons=[[[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]]])
    holed = Label(
        "cat",
        polygons=[[[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]]],
        holes=[[[0.4, 0.4], [0.6, 0.4], [0.6, 0.6], [0.4, 0.6]]],
    )
    assert links.label_hash([plain]) == links.label_hash(
        [Label("cat", polygons=[[[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]]], holes=None)]
    )
    assert links.label_hash([plain]) != links.label_hash([holed])
    assert not same_labels([plain], [holed]) and same_labels([holed], [holed.copy()])


@pytest.mark.parametrize(
    ("url", "server", "expected"),
    [
        ("https://cvat.test/projects/7", "https://cvat.test", True),
        ("https://CVAT.test/projects/7", "https://cvat.test/", True),
        ("https://cvat.test.evil/projects/7", "https://cvat.test", False),
        ("https://other.test/projects/7", "https://cvat.test", False),
        ("https://cvat.test/projects/7", "", False),
        ("https://cvat.test/projects/7", "https://cvat.test:9", True),
        ("https://cvat.test:8080/projects/7", "https://cvat.test", True),
        ("http://cvat.test:8080/projects/7", "https://cvat.test:443/", True),
        ("https://cvat.test/sub/projects/7", "https://cvat.test:8443/sub", True),
        ("https://cvat.test/sub/projects/7", "https://cvat.test", False),
        ("https://cvat.test/projects/7", "https://cvat.test/sub", False),
        ("https://cvat.test:8080/projects/7", "https://other.test:8080", False),
    ],
)
def test_a_link_is_on_a_server_with_the_same_host_and_path_whatever_the_port(url, server, expected):
    assert links.on_server({"url": url}, server) is expected
