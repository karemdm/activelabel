"""Boxes in every image format, classes, Pascal VOC and CVAT for images: imports and re-imports are exact."""

import pytest
from importer_rig import (
    BUILDERS,
    CLASSES,
    COCO_IDS,
    FORMATS,
    NAMES,
    RING_A,
    RING_B,
    V1,
    V2,
    Boxes,
    H,
    W,
    box,
    coco_files,
    expected_boxes,
    flat,
    make_rig,
    poly,
    rel_box,
    same_images,
)

from activelabel.labels.geometry import pose_box


# -- boxes in every image format ------------------------------------------------------------------------
@pytest.mark.parametrize("fmt", FORMATS)
def test_boxes_import_is_exact(tmp_path, fmt):
    rig = make_rig(tmp_path)
    summary = rig.load(BUILDERS[fmt](V1))
    assert summary["format"] == fmt and summary["labels_imported"] == 4
    same_images(rig.stored(), {**expected_boxes(V1), "e.png": None}, fmt)
    # COCO orders its classes by category id (dog 1, cat 4, bird 9); the other formats by their own order
    assert rig.classes() == (sorted(CLASSES, key=COCO_IDS.get) if fmt == "coco" else CLASSES)  # type: ignore[arg-type]


@pytest.mark.parametrize("fmt", FORMATS)
def test_boxes_edit_then_replace_equals_the_edited_file(tmp_path, fmt):
    rig = make_rig(tmp_path)
    rig.load(BUILDERS[fmt](V1))
    summary = rig.load(BUILDERS[fmt](V2), mode="replace")
    assert summary["labels_imported"] == 4  # nothing from v1 is counted again
    got = rig.stored()
    same_images(got, {**expected_boxes(V2), "d.png": None, "e.png": None}, f"{fmt} replace")
    assert sum(len(v or []) for v in got.values()) == 4, "labels left over or duplicated"


@pytest.mark.parametrize("fmt", FORMATS)
def test_boxes_replace_twice_with_the_same_file_changes_nothing(tmp_path, fmt):
    rig = make_rig(tmp_path)
    rig.load(BUILDERS[fmt](V1))
    first = {k: [lb.as_dict() for lb in v or []] for k, v in rig.stored().items()}
    rig.load(BUILDERS[fmt](V1))
    assert {k: [lb.as_dict() for lb in v or []] for k, v in rig.stored().items()} == first


@pytest.mark.parametrize("fmt", FORMATS)
def test_boxes_merge_adds_only_to_images_without_labels(tmp_path, fmt):
    rig = make_rig(tmp_path)
    rig.load(BUILDERS[fmt](V1))
    merged: Boxes = {
        "a.png": [("cat", 1, 1, 3, 3)],  # a has labels: kept as it was
        "b.png": [],
        "c.png": [("dog", 2, 2, 8, 8)],  # c had none: gets it
        "e.png": [("bird", 3, 3, 9, 9)],  # e had none: gets it
    }
    summary = rig.load(BUILDERS[fmt](merged), mode="merge")
    assert summary["images_kept"] == 2 and summary["images_added"] == 2 and summary["labels_imported"] == 2
    want = expected_boxes(V1)
    want["c.png"] = [box("dog", 2, 2, 8, 8)]
    want["e.png"] = [box("bird", 3, 3, 9, 9)]
    same_images(rig.stored(), want, f"{fmt} merge")


@pytest.mark.parametrize("fmt", FORMATS)
def test_boxes_same_file_in_merge_twice_adds_no_duplicates(tmp_path, fmt):
    rig = make_rig(tmp_path)
    rig.load(BUILDERS[fmt](V1), mode="merge")  # merge into a project without labels
    same_images(rig.stored(), {**expected_boxes(V1), "e.png": None}, f"{fmt} first merge")
    summary = rig.load(BUILDERS[fmt](V1), mode="merge")
    assert summary["images_added"] == 0 and summary["labels_imported"] == 0
    same_images(rig.stored(), {**expected_boxes(V1), "e.png": None}, f"{fmt} second merge")


@pytest.mark.parametrize("fmt", ["coco", "yolo", "cvat"])
def test_merge_adds_only_the_classes_of_the_labels_it_added(tmp_path, fmt):
    rig = make_rig(tmp_path, classes=["cat"])
    rig.load(BUILDERS[fmt]({"a.png": [("cat", 1, 1, 5, 5)]}, ["cat"]))
    only = {"a.png": [("fish", 2, 2, 5, 5)], "b.png": [("dog", 2, 2, 5, 5)]}
    rig.load(BUILDERS[fmt](only, ["cat", "dog", "fish"]), mode="merge")
    assert rig.classes() == ["cat", "dog"]  # fish was only on a labeled image that was skipped


# -- classes ---------------------------------------------------------------------------------------------
def test_coco_category_ids_are_mapped_by_id_not_by_position(tmp_path):
    rig = make_rig(tmp_path)
    boxes: Boxes = {"a.png": [("fish", 1, 1, 9, 9), ("dog", 2, 2, 9, 9), ("cat", 3, 3, 9, 9)]}
    rig.load(coco_files(boxes, ["cat", "dog", "bird", "fish"]))  # bird is declared but unused
    same_images(
        rig.stored(),
        {"a.png": expected_boxes(boxes)["a.png"], "b.png": None, "c.png": None, "d.png": None, "e.png": None},
        "coco ids",
    )
    assert sorted(rig.classes()) == ["cat", "dog", "fish"]  # the unused "bird" is not created (#1679)


def test_class_names_differing_only_in_case_use_the_projects_spelling(tmp_path):
    rig = make_rig(tmp_path, classes=["Cat", "Dog"])
    rig.load(coco_files({"a.png": [("cat", 1, 1, 9, 9)], "b.png": [("dog", 2, 2, 9, 9)]}, ["cat", "dog"]))
    assert [lb.label for lb in rig.stored()["a.png"]] == ["Cat"]
    assert [lb.label for lb in rig.stored()["b.png"]] == ["Dog"]
    assert rig.classes() == ["Cat", "Dog"]  # no "cat" next to "Cat"


def test_yolo_class_index_follows_data_yaml_not_the_projects_order(tmp_path):
    rig = make_rig(tmp_path, classes=["ant", "zebra"])
    lines = "0 0.5 0.5 0.25 0.25\n1 0.25 0.25 0.125 0.125\n"
    rig.load([("data.yaml", "names:\n  0: zebra\n  3: ant\n"), ("a.txt", lines.replace("\n1 ", "\n3 "))])
    assert [lb.label for lb in rig.stored()["a.png"]] == ["zebra", "ant"]
    assert rig.classes() == ["ant", "zebra"]


def test_yolo_classes_txt_gives_the_names_by_line(tmp_path):
    rig = make_rig(tmp_path)
    rig.load([("classes.txt", "zebra\nant\n"), ("a.txt", "1 0.5 0.5 0.25 0.25\n")])
    assert [lb.label for lb in rig.stored()["a.png"]] == ["ant"]
    assert rig.classes() == ["ant"]  # declared and unused "zebra" is not created (#1679)


def test_yolo_without_names_uses_class_n_and_warns(tmp_path):
    rig = make_rig(tmp_path)
    report = rig.check([("a.txt", "2 0.5 0.5 0.25 0.25\n")])
    assert any(p["code"] == "missing_class_names" for p in report["problems"])
    rig.load([("a.txt", "2 0.5 0.5 0.25 0.25\n")])
    assert [lb.label for lb in rig.stored()["a.png"]] == ["class_2"]


def test_deleted_class_comes_back_with_the_same_labels_on_reimport(tmp_path):
    rig = make_rig(tmp_path)
    rig.load(coco_files(V1))
    patched = rig.client.patch(
        "/api/projects/1", json={"classes": ["cat", "bird"], "classes_action": "remove_annotations"}
    )
    assert patched.status_code == 200, patched.text
    assert all(lb.label != "dog" for v in rig.stored().values() for lb in v or [])
    rig.load(coco_files(V1))
    same_images(rig.stored(), {**expected_boxes(V1), "e.png": None}, "after class deletion")
    assert "dog" in rig.classes()


# -- Pascal VOC ----------------------------------------------------------------------------------------
def test_voc_pixels_are_used_as_written_one_pixel_convention_is_not_applied(tmp_path):
    """The docstring promises "no 1-pixel shift": xmin=1 means 1/64, a 1-based tool would mean pixel 0."""
    rig = make_rig(tmp_path)
    xml = (
        f"<annotation><filename>a.png</filename><size><width>{W}</width><height>{H}</height></size>"
        f"<object><name>cat</name><bndbox><xmin>1</xmin><ymin>1</ymin><xmax>{W}</xmax><ymax>{H}</ymax>"
        "</bndbox></object></annotation>"
    )
    rig.load([("a.xml", xml)])
    assert flat(rig.stored()["a.png"][0].bbox) == pytest.approx(rel_box(1, 1, W - 1, H - 1))


VOC_OBJECT = (
    "<object><name>dog</name><pose>Left</pose><truncated>1</truncated><difficult>0</difficult>"
    "<bndbox><xmin>4</xmin><ymin>6</ymin><xmax>24</xmax><ymax>26</ymax></bndbox></object>"
)


def test_voc_filename_decides_the_image_and_extra_fields_are_ignored(tmp_path):
    rig = make_rig(tmp_path)
    rig.load([("one.xml", f"<annotation><filename>b.png</filename>{VOC_OBJECT}</annotation>")])
    same_images(
        rig.stored(),
        {"b.png": [box("dog", 4, 6, 20, 20)], **dict.fromkeys(("a.png", "c.png", "d.png", "e.png"))},
        "voc",
    )


def test_voc_without_filename_falls_back_to_the_xml_name(tmp_path):
    """The xml name is a fallback (``c.xml`` -> ``c``), but without extension ``c.png`` is not found."""
    rig = make_rig(tmp_path)
    report = rig.check([("c.xml", f"<annotation>{VOC_OBJECT}</annotation>")])
    assert report["counts"]["images_matched"] == 1, report["problems"]


# -- CVAT for images -----------------------------------------------------------------------------------
def cvat_doc(images: str, labels: str = "cat dog bird") -> str:
    """A CVAT for images 1.1 file.

    Args:
        images: the ``<image>`` elements.
        labels: label names declared in the meta, separated by spaces.

    Returns:
        The XML text.
    """
    declared = "".join(f"<label><name>{n}</name></label>" for n in labels.split())
    return (
        f"<annotations><version>1.1</version><meta><task><labels>{declared}</labels></task></meta>"
        f"{images}</annotations>"
    )


def cvat_image(name: str, shapes: str) -> str:
    """An ``<image>`` element of 64x48.

    Args:
        name: image file name.
        shapes: the shape elements.

    Returns:
        The XML text.
    """
    return f'<image id="0" name="{name}" width="{W}" height="{H}">{shapes}</image>'


def cvat_points(ring: list[tuple[float, float]]) -> str:
    """CVAT ``points`` attribute text.

    Args:
        ring: ``(x, y)`` in pixels.

    Returns:
        ``"x,y;x,y"``.
    """
    return ";".join(f"{x},{y}" for x, y in ring)


def test_cvat_polygon_import_and_edit(tmp_path):
    rig = make_rig(tmp_path, task="segmentation")
    shape = '<polygon label="{c}" source="manual" occluded="0" points="{p}" z_order="0"/>'
    v1 = cvat_doc(
        cvat_image(
            "a.png",
            shape.format(c="cat", p=cvat_points(RING_A)) + shape.format(c="dog", p=cvat_points(RING_B)),
        )
        + cvat_image("b.png", shape.format(c="bird", p="1.5,2.25;30.75,3;20,40.5"))
    )
    rig.load([("c.xml", v1)])
    same_images(
        rig.stored(),
        {
            "a.png": [poly("cat", [RING_A]), poly("dog", [RING_B])],
            "b.png": [poly("bird", [[(1.5, 2.25), (30.75, 3), (20, 40.5)]])],
            "c.png": None,
            "d.png": None,
            "e.png": None,
        },
        "cvat polygon v1",
    )
    moved = [(10, 5), (40, 8), (51, 31), (20, 40)]
    v2 = cvat_doc(cvat_image("a.png", shape.format(c="cat", p=cvat_points(moved))))
    rig.load([("c.xml", v2)])
    same_images(
        rig.stored(),
        {"a.png": [poly("cat", [moved])], "b.png": None, "c.png": None, "d.png": None, "e.png": None},
        "cvat polygon v2",
    )


def test_cvat_points_occluded_and_skeleton(tmp_path):
    rig = make_rig(tmp_path, task="keypoints")
    skeleton = (
        '<skeleton label="cat" occluded="0"><points label="nose" outside="0" occluded="0" points="10,10"/>'
        '<points label="left" outside="0" occluded="1" points="20,30"/>'
        '<points label="right" outside="1" occluded="0" points="0,0"/></skeleton>'
    )
    points = '<points label="dog" occluded="1" points="40,5;50,6;45,40"/>'
    rig.load([("c.xml", cvat_doc(cvat_image("a.png", skeleton) + cvat_image("b.png", points)))])
    got = rig.stored()
    assert flat(got["a.png"][0].keypoints) == pytest.approx(
        flat([[10 / W, 10 / H, 2], [20 / W, 30 / H, 1], [0, 0, 0]])
    )
    # the annotator's box around the visible points, with its margin (#4374)
    assert flat(got["a.png"][0].bbox) == pytest.approx(pose_box(got["a.png"][0].keypoints))
    x, y, w, h = got["a.png"][0].bbox
    tight = rel_box(10, 10, 10, 20)
    assert x < tight[0] and y < tight[1] and x + w > tight[0] + tight[2] and y + h > tight[1] + tight[3]
    assert flat(got["b.png"][0].keypoints) == pytest.approx(
        flat([[40 / W, 5 / H, 1], [50 / W, 6 / H, 1], [45 / W, 40 / H, 1]])
    )


def test_cvat_tags_are_image_classes(tmp_path):
    rig = make_rig(tmp_path, task="classification")
    xml = cvat_doc(
        cvat_image("a.png", '<tag label="cat" source="manual"/>')
        + cvat_image("b.png", '<tag label="dog" source="manual"/>')
        + cvat_image("c.png", "")
    )
    rig.load([("c.xml", xml)])
    got = rig.stored()
    assert [lb.label for lb in got["a.png"]] == ["cat"] and [lb.label for lb in got["b.png"]] == ["dog"]
    assert got["a.png"][0].bbox is None


def test_cvat_rotated_box_is_imported_as_its_enclosing_box(tmp_path):
    """A CVAT box with ``rotation`` has xtl/ytl/xbr/ybr of the UNROTATED rectangle (#359, #520)."""
    rig = make_rig(tmp_path)
    shape = (
        '<box label="cat" occluded="0" source="manual" xtl="10" ytl="10" xbr="30" ybr="20" '
        'rotation="90.0" z_order="0"/>'
    )
    rig.load([("c.xml", cvat_doc(cvat_image("a.png", shape)))])
    stored = flat(rig.stored()["a.png"][0].bbox)
    assert stored == pytest.approx(rel_box(15, 5, 10, 20))


def test_cvat_unsupported_shapes_and_unlabelled_shapes_are_reported_not_stored(tmp_path):
    rig = make_rig(tmp_path)
    shapes = (
        '<box label="cat" occluded="0" xtl="1" ytl="1" xbr="11" ybr="11"/>'
        '<polyline label="dog" points="1,1;5,5;9,1"/>'
        '<box occluded="0" xtl="2" ytl="2" xbr="12" ybr="12"/>'
    )
    report = rig.check([("c.xml", cvat_doc(cvat_image("a.png", shapes)))])
    assert {"unsupported_shape", "invalid_annotation"} <= {p["code"] for p in report["problems"]}
    rig.load([("c.xml", cvat_doc(cvat_image("a.png", shapes)))])
    same_images(rig.stored(), {"a.png": [box("cat", 1, 1, 10, 10)], **dict.fromkeys(NAMES[1:])}, "cvat")
