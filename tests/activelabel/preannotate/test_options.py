"""Settings of a pre-annotation: the parameters of each kind of model and the class filter (#86)."""

from __future__ import annotations

import math

import pytest

from activelabel.core.errors import CodedError
from activelabel.preannotate import options as po


def names(kind: str) -> list[str]:
    return [o["name"] for o in po.schema(kind)]


def test_each_kind_lists_only_the_parameters_that_apply_to_it() -> None:
    assert names("classification") == ["confidence", "tta", "margin"]
    assert names("detection") == [
        "confidence",
        "tta",
        "tile_size",
        "tile_overlap",
        "tile_full_image",
        "nms_iou",
        "max_detections",
        "class_agnostic_nms",
        "min_size",
    ]
    # no tiles; the confidence from which a keypoint is visible (#1939)
    assert names("keypoints") == [n for n in names("detection") if not n.startswith("tile_")] + [
        "point_threshold"
    ]
    assert names("instance") == [
        "confidence",
        "mask_threshold",
        "tta",
        "tile_size",
        "tile_overlap",
        "tile_full_image",
        "nms_iou",
        "max_detections",
        "class_agnostic_nms",
        "min_size",
        "min_region",
        "simplify",
    ]
    assert names("semantic") == ["confidence", "tta", "min_region", "simplify"]
    assert names("regression") == []  # a predicted value has no confidence (#712)
    assert names("future") == ["confidence"]  # an unknown kind gets the common parameters


def test_the_schema_describes_every_parameter() -> None:
    for kind in po.TTA_KINDS:
        for option in po.schema(kind):
            assert option["level"] in ("basic", "advanced")
            assert option["type"] in ("float", "int", "bool")
            if option["type"] != "bool":
                assert option["min"] <= option["default"] <= option["max"] and option["step"] > 0


def test_the_default_confidence_is_low_for_every_kind() -> None:
    """A classifier's scores sit just above chance when trained on few images: 0.5 left every image empty."""
    assert po.resolve("classification", None)["confidence"] == 0.25
    assert po.resolve("detection", {})["confidence"] == 0.25


def test_resolve_fills_the_defaults_and_keeps_the_values_sent() -> None:
    got = po.resolve("detection", {"nms_iou": 0.7, "max_detections": 20.0, "class_agnostic_nms": True})
    assert got == {
        "confidence": 0.25,
        "tta": False,
        "tile_size": 0,
        "tile_overlap": 0.2,
        "tile_full_image": True,
        "nms_iou": 0.7,
        "max_detections": 20,
        "class_agnostic_nms": True,
        "min_size": 0.0,
    }
    assert isinstance(got["max_detections"], int)


@pytest.mark.parametrize(
    ("kind", "given", "code"),
    [
        ("classification", {"nms_iou": 0.5}, "option_unknown"),
        ("detection", {"confidence": 0.0}, "option_range"),
        ("detection", {"confidence": 1.0}, "option_range"),
        ("detection", {"max_detections": 0}, "option_range"),
        ("detection", {"max_detections": 2.5}, "option_not_whole"),
        ("detection", {"nms_iou": "high"}, "option_not_number"),
        ("detection", {"nms_iou": True}, "option_not_number"),
        ("detection", {"nms_iou": math.nan}, "option_not_number"),
        ("detection", {"class_agnostic_nms": 1}, "option_not_bool"),
        ("instance", {"mask_threshold": 0.95}, "option_range"),
        ("keypoints", {"point_threshold": 1.0}, "option_range"),
        ("semantic", {"tta": "yes"}, "option_not_bool"),
    ],
)
def test_resolve_refuses_wrong_values_with_a_code(kind: str, given: dict, code: str) -> None:
    with pytest.raises(CodedError) as error:
        po.resolve(kind, given)
    assert error.value.code == code


def test_a_range_error_names_the_option_and_its_limits() -> None:
    with pytest.raises(CodedError) as error:
        po.resolve("semantic", {"simplify": 0.5})
    assert error.value.params == {"option": "simplify", "min": 0.0, "max": 0.05}


def test_a_trained_model_lists_its_classes_and_which_the_project_lost() -> None:
    card = {"classes": ["cat", "dog", "cat"]}
    assert po.model_classes(card, ["cat"]) == [
        {"name": "cat", "in_project": True},
        {"name": "dog", "in_project": False},
    ]


def test_a_public_model_lists_the_project_classes_its_categories_map_to() -> None:
    card = {"source": "public", "mapping": {"person": "pedestrian", "car": "vehicle", "truck": "vehicle"}}
    assert [c["name"] for c in po.model_classes(card, ["pedestrian", "vehicle"])] == ["pedestrian", "vehicle"]


def test_resolve_classes() -> None:
    available = po.model_classes({"classes": ["a", "b", "c"]}, ["a", "b"])
    assert po.resolve_classes(available, None) == ["a", "b"]
    assert po.resolve_classes(available, ["b", "a"]) == ["a", "b"]  # the model's order
    for chosen, code in (
        (["c"], "class_not_in_model"),
        (["x"], "class_not_in_model"),
        ([], "no_class_selected"),
    ):
        with pytest.raises(CodedError) as error:
            po.resolve_classes(available, chosen)
        assert error.value.code == code


def test_the_range_is_checked_on_the_value_sent_like_the_form_does() -> None:
    """#663: 0.9990004 was rounded to 0.999 first and accepted, while the form refused it."""
    with pytest.raises(CodedError) as info:
        po.resolve("detection", {"confidence": 0.9990004})
    assert info.value.code == "option_range"
    assert (
        po.resolve("detection", {"confidence": 0.1234567})["confidence"] == 0.123457
    )  # still rounded when kept


def _public_card(public: str) -> dict:
    """Build the card of a public model.

    Args:
        public: Key of the public model.

    Returns:
        The model card.
    """
    return {"source": "public", "public": public}


def test_an_open_vocabulary_public_model_starts_from_its_calibrated_confidence() -> None:
    card = _public_card
    assert po.suggested_confidence(card("owlvit_base_patch32")) == 0.1
    assert po.suggested_confidence(card("owlv2_base_patch16_ensemble")) == 0.25
    assert po.suggested_confidence(card("grounding_dino_tiny")) == 0.3
    assert po.suggested_confidence(card("coco_fasterrcnn_resnet50_v2")) is None
    assert po.suggested_confidence({**card("owlv2_base_patch16_ensemble"), "suggested_threshold": 0.4}) == 0.4


def test_the_suggested_confidence_of_a_model_card() -> None:
    assert po.suggested_confidence({"suggested_threshold": 0.4234}) == 0.423
    assert po.suggested_confidence({"suggested_threshold": 0.0}) == po.CONFIDENCE_MIN
    assert po.suggested_confidence({"suggested_threshold": 1}) == po.CONFIDENCE_MAX
    for value in (None, True, float("nan"), "0.4"):
        assert po.suggested_confidence({"suggested_threshold": value}) is None
    assert po.suggested_confidence({}) is None


def test_a_suggested_confidence_becomes_the_default() -> None:
    confidence = next(o for o in po.schema("detection", 0.42) if o["name"] == "confidence")
    assert confidence["default"] == 0.42 and confidence["suggested"] is True
    plain = next(o for o in po.schema("detection") if o["name"] == "confidence")
    assert plain["default"] == 0.25 and plain["suggested"] is False
    assert po.resolve("detection", {}, 0.42)["confidence"] == 0.42
    assert po.resolve("detection", {"confidence": 0.6}, 0.42)["confidence"] == 0.6  # the person still chooses


def test_an_oriented_box_model_has_the_detection_settings_but_no_tta_nor_tiles() -> None:
    names = {s.name for s in po.specs_for("obb")}
    assert {"confidence", "nms_iou", "max_detections", "class_agnostic_nms", "min_size"} <= names
    assert not names & {"tta", "tile_size", "mask_threshold", "simplify"}


def test_a_regression_model_has_no_parameter_and_writes_targets() -> None:
    """#712: a predicted value has no confidence; only the targets to write are chosen."""
    assert po.specs_for("regression") == [] and po.schema("regression") == []
    assert po.resolve("regression", None) == {}
    with pytest.raises(CodedError) as caught:
        po.resolve("regression", {"confidence": 0.5})
    assert caught.value.code == "option_unknown"
    card = {"model": "reg_resnet18", "classes": ["age", "h"]}
    assert po.model_classes(card, ["age"]) == [
        {"name": "age", "in_project": True},
        {"name": "h", "in_project": False},
    ]


def test_test_time_augmentation_is_off_by_default_and_basic() -> None:
    """#325: an option of every kind that pre-annotates, shown first, never on unless chosen."""
    for kind in po.TTA_KINDS:
        (tta,) = [o for o in po.schema(kind) if o["name"] == "tta"]
        assert tta["type"] == "bool" and tta["default"] is False and tta["level"] == "basic"
        assert po.resolve(kind, None)["tta"] is False
        assert po.resolve(kind, {"tta": True})["tta"] is True
    with pytest.raises(CodedError) as error:
        po.resolve("regression", {"tta": True})
    assert error.value.code == "option_unknown"


def test_the_flip_pairs_come_from_the_project_schema_of_that_many_points() -> None:
    schema = {"names": ["left_eye", "right_eye", "nose"], "flip_pairs": [[0, 1]], "skeleton": []}
    assert po.flip_pairs(schema, 3) == [[0, 1]]
    assert po.flip_pairs(schema, None) == [[0, 1]]  # the card does not say: the project's points
    assert po.flip_pairs(schema, 5) is None  # the schema names other points
    assert po.flip_pairs({**schema, "flip_pairs": None}, 3) is None
    assert po.flip_pairs({"names": [], "flip_pairs": None, "skeleton": []}, None) is None


def test_a_keypoint_tta_needs_the_pairs() -> None:
    with pytest.raises(CodedError) as error:
        po.check_tta("keypoints", {"tta": True}, None)
    assert error.value.code == "tta_needs_flip_pairs"
    po.check_tta("keypoints", {"tta": True}, [])  # defined: no point has a twin
    po.check_tta("keypoints", {"tta": False}, None)
    po.check_tta("detection", {"tta": True}, None)


# -- tiles (#331) ------------------------------------------------------------------------------------------


def test_tiles_are_off_by_default_and_only_for_detection_and_instance_segmentation() -> None:
    for kind in ("detection", "instance"):
        got = po.resolve(kind, None)
        assert (got["tile_size"], got["tile_overlap"], got["tile_full_image"]) == (0, 0.2, True)
    for kind in ("classification", "keypoints", "semantic", "regression"):
        assert "tile_size" not in po.resolve(kind, None)
        with pytest.raises(CodedError) as error:
            po.resolve(kind, {"tile_size": 640})
        assert error.value.code == "tiles_kind_unsupported" and error.value.params == {"kind": kind}


def test_tile_settings_are_checked() -> None:
    assert po.resolve("detection", {"tile_size": 640, "tile_overlap": 0.25})["tile_size"] == 640
    for bad, code in (
        ({"tile_size": -1}, "option_range"),
        ({"tile_size": 5000}, "option_range"),
        ({"tile_size": 64.5}, "option_not_whole"),
        ({"tile_overlap": 0.6}, "option_range"),
        ({"tile_full_image": 1}, "option_not_bool"),
    ):
        with pytest.raises(CodedError) as error:
            po.resolve("instance", bad)
        assert error.value.code == code


def test_a_model_trained_on_tiles_starts_from_its_tiles() -> None:
    card = {"tiling": {"size": 512, "overlap": 0.1, "min_visible": 0.25}}
    trained = po.trained_tiles(card)
    assert trained == {"tile_size": 512, "tile_overlap": 0.1}
    assert po.trained_tiles({}) is None and po.trained_tiles({"tiling": {"size": 0}}) is None
    assert po.trained_tiles({"tiling": "bad"}) is None
    got = po.resolve("detection", None, None, trained)
    assert (got["tile_size"], got["tile_overlap"]) == (512, 0.1)
    assert (
        po.resolve("detection", {"tile_size": 0}, None, trained)["tile_size"] == 0
    )  # the person can stop it
    schema = {o["name"]: o for o in po.schema("detection", None, trained)}
    assert schema["tile_size"]["default"] == 512 and schema["tile_size"]["trained"] is True
    assert schema["tile_overlap"]["trained"] is True and "trained" not in schema["tile_full_image"]
    plain = {o["name"]: o for o in po.schema("detection")}
    assert plain["tile_size"]["default"] == 0 and plain["tile_size"]["trained"] is False
    assert po.resolve("classification", None, None, trained) == po.resolve("classification", None)


def test_an_open_vocabulary_model_lists_every_current_class_of_the_project() -> None:
    card = {"source": "public", "open_vocabulary": True, "mapping": {}, "classes": []}
    names = po.model_classes(card, ["cat", "traffic light"])
    assert names == [{"name": "cat", "in_project": True}, {"name": "traffic light", "in_project": True}]


def test_the_texts_of_a_class_are_split_by_commas_or_lines() -> None:
    assert po.split_prompts(" a traffic light on a pole ,\ntraffic signal\n\n, traffic signal") == [
        "a traffic light on a pole",
        "traffic signal",
    ]
    assert po.split_prompts(["cat", " ", "cat", "a cat"]) == ["cat", "a cat"]
    assert po.split_prompts(" , \n") == []


def test_resolve_prompts_defaults_to_the_class_name_and_checks_the_texts() -> None:
    given = {"traffic light": "a traffic light on a pole, traffic signal", "gone": "x"}
    assert po.resolve_prompts(given, ["cat", "traffic light"]) == {
        "cat": ["cat"],
        "traffic light": ["a traffic light on a pole", "traffic signal"],
    }
    assert po.resolve_prompts(None, ["cat"]) == {"cat": ["cat"]}
    cases = [
        ({"cat": " , "}, "prompt_empty"),
        ({"cat": "x" * (po.PROMPT_MAX + 1)}, "prompt_too_long"),
        ({"cat": [f"cat {i}" for i in range(po.PROMPTS_PER_CLASS + 1)]}, "prompt_too_many"),
    ]
    for wrong, code in cases:
        with pytest.raises(CodedError) as error:
            po.resolve_prompts(wrong, ["cat"])
        assert error.value.code == code and error.value.params["name"] == "cat"
    assert po.resolve_prompts({"cat": "x" * po.PROMPT_MAX}, ["cat"])["cat"] == ["x" * po.PROMPT_MAX]


def _confidence(options: list[dict]) -> dict:
    """The ``confidence`` option of a schema."""
    return next(o for o in options if o["name"] == "confidence")


def test_an_open_vocabulary_model_starts_from_a_lower_confidence_unless_its_validation_suggested_one() -> (
    None
):
    """#1809: a text scores lower than a trained class, so 0.25 found nothing with OWL-ViT."""

    confidence = _confidence
    plain = confidence(po.schema("detection"))
    assert plain["default"] == po.CONFIDENCE_DEFAULT
    opened = confidence(po.schema("detection", open_vocabulary=True))
    assert (opened["default"], opened["suggested"]) == (po.CONFIDENCE_OPEN_VOCABULARY, False)
    assert confidence(po.schema("detection", 0.4, open_vocabulary=True))["default"] == 0.4
    assert po.resolve("detection", None, open_vocabulary=True)["confidence"] == po.CONFIDENCE_OPEN_VOCABULARY
    assert po.resolve("detection", {"confidence": 0.3}, open_vocabulary=True)["confidence"] == 0.3
