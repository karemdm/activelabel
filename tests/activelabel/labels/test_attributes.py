import pytest

from activelabel.core.errors import CodedError
from activelabel.labels import attributes as attrs
from activelabel.labels.attributes import AttributeSpec
from activelabel.labels.model import Label


def specs():
    """The attributes most tests use: a choice and a bool for cars, a number and a text for everything."""
    return [
        AttributeSpec("color", "choice", ["red", "Blue"], "red", ["car"]),
        AttributeSpec("parked", "bool", [], False, ["Car"]),
        AttributeSpec("size", "number", [], 1.0),
        AttributeSpec("note", "text"),
    ]


def code_of(raw, seen=None):
    """The code of the error ``check_attribute`` raises for a definition."""
    with pytest.raises(CodedError) as info:
        attrs.check_attribute(raw, set() if seen is None else seen)
    return info.value.code


@pytest.mark.parametrize(
    ("name", "ok"),
    [
        ("color", True),
        ("a_1", True),
        ("A" * 64, True),
        ("A" * 65, False),
        ("1a", False),
        ("_a", False),
        ("with space", False),
        ("", False),
        ("Confidence", False),
        ("label", False),
        ("TAGS", False),
    ],
)
def test_is_attribute_name(name, ok):
    assert attrs.is_attribute_name(name) is ok


def test_applies_to_ignores_case_and_empty_means_every_class():
    spec = AttributeSpec("color", "text", classes=["Car"])
    assert spec.applies_to("car") and spec.applies_to("CAR") and not spec.applies_to("dog")
    assert AttributeSpec("x", "text").applies_to("anything")


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        (True, True),
        (False, False),
        ("true", True),
        (" Yes ", True),
        ("1", True),
        ("sim", True),
        ("false", False),
        ("0", False),
        ("no", False),
        ("não", False),
        ("nao", False),
        ("", False),
        ("maybe", None),
        (2, None),
        (None, None),
    ],
)
def test_coerce_bool(value, expected):
    assert AttributeSpec("b", "bool").coerce(value) is expected


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        (2, 2.0),
        ("2.5", 2.5),
        (3.5, 3.5),
        (True, None),
        ("abc", None),
        ([1], None),
        ("nan", None),
        (float("inf"), None),
        ("-inf", None),
        (None, None),
    ],
)
def test_coerce_number(value, expected):
    assert AttributeSpec("n", "number").coerce(value) == expected


def test_coerce_choice_is_exact_first_then_ignoring_case():
    spec = AttributeSpec("c", "choice", ["red", "Red", "Blue"])
    assert spec.coerce("Red") == "Red" and spec.coerce("red") == "red"
    assert spec.coerce(" blue ") == "Blue" and spec.coerce("BLUE") == "Blue"
    assert spec.coerce("green") is None and spec.coerce("") is None and spec.coerce(None) is None


def test_coerce_text_has_a_length_and_no_control_characters():
    spec = AttributeSpec("t", "text")
    assert spec.coerce("ok") == "ok" and spec.coerce(7) == "7" and spec.coerce("") == ""
    assert spec.coerce("x" * attrs.MAX_TEXT) == "x" * attrs.MAX_TEXT
    assert spec.coerce("x" * (attrs.MAX_TEXT + 1)) is None
    assert spec.coerce("a\x00b") is None and spec.coerce(None) is None


def test_as_dict_copies_the_lists():
    spec = AttributeSpec("color", "choice", ["a"], "a", ["car"], False)
    data = spec.as_dict()
    assert data == {
        "name": "color",
        "type": "choice",
        "options": ["a"],
        "default": "a",
        "classes": ["car"],
        "mutable": False,
    }
    data["options"].append("b")
    assert spec.options == ["a"]


@pytest.mark.parametrize(
    ("kind", "options", "expected"),
    [
        ("bool", [], False),
        ("number", [], 0.0),
        ("choice", ["x", "y"], "x"),
        ("choice", [], ""),
        ("text", [], ""),
    ],
)
def test_type_default(kind, options, expected):
    assert attrs.type_default(kind, options) == expected


def test_check_attribute_fills_the_defaults_and_cleans_the_classes():
    seen = set()
    raw = {
        "name": " Color ",
        "type": "CHOICE",
        "options": [" red ", "RED", "", "blue"],
        "classes": [" car", "car", ""],
    }
    spec = attrs.check_attribute(raw, seen)
    assert spec == AttributeSpec("Color", "choice", ["red", "blue"], "red", ["car"], True)
    assert seen == {"color"}
    assert attrs.check_attribute({"name": "m", "type": "bool", "mutable": 0}, set()).mutable is False


def test_check_attribute_defaults():
    check = attrs.check_attribute
    assert check({"name": "a", "type": "bool", "default": "true"}, set()).default is True
    assert check({"name": "a", "type": "number", "default": "2"}, set()).default == 2.0
    assert check({"name": "a", "type": "choice", "options": ["x", "Y"], "default": "y"}, set()).default == "Y"
    assert check({"name": "a", "type": "text", "default": "hi"}, set()).default == "hi"
    assert check({"name": "a", "type": "text", "default": ""}, set()).default == ""
    assert check({"name": "a", "type": "number", "default": " "}, set()).default == 0.0  # blank: the type's
    assert check({"name": "a", "type": "bool", "default": None}, set()).default is False


@pytest.mark.parametrize(
    ("raw", "code"),
    [
        ({"name": "1x", "type": "text"}, "attribute_name_invalid"),
        ({"name": None, "type": "text"}, "attribute_name_invalid"),
        ({"name": "x" * 65, "type": "text"}, "attribute_name_invalid"),
        ({"name": "Confidence", "type": "text"}, "attribute_name_reserved"),
        ({"name": "a", "type": "date"}, "attribute_type_invalid"),
        ({"name": "a"}, "attribute_type_invalid"),
        ({"name": "a", "type": "choice"}, "attribute_options_missing"),
        ({"name": "a", "type": "choice", "options": [" ", ""]}, "attribute_options_missing"),
        (
            {"name": "a", "type": "choice", "options": [str(i) for i in range(101)]},
            "attribute_options_missing",
        ),
        ({"name": "a", "type": "choice", "options": ["x" * 101]}, "attribute_option_invalid"),
        ({"name": "a", "type": "choice", "options": ["a\x07"]}, "attribute_option_invalid"),
        ({"name": "a", "type": "number", "default": "abc"}, "attribute_default_invalid"),
        ({"name": "a", "type": "bool", "default": "maybe"}, "attribute_default_invalid"),
        ({"name": "a", "type": "choice", "options": ["x"], "default": "z"}, "attribute_default_invalid"),
    ],
)
def test_check_attribute_refuses(raw, code):
    assert code_of(raw) == code


def test_a_repeated_name_is_refused_ignoring_case():
    seen = set()
    attrs.check_attribute({"name": "Color", "type": "text"}, seen)
    assert code_of({"name": "color", "type": "text"}, seen) == "attribute_name_repeated"


def test_check_attributes():
    assert attrs.check_attributes(None) == [] and attrs.check_attributes([]) == []
    out = attrs.check_attributes([{"name": "a", "type": "bool"}, {"name": "b", "type": "text"}])
    assert [a["name"] for a in out] == ["a", "b"] and out[0]["default"] is False
    with pytest.raises(CodedError) as info:
        attrs.check_attributes([{"name": f"a{i}", "type": "text"} for i in range(attrs.MAX_ATTRIBUTES + 1)])
    assert info.value.code == "too_many_attributes"
    assert len(attrs.check_attributes([{"name": f"a{i}", "type": "text"} for i in range(50)])) == 50
    with pytest.raises(CodedError) as info:
        attrs.check_attributes([{"name": "a", "type": "text"}, {"name": "A", "type": "text"}])
    assert info.value.code == "attribute_name_repeated"


def test_specs_of_reads_what_is_stored_and_skips_what_cannot_be_read():
    assert attrs.specs_of(None) == [] and attrs.specs_of([]) == []
    stored = attrs.check_attributes([{"name": "a", "type": "bool"}])
    assert attrs.specs_of(stored) == [AttributeSpec("a", "bool", [], False, [], True)]
    broken = [{"name": "ok", "type": "text"}, {"name": "1", "type": "text"}, {"name": "OK", "type": "text"}]
    assert [s.name for s in attrs.specs_of(broken)] == ["ok"]


def test_find_is_exact_first_then_ignoring_case():
    found = [AttributeSpec("Color", "text"), AttributeSpec("color", "number")]
    assert attrs.find(found, "color").type == "number" and attrs.find(found, "Color").type == "text"
    assert attrs.find(found, "COLOR").type == "text" and attrs.find(found, "size") is None
    assert attrs.find([], "x") is None


def test_for_class():
    assert [s.name for s in attrs.for_class(specs(), "car")] == ["color", "parked", "size", "note"]
    assert [s.name for s in attrs.for_class(specs(), "dog")] == ["size", "note"]


def test_clean_values_keeps_defined_typed_non_default_values_of_the_class():
    values = {
        "COLOR": "blue",  # spelling of the project, option as spelled
        "parked": "true",
        "size": 1,  # the default (1.0): dropped
        "note": "hi",
        "unknown": "x",
        "extra": 3,
    }
    assert attrs.clean_values(specs(), "car", values) == {"color": "Blue", "parked": True, "note": "hi"}
    assert attrs.clean_values(specs(), "dog", values) == {"note": "hi"}  # color and parked are for cars
    assert attrs.clean_values(specs(), "car", {"color": "green", "size": "big", "note": "a\x00"}) is None
    assert attrs.clean_values(specs(), "car", {"color": "red"}) is None  # the default
    assert attrs.clean_values(specs(), "car", None) is None and attrs.clean_values(specs(), "car", {}) is None
    assert attrs.clean_values([], "car", {"color": "red"}) is None


def test_clean_label_returns_the_same_label_when_nothing_changes():
    plain = Label("car", bbox=[0, 0, 1, 1])
    assert attrs.clean_label(specs(), plain) is plain
    kept = Label("car", bbox=[0, 0, 1, 1], attributes={"color": "Blue"})
    assert attrs.clean_label(specs(), kept) is kept


def test_clean_label_copies_with_the_cleaned_values():
    label = Label("car", bbox=[0, 0, 1, 1], attributes={"color": "blue", "size": 1.0, "zzz": 1}, score=0.5)
    cleaned = attrs.clean_label(specs(), label)
    assert cleaned is not label and cleaned.attributes == {"color": "Blue"} and cleaned.score == 0.5
    assert label.attributes["zzz"] == 1  # the original is untouched
    assert attrs.clean_label(specs(), Label("car", attributes={"size": 1.0})).attributes is None


def test_effective_values_fill_the_defaults_in_order_for_the_class():
    full = attrs.effective_values(specs(), "car", {"color": "Blue"})
    assert full == {"color": "Blue", "parked": False, "size": 1.0, "note": ""}
    assert list(full) == ["color", "parked", "size", "note"]
    assert attrs.effective_values(specs(), "dog", {"color": "Blue", "note": "x"}) == {
        "size": 1.0,
        "note": "x",
    }
    assert attrs.effective_values(specs(), "dog", None) == {"size": 1.0, "note": ""}
    assert attrs.effective_values([], "dog", {"a": 1}) == {}


@pytest.mark.parametrize(
    ("value", "text"),
    [(True, "true"), (False, "false"), (2.0, "2"), (2.5, "2.5"), (-0.0, "0"), ("hi", "hi"), ("", "")],
)
def test_as_text(value, text):
    assert attrs.as_text(value) == text


def test_infer_specs_guesses_the_types_and_lists_the_classes():
    found = {
        "ok": {"car": [True], "bus": [False, None]},
        "age": {"car": [1, 2.5]},
        "color": {"car": ["red"], "bus": [3]},
        "mixed": {"car": [True, 1]},
        "bad name": {"car": ["x"]},
        "confidence": {"car": [0.5]},
        "Ok": {"car": ["x"]},  # the name is already taken (ignoring case)
    }
    out = attrs.infer_specs(found)
    assert [(a["name"], a["type"], a["classes"]) for a in out] == [
        ("ok", "bool", ["bus", "car"]),
        ("age", "number", ["car"]),
        ("color", "text", ["bus", "car"]),
        ("mixed", "text", ["car"]),
    ]
    assert attrs.infer_specs({}) == []


def test_merge_specs_adds_new_attributes_and_widens_the_classes():
    current = attrs.check_attributes(
        [
            {"name": "color", "type": "text", "classes": ["car"]},
            {"name": "size", "type": "number", "classes": ["car"]},
            {"name": "all", "type": "bool"},
            {"name": "keep", "type": "text", "classes": ["car"]},
        ]
    )
    found = attrs.check_attributes(
        [
            {"name": "COLOR", "type": "bool", "classes": ["bus", "CAR"]},  # keeps the project's definition
            {"name": "size", "type": "number"},  # for every class: the project's one becomes that
            {"name": "all", "type": "bool", "classes": ["car"]},  # the project's is already for all
            {"name": "keep", "type": "text"},
            {"name": "new", "type": "text", "classes": ["dog"]},
        ]
    )
    merged = attrs.merge_specs(current, found)
    assert [(a["name"], a["type"], a["classes"]) for a in merged] == [
        ("color", "text", ["car", "bus"]),
        ("size", "number", []),
        ("all", "bool", []),
        ("keep", "text", []),
        ("new", "text", ["dog"]),
    ]
    assert [a["name"] for a in attrs.merge_specs(None, found)] == ["COLOR", "size", "all", "keep", "new"]
    assert attrs.merge_specs(current, []) == current
    assert current[0]["classes"] == ["car"]  # the input is not changed
