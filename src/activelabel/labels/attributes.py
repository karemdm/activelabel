"""Label attributes of a project: what they are, which classes have them, and their values on labels (#702).

A project defines its attributes in ``project.json`` (``attributes``: a list of dicts)::

    {"name": "color", "type": "choice", "options": ["red", "blue"], "default": "red",
     "classes": ["car"], "mutable": true}

* **type**: ``text``, ``number`` (a float), ``bool`` or ``choice`` (one of ``options``);
* **default**: the value of a label that has none (missing: ``""``, ``0``, ``False`` or the first option);
* **classes**: the classes whose labels have the attribute (empty: every class);
* **mutable**: whether the value may change from frame to frame of a CVAT track (CVAT's own flag).

A label keeps its values in ``Label.attributes`` (``{name: value}``, None when it has none). Only values that
differ from the default are stored: a value equal to the default, a value of an attribute the project does not
define (or that does not apply to the label's class) and a value that does not fit the type are dropped by
:func:`clean_values`. So labels made before attributes existed, and labels sent to a tool and brought back
with
every default filled in, are the same labels. :func:`effective_values` gives the values with the defaults, for
showing and exporting.

The names a tool uses for its own fields (``label``, ``confidence``, the pre-annotation's model
``activelabel_model``...) are reserved: they are never project attributes. The functions are pure.
"""

from __future__ import annotations

import math
import re
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field, replace
from typing import Any

from activelabel.core.errors import CodedError
from activelabel.core.textcheck import has_control_characters
from activelabel.labels.model import Label

AttributeValue = str | float | bool
TYPES = ("text", "number", "bool", "choice")
MAX_ATTRIBUTES = 50
MAX_NAME = 64
MAX_OPTIONS = 100
MAX_OPTION = 100
MAX_TEXT = 500
#: Names FiftyOne, CVAT or ActiveLabel already use on a label (compared ignoring case).
RESERVED = frozenset(
    {
        "activelabel_box_fixed",
        "activelabel_holes",
        "activelabel_model",
        "attributes",
        "bounding_box",
        "box",
        "closed",
        "confidence",
        "filled",
        "id",
        "index",
        "instance",
        "keypoints",
        "label",
        "label_id",
        "logits",
        "mask",
        "mask_path",
        "occluded",
        "points",
        "tags",
        "visibility",
    }
)
_NAME = re.compile(r"^[A-Za-z][A-Za-z0-9_]*$")  # a FiftyOne field name and a CVAT attribute name
_TRUE = frozenset({"true", "1", "yes", "sim"})
_FALSE = frozenset({"false", "0", "no", "não", "nao", ""})


def is_attribute_name(name: str) -> bool:
    """Whether a name can be the name of a project attribute (spelling only, not whether a project has it).

    Args:
        name: the name of a field of a label.

    Returns:
        True for letters, digits and ``_`` starting with a letter, at most :data:`MAX_NAME` long and not
        :data:`RESERVED`.
    """
    return bool(_NAME.match(name)) and len(name) <= MAX_NAME and name.lower() not in RESERVED


@dataclass
class AttributeSpec:
    """One attribute of a project.

    Attributes:
        name: letters, digits and ``_``, starting with a letter; unique ignoring case.
        type: one of :data:`TYPES`.
        options: the values a ``choice`` can take, in order (empty for the other types).
        default: the value of a label without one, of the attribute's type.
        classes: the classes whose labels have it; empty for every class.
        mutable: whether a CVAT track may change it from frame to frame.
    """

    name: str
    type: str
    options: list[str] = field(default_factory=list)
    default: AttributeValue = ""
    classes: list[str] = field(default_factory=list)
    mutable: bool = True

    def applies_to(self, class_name: str) -> bool:
        """Whether labels of a class have this attribute.

        Args:
            class_name: the class of the label (compared ignoring case).

        Returns:
            True when the attribute is for every class or ``class_name`` is one of its classes.
        """
        return not self.classes or class_name.lower() in {c.lower() for c in self.classes}

    def coerce(self, value: Any) -> AttributeValue | None:
        """A value as this attribute keeps it, or None when it does not fit the type.

        Args:
            value: the value as read (a CVAT attribute is always text; ``"true"``, ``"2.5"``...).

        Returns:
            ``bool`` for ``bool`` (``true``/``false``, ``1``/``0``, ``yes``/``no``), a finite ``float`` for
            ``number``, the text for ``text`` (at most :data:`MAX_TEXT` characters), the option itself for
            ``choice`` (matched ignoring case); None when it does not fit.
        """
        if value is None:
            return None
        if self.type == "bool":
            if isinstance(value, bool):
                return value
            text = str(value).strip().lower()
            return True if text in _TRUE else False if text in _FALSE else None
        if self.type == "number":
            if isinstance(value, bool):
                return None
            try:
                number = float(value)
            except (TypeError, ValueError):
                return None
            return number if math.isfinite(number) else None
        text = str(value)
        if self.type == "choice":
            return next((o for o in self.options if o == text), None) or next(
                (o for o in self.options if o.lower() == text.strip().lower()), None
            )
        return text if len(text) <= MAX_TEXT and not has_control_characters(text) else None

    def as_dict(self) -> dict[str, Any]:
        """JSON-ready form, as ``project.json`` keeps it.

        Returns:
            ``{name, type, options, default, classes, mutable}``.
        """
        return {
            "name": self.name,
            "type": self.type,
            "options": list(self.options),
            "default": self.default,
            "classes": list(self.classes),
            "mutable": self.mutable,
        }


def type_default(kind: str, options: list[str]) -> AttributeValue:
    """The default of an attribute that was given none.

    Args:
        kind: one of :data:`TYPES`.
        options: the options of a ``choice``.

    Returns:
        ``False`` (bool), ``0.0`` (number), the first option (choice) or ``""`` (text).
    """
    if kind == "bool":
        return False
    if kind == "number":
        return 0.0
    if kind == "choice":
        return options[0] if options else ""
    return ""


def _check_name(name: Any, seen: set[str]) -> str:
    """Check the name of one attribute.

    Args:
        name: the name as given.
        seen: the names (lower case) of the attributes before it; the name is added.

    Returns:
        The name, stripped.

    Raises:
        CodedError: ``attribute_name_invalid``, ``attribute_name_reserved`` or ``attribute_name_repeated``.
    """
    text = str(name or "").strip()
    if not _NAME.match(text) or len(text) > MAX_NAME:  # a reserved name is told apart below
        raise CodedError(
            "attribute_name_invalid",
            f"The attribute name '{text[:30]}' must start with a letter and have only letters, digits and _ "
            f"(max {MAX_NAME} characters).",
            name=text[:30],
            max=MAX_NAME,
        )
    if text.lower() in RESERVED:
        raise CodedError(
            "attribute_name_reserved", f"'{text}' is a name the tools use themselves.", name=text
        )
    if text.lower() in seen:
        raise CodedError("attribute_name_repeated", f"Two attributes are named '{text}'.", name=text)
    seen.add(text.lower())
    return text


def _check_options(name: str, options: Any) -> list[str]:
    """Check the options of a ``choice`` attribute.

    Args:
        name: the attribute (for the messages).
        options: the options as given.

    Returns:
        The options, stripped, empty and repeated ones (ignoring case) left out.

    Raises:
        CodedError: ``attribute_options_missing`` (none, or more than :data:`MAX_OPTIONS`) or
            ``attribute_option_invalid`` (too long or with control characters).
    """
    seen: dict[str, str] = {}
    for option in options or []:
        text = str(option).strip()
        if len(text) > MAX_OPTION or has_control_characters(text):
            raise CodedError(
                "attribute_option_invalid",
                f"An option of '{name}' is too long (max {MAX_OPTION} characters) or has control characters.",
                name=name,
                max=MAX_OPTION,
            )
        if text:
            seen.setdefault(text.lower(), text)
    if not seen or len(seen) > MAX_OPTIONS:
        raise CodedError(
            "attribute_options_missing",
            f"The choice '{name}' needs between 1 and {MAX_OPTIONS} options.",
            name=name,
            max=MAX_OPTIONS,
        )
    return list(seen.values())


def check_attribute(raw: Mapping[str, Any], seen: set[str]) -> AttributeSpec:
    """Check one attribute as the interface or a file gives it.

    Args:
        raw: ``{name, type, options?, default?, classes?, mutable?}``.
        seen: the names (lower case) of the attributes checked before it (the name is added).

    Returns:
        The attribute, cleaned: classes stripped and without repeats, a missing default replaced by the type's
        (:func:`type_default`).

    Raises:
        CodedError: a bad name (see :func:`_check_name`), ``attribute_type_invalid``, bad options (see
            :func:`_check_options`) or ``attribute_default_invalid`` (a default that does not fit the type).
    """
    name = _check_name(raw.get("name"), seen)
    kind = str(raw.get("type") or "").strip().lower()
    if kind not in TYPES:
        raise CodedError(
            "attribute_type_invalid", f"The attribute '{name}' has an unknown type '{kind[:20]}'.", name=name
        )
    options = _check_options(name, raw.get("options")) if kind == "choice" else []
    classes = list(dict.fromkeys(str(c).strip() for c in raw.get("classes") or [] if str(c).strip()))
    spec = AttributeSpec(
        name, kind, options, type_default(kind, options), classes, bool(raw.get("mutable", True))
    )
    given = raw.get("default")
    if given is not None and not (kind != "text" and str(given).strip() == ""):
        value = spec.coerce(given)
        if value is None:
            raise CodedError(
                "attribute_default_invalid",
                f"The default of '{name}' does not fit its type.",
                name=name,
            )
        spec.default = value
    return spec


def check_attributes(raw: Iterable[Mapping[str, Any]] | None) -> list[dict[str, Any]]:
    """Check the attributes of a project, as ``project.json`` keeps them.

    Args:
        raw: the attributes as given (None for none).

    Returns:
        The attributes as dicts (:meth:`AttributeSpec.as_dict`), in their order.

    Raises:
        CodedError: ``too_many_attributes`` or a problem of one attribute (see :func:`check_attribute`).
    """
    items = list(raw or [])
    if len(items) > MAX_ATTRIBUTES:
        raise CodedError(
            "too_many_attributes", f"Too many attributes (max {MAX_ATTRIBUTES}).", max=MAX_ATTRIBUTES
        )
    seen: set[str] = set()
    return [check_attribute(item, seen).as_dict() for item in items]


def specs_of(stored: Iterable[Mapping[str, Any]] | None) -> list[AttributeSpec]:
    """The attributes of a project from what ``project.json`` keeps (already checked).

    Args:
        stored: the ``attributes`` of the project (None or empty for none).

    Returns:
        One :class:`AttributeSpec` per attribute; an entry that cannot be read is left out.
    """
    out: list[AttributeSpec] = []
    seen: set[str] = set()
    for item in stored or []:
        try:
            out.append(check_attribute(item, seen))
        except CodedError:
            continue
    return out


def find(specs: list[AttributeSpec], name: str) -> AttributeSpec | None:
    """The attribute of this name (exactly, else ignoring case).

    Args:
        specs: the attributes of the project.
        name: the name to look for.

    Returns:
        The attribute, or None.
    """
    return next((s for s in specs if s.name == name), None) or next(
        (s for s in specs if s.name.lower() == str(name).lower()), None
    )


def for_class(specs: list[AttributeSpec], class_name: str) -> list[AttributeSpec]:
    """The attributes that labels of a class have.

    Args:
        specs: the attributes of the project.
        class_name: the class.

    Returns:
        The attributes that apply to it, in their order.
    """
    return [s for s in specs if s.applies_to(class_name)]


def clean_values(
    specs: list[AttributeSpec], class_name: str, values: Mapping[str, Any] | None
) -> dict[str, AttributeValue] | None:
    """The values a label of a class keeps: defined, for its class, of the right type, not the default.

    Args:
        specs: the attributes of the project.
        class_name: the class of the label.
        values: the values as read (``{name: value}``), or None.

    Returns:
        ``{attribute name: value}`` under the project's spelling of the name, or None when nothing is left.
    """
    out: dict[str, AttributeValue] = {}
    for name, raw in (values or {}).items():
        spec = find(specs, name)
        if spec is None or not spec.applies_to(class_name):
            continue
        value = spec.coerce(raw)
        if value is not None and value != spec.default:
            out[spec.name] = value
    return out or None


def clean_label(specs: list[AttributeSpec], label: Label) -> Label:
    """A label with only the attribute values it keeps (see :func:`clean_values`).

    Args:
        specs: the attributes of the project.
        label: the label.

    Returns:
        The same label when nothing changes, else a copy with the cleaned values.
    """
    values = clean_values(specs, label.label, label.attributes)
    return label if values == label.attributes else replace(label, attributes=values)


def effective_values(
    specs: list[AttributeSpec], class_name: str, values: Mapping[str, Any] | None
) -> dict[str, AttributeValue]:
    """Every attribute a label of a class has, with its value or the default.

    Args:
        specs: the attributes of the project.
        class_name: the class of the label.
        values: the values the label keeps, or None.

    Returns:
        ``{attribute name: value}`` in the order of the attributes, for those that apply to the class.
    """
    kept = clean_values(specs, class_name, values) or {}
    return {s.name: kept.get(s.name, s.default) for s in for_class(specs, class_name)}


def as_text(value: AttributeValue) -> str:
    """A value as CVAT and the XML formats write it.

    Args:
        value: an attribute value.

    Returns:
        ``true``/``false`` for a bool, the number without a needless ``.0``, else the text.
    """
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value)


def infer_specs(found: Mapping[str, Mapping[str, list[Any]]]) -> list[dict[str, Any]]:
    """Attributes guessed from the values a file holds (a format without attribute definitions, like COCO).

    Args:
        found: ``{attribute name: {class: [values]}}`` as read.

    Returns:
        One attribute per name that is a valid, free name: ``bool`` when every value is a bool, ``number``
        when every value is a number, else ``text`` (also when no value is known); for the classes it was
        found on. Names that cannot be attributes are left out.
    """
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for name, per_class in found.items():
        values = [v for vs in per_class.values() for v in vs if v is not None]
        if values and all(isinstance(v, bool) for v in values):
            kind = "bool"
        elif all(isinstance(v, (int, float)) and not isinstance(v, bool) for v in values):
            kind = "number"
        else:
            kind = "text"
        try:
            spec = check_attribute({"name": name, "type": kind, "classes": sorted(per_class)}, seen)
        except CodedError:
            continue
        out.append(spec.as_dict())
    return out


def merge_specs(
    current: Iterable[Mapping[str, Any]] | None, found: Iterable[Mapping[str, Any]]
) -> list[dict[str, Any]]:
    """The attributes of a project plus the ones a file brought that it does not have yet.

    An attribute the project has keeps its definition; one of the file's classes it lacks is added to its
    classes (unless it is for every class).

    Args:
        current: the attributes of the project.
        found: the attributes read from a file (checked dicts).

    Returns:
        The merged attributes as dicts, the project's first.
    """
    merged = [dict(a) for a in current or []]
    for item in found:
        same = next((a for a in merged if str(a["name"]).lower() == str(item["name"]).lower()), None)
        if same is None:
            merged.append(dict(item))
        elif same.get("classes") and item.get("classes"):
            known = {c.lower() for c in same["classes"]}
            same["classes"] = [*same["classes"], *(c for c in item["classes"] if c.lower() not in known)]
        elif same.get("classes"):
            same["classes"] = []
    return check_attributes(merged)


def cvat_attribute(attr: dict[str, Any], label: str) -> dict[str, Any] | None:
    """One attribute of a CVAT label as a project attribute (None when it cannot be one).

    Args:
        attr: An attribute as ``GET /api/labels`` lists it (``name``, ``input_type``, ``values``,
            ``default_value``, ``mutable``).
        label: The name of the CVAT label that has it (the class it applies to).

    Returns:
        ``{name, type, options, default, classes, mutable}`` checked: ``select`` and ``radio`` are a choice
        (the values are the options), ``checkbox`` a bool, ``number`` a number, anything else a text. A
        default that does not fit the type is left out (the type's own default is used); None when the name
        is not a valid attribute name or a choice has no usable options.
    """
    name = str(attr.get("name", "")).strip()
    if not is_attribute_name(name):
        return None
    kind = {"select": "choice", "radio": "choice", "checkbox": "bool", "number": "number"}.get(
        str(attr.get("input_type", "")), "text"
    )
    raw = {
        "name": name,
        "type": kind,
        "options": [str(v) for v in attr.get("values") or []],
        "classes": [label],
        "mutable": bool(attr.get("mutable", True)),
    }
    for default in (attr.get("default_value"), None):
        try:
            return check_attribute({**raw, "default": default}, set()).as_dict()
        except CodedError:
            continue
    return None


def from_cvat_labels(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The label attributes of a CVAT project, from its labels (#702).

    The same name on several labels is one attribute whose classes are those labels (every class when all
    the labels have it); the first definition of a name wins when the labels disagree about its type. The
    attributes of the sublabels of a skeleton are left out.

    Args:
        rows: Labels as ``GET /api/labels`` lists them (with their ``attributes``).

    Returns:
        The attributes as ``project.json`` keeps them (at most :data:`MAX_ATTRIBUTES`).
    """
    tops = [r for r in rows if r.get("name") and not r.get("parent_id")]
    found: list[dict[str, Any]] = []
    for row in tops:
        for attr in row.get("attributes") or []:
            spec = cvat_attribute(attr, str(row["name"]))
            if spec is None:
                continue
            try:
                found = merge_specs(found, [spec])
            except CodedError:  # more attributes than a project can have
                break
    every = {str(r["name"]).lower() for r in tops}
    for spec in found:
        if {c.lower() for c in spec["classes"]} >= every:
            spec["classes"] = []
    return found
