"""The keypoint schema: names, left/right pairs and skeleton (#315)."""

import pytest

from activelabel.core.errors import CodedError
from activelabel.labels import keypoints as kp


def _code(fn, *args):
    with pytest.raises(CodedError) as info:
        fn(*args)
    return info.value.code


def test_default_names_are_the_ones_the_export_always_used():
    assert kp.default_names(3) == ["kp1", "kp2", "kp3"]
    assert kp.default_names(0) == []


def test_names_are_stripped_and_kept_in_order():
    assert kp.check_names([" nose ", "left_eye"]) == ["nose", "left_eye"]
    assert kp.check_names([]) == []


@pytest.mark.parametrize(
    ("names", "code"),
    [
        ("nose", "keypoint_name_invalid"),
        ([""], "keypoint_name_invalid"),
        (["a", "  "], "keypoint_name_invalid"),
        ([3], "keypoint_name_invalid"),
        (["a\x00b"], "keypoint_name_invalid"),
        (["x" * 101], "keypoint_name_too_long"),
        (["Eye", "eye"], "keypoint_name_repeated"),
        ([str(i) for i in range(kp.MAX_POINTS + 1)], "too_many_keypoints"),
    ],
)
def test_bad_names_are_refused_with_a_code(names, code):
    assert _code(kp.check_names, names) == code


def test_pairs_are_checked_against_the_number_of_points():
    assert kp.check_flip_pairs(None, 4) is None
    assert kp.check_flip_pairs([], 4) == []
    assert kp.check_flip_pairs([(0, 1), [3, 2]], 4) == [[0, 1], [3, 2]]
    for bad in (
        [[0, 4]],
        [[0, 0]],
        [[0, 1], [1, 2]],
        [[0, 1], [1, 0]],
        [[0]],
        [["0", 1]],
        [[True, 1]],
        "x",
        [[-1, 1]],
    ):
        assert _code(kp.check_flip_pairs, bad, 4) == "keypoint_pairs_invalid", bad
    assert _code(kp.check_flip_pairs, [[0, 1]], 0) == "keypoint_pairs_invalid"


def test_skeleton_lines_may_share_points_but_not_repeat():
    assert kp.check_skeleton([[0, 1], [1, 2], [2, 0]], 3) == [[0, 1], [1, 2], [2, 0]]
    assert _code(kp.check_skeleton, [[0, 1], [1, 0]], 3) == "keypoint_skeleton_invalid"
    assert _code(kp.check_skeleton, [[0, 3]], 3) == "keypoint_skeleton_invalid"
    assert _code(kp.check_skeleton, None, 3) == "keypoint_skeleton_invalid"


def test_check_schema_needs_names_for_pairs_and_lines():
    assert kp.check_schema(["a", "b"], [[0, 1]], [[0, 1]]) == (["a", "b"], [[0, 1]], [[0, 1]])
    assert kp.check_schema([], None, []) == ([], None, [])
    assert _code(kp.check_schema, [], [[0, 1]], []) == "keypoint_pairs_invalid"
    assert _code(kp.check_schema, ["a"], None, [[0, 1]]) == "keypoint_skeleton_invalid"


def test_flip_idx_swaps_the_pairs_and_leaves_the_others():
    assert kp.flip_idx(5, [[1, 2], [3, 4]]) == [0, 2, 1, 4, 3]
    assert kp.flip_idx(3, None) == [0, 1, 2]
    assert kp.flip_idx(2, [[0, 5]]) == [0, 1]  # a pair outside the points is ignored


def test_pairs_from_a_yolo_flip_idx():
    assert kp.pairs_from_flip_idx([0, 2, 1, 4, 3]) == [[1, 2], [3, 4]]
    assert kp.pairs_from_flip_idx([0, 1]) == []
    assert kp.pairs_from_flip_idx([1, 2, 0]) is None  # a rotation, not swaps
    assert kp.pairs_from_flip_idx([0, 0]) is None
    assert kp.pairs_from_flip_idx("x") is None
    assert kp.pairs_from_flip_idx([True, 0]) is None


def test_pairs_inferred_from_the_names():
    coco = ["nose", "left_eye", "right_eye", "left_ear", "right_ear"]
    assert kp.infer_pairs(coco) == [[1, 2], [3, 4]]
    assert kp.infer_pairs(["eye_L", "eye_R", "mouth"]) == [[0, 1]]
    assert kp.infer_pairs(["L-wrist", "R-wrist", "l ankle", "r ankle"]) == [[0, 1], [2, 3]]
    assert kp.infer_pairs(["left_eye", "right_nose"]) == []  # no twin of the same part
    assert kp.infer_pairs(["left_hand"]) == []
    portuguese = ["nariz", "olho_esquerdo", "olho_direito", "mão_esquerda", "mão_direita"]
    assert kp.infer_pairs(portuguese) == [[1, 2], [3, 4]]
    assert kp.infer_pairs(["esquerdo_pe", "direito_pe"]) == [[0, 1]]
    assert kp.infer_pairs(["a", "b", "c"]) == []
    assert kp.infer_pairs([]) == []


def test_coco_skeleton_is_one_based():
    assert kp.from_coco_skeleton([[1, 2], [2, 3]], 3) == [[0, 1], [1, 2]]
    assert kp.from_coco_skeleton([[1, 2], [2, 1], [1, 9], [3, 3], [1], "x", [True, 2]], 3) == [[0, 1]]
    assert kp.from_coco_skeleton(None, 3) == []
    assert kp.skeleton_for_coco([[0, 1], [1, 2]]) == [[1, 2], [2, 3]]


def test_schema_for_is_used_only_when_it_names_that_many_points():
    stored = {"names": ["a", "b"], "flip_pairs": [[0, 1]], "skeleton": [[0, 1]]}
    assert kp.schema_for(stored, 2) == stored
    assert kp.schema_for(stored, 3) == {"names": ["kp1", "kp2", "kp3"], "flip_pairs": None, "skeleton": []}
    assert kp.schema_for(None, 1) == {"names": ["kp1"], "flip_pairs": None, "skeleton": []}
    assert kp.schema_for({"names": ["a"]}, 1) == {"names": ["a"], "flip_pairs": None, "skeleton": []}


SVG = (
    '<line x1="1" y1="1" x2="2" y2="2" data-type="edge" data-node-from="2" data-node-to="1"></line>'
    '<line x1="1" y1="1" x2="3" y2="3" data-type="edge" data-node-from="3" data-node-to="2"></line>'
    '<line data-type="edge" data-node-from="1" data-node-to="2"></line>'
    '<circle data-type="element node" data-node-id="1" data-label-name="head"></circle>'
    '<circle data-type="element node" data-node-id="2" data-label-name="neck"></circle>'
    '<circle data-type="element node" data-node-id="3" data-label-name="tail"></circle>'
)


def _rows():
    return [
        {"id": 5, "name": "body", "type": "skeleton", "svg": SVG},
        {"id": 8, "name": "tail", "type": "points", "parent_id": 5},
        {"id": 6, "name": "head", "type": "points", "parent_id": 5},
        {"id": 7, "name": "neck", "type": "points", "parent_id": 5},
        {"id": 9, "name": "car", "type": "rectangle"},
    ]


def test_cvat_skeleton_gives_the_names_in_sublabel_order_and_the_lines():
    names, edges = kp.cvat_schema(_rows())
    assert names == ["head", "neck", "tail"]  # by ascending id, the order the sync writes the points in
    assert edges == [[1, 0], [2, 1]]  # the repeated line (1-2 again) is dropped


def test_cvat_without_a_skeleton_or_with_a_bare_one_gives_nothing():
    assert kp.cvat_schema([{"id": 1, "name": "car", "type": "rectangle"}]) == ([], [])
    assert kp.cvat_schema([{"id": 1, "name": "body", "type": "skeleton", "svg": ""}]) == ([], [])
    assert kp.cvat_schema([]) == ([], [])


def test_cvat_skeleton_without_a_drawing_still_names_the_points():
    rows = [{"id": 1, "name": "body", "type": "skeleton"}, {"id": 2, "name": "a", "parent_id": 1}]
    assert kp.cvat_schema(rows) == (["a"], [])


def test_sigmas_follow_the_schema_then_coco_then_the_default():
    """#878: the OKS tolerance of each point does not depend on how many points there are."""
    assert kp.sigmas_for(None, 3) == [kp.DEFAULT_SIGMA] * 3
    assert kp.sigmas_for({"names": ["a", "b"]}, 2) == [kp.DEFAULT_SIGMA] * 2
    body = {"names": [n.replace("_", " ").title() for n in kp.COCO_BODY]}  # "Left Eye" is COCO's left_eye
    assert kp.sigmas_for(body, 17) == list(kp.COCO_SIGMAS)
    assert kp.sigmas_for({"names": ["a", "b"], "sigmas": [0.1, 0.02]}, 2) == [0.1, 0.02]
    for wrong in ([0.1], [0.1, 0], [0.1, "x"], [0.1, True], "0.1"):
        assert kp.sigmas_for({"names": ["a", "b"], "sigmas": wrong}, 2) == [kp.DEFAULT_SIGMA] * 2


def test_the_skeleton_drawing_sent_to_cvat_reads_back_with_names_or_with_sublabel_ids():
    svg = kp.cvat_skeleton_svg(["nose", 'a "b"', "c"], [[0, 1], [0, 2], [1, 9]])
    rows = [
        {"id": 1, "name": "body", "type": "skeleton", "svg": svg},
        {"id": 2, "name": "nose", "parent_id": 1},
        {"id": 3, "name": 'a "b"', "parent_id": 1},
        {"id": 4, "name": "c", "parent_id": 1},
    ]
    assert svg.count("<circle") == 3 and svg.count("<line") == 2  # a line to a point it lacks is left out
    assert kp.cvat_schema(rows) == (["nose", 'a "b"', "c"], [[0, 1], [0, 2]])
    stored = svg.replace('data-label-name="nose"', 'data-label-id="2"').replace(
        'data-label-name="c"', 'data-label-id="4"'
    )
    assert kp.cvat_schema([{**rows[0], "svg": stored}, *rows[1:]])[1] == [[0, 1], [0, 2]]  # as CVAT keeps it
