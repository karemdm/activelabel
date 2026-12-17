"""The attributes of CVAT labels: specs, the visibility attribute and the map between both sides."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, NamedTuple

from activelabel.labels.attributes import (
    AttributeSpec,
    AttributeValue,
    as_text,
    effective_values,
    find,
    for_class,
    is_attribute_name,
)
from activelabel.labels.model import Label

VISIBILITY = "visibility"  # text attribute of a CVAT label: the visibility of each point of a pose


def visibility_spec() -> dict[str, Any]:
    """The attribute spec :data:`VISIBILITY` added to a CVAT label that needs it (a mutable text).

    Returns:
        The attribute as CVAT takes it in the ``attributes`` of a label.
    """
    return {"name": VISIBILITY, "mutable": True, "input_type": "text", "default_value": "", "values": [""]}


def visibility_specs(rows: list[dict[str, Any]]) -> dict[int, int]:
    """The id of the :data:`VISIBILITY` attribute of each CVAT label that has one.

    Args:
        rows: Labels as ``GET /api/labels`` lists them (with their ``attributes``).

    Returns:
        ``{label id: attribute spec id}``.
    """
    out: dict[int, int] = {}
    for row in rows:
        for attr in row.get("attributes") or []:
            if attr.get("name") == VISIBILITY and attr.get("id") is not None:
                out[int(row["id"])] = int(attr["id"])
    return out


NUMBER_RANGE = ["-1000000", "1000000", "0.001"]  # the ``values`` of a CVAT number attribute: min, max, step
INPUT_TYPES = {"text": "text", "number": "number", "bool": "checkbox", "choice": "select"}


def attribute_spec(spec: AttributeSpec) -> dict[str, Any]:
    """The CVAT attribute spec of a project attribute, as CVAT takes it in the ``attributes`` of a label.

    Args:
        spec: The attribute of the project.

    Returns:
        ``name``, ``mutable``, ``input_type`` (text, number, checkbox, select), ``default_value`` and
        ``values`` (the options of a choice, the default of a text or a checkbox, ``[min, max, step]`` of a
        number: :data:`NUMBER_RANGE`).
    """
    default = as_text(spec.default)
    values = {"choice": list(spec.options), "number": list(NUMBER_RANGE)}.get(spec.type, [default])
    return {
        "name": spec.name,
        "mutable": spec.mutable,
        "input_type": INPUT_TYPES[spec.type],
        "default_value": default,
        "values": values,
    }


def attribute_names(rows: list[dict[str, Any]]) -> dict[int, str]:
    """The name of each attribute spec of the CVAT labels that can be a project attribute.

    Args:
        rows: Labels as ``GET /api/labels`` lists them (with their ``attributes``).

    Returns:
        ``{attribute spec id: name}`` for the attributes of top-level labels, without :data:`VISIBILITY` and
        the names a project attribute cannot have (:func:`activelabel.labels.attributes.is_attribute_name`).
    """
    return {
        int(a["id"]): str(a["name"])
        for row in rows
        if not row.get("parent_id")
        for a in row.get("attributes") or []
        if a.get("id") is not None and is_attribute_name(str(a.get("name", "")))
    }


def read_attributes(
    attributes: list[dict[str, Any]] | None, names: dict[int, str] | None
) -> dict[str, AttributeValue] | None:
    """The attribute values of a CVAT shape, tag or track as ``{name: text}``.

    Args:
        attributes: The ``attributes`` of the object (``spec_id`` and ``value``).
        names: The name of each attribute spec (:func:`attribute_names`); None for no attributes.

    Returns:
        The raw values (CVAT keeps text) of the attributes in ``names``, or None when there is none.
    """
    known = names or {}
    out: dict[str, AttributeValue] = {
        known[a["spec_id"]]: str(a.get("value", "")) for a in attributes or [] if a.get("spec_id") in known
    }
    return out or None


class AttrRef(NamedTuple):
    """One attribute of a CVAT label: the id of its spec and whether its value may change in a track."""

    spec_id: int
    mutable: bool


@dataclass
class AttributeMap:
    """The project attributes as the CVAT labels have them, and what is needed to write their values.

    Attributes:
        specs: The attributes of the project.
        refs: For each top-level CVAT label id the spec of each project attribute that applies to its class
            and that the label has, by project attribute name.
    """

    specs: list[AttributeSpec]
    refs: dict[int, dict[str, AttrRef]]

    @classmethod
    def build(cls, rows: list[dict[str, Any]], specs: list[AttributeSpec]) -> AttributeMap:
        """The map for the labels CVAT has (an attribute is found by name, ignoring case).

        Args:
            rows: Labels as ``GET /api/labels`` lists them (with their ``attributes``).
            specs: The attributes of the project.

        Returns:
            The map.
        """
        refs: dict[int, dict[str, AttrRef]] = {}
        for row in rows:
            if row.get("parent_id") or not row.get("name"):
                continue
            have = {
                str(a.get("name", "")).casefold(): a
                for a in row.get("attributes") or []
                if a.get("id") is not None
            }
            found: dict[str, AttrRef] = {}
            for spec in for_class(specs, str(row["name"])):
                attr = have.get(spec.name.casefold())
                if attr is not None:
                    found[spec.name] = AttrRef(int(attr["id"]), bool(attr.get("mutable", True)))
            refs[int(row["id"])] = found
        return cls(specs, refs)

    def effective(
        self, lid: Any, attributes: list[dict[str, Any]], mutable: bool | None = None
    ) -> dict[str, AttributeValue]:
        """The values a CVAT object of a label has for the project attributes, defaults filled in.

        Args:
            lid: The CVAT label id of the object.
            attributes: The ``attributes`` of the object (a value that is missing or does not fit the type
                counts as the default).
            mutable: Only the attributes that are mutable (True) or immutable (False) in CVAT; None for all.

        Returns:
            ``{attribute name: value}`` for the project attributes the label has.
        """
        out: dict[str, AttributeValue] = {}
        for name, ref in self.refs.get(lid, {}).items():
            spec = find(self.specs, name)
            if spec is None or (mutable is not None and ref.mutable != mutable):
                continue
            raw = next((a.get("value") for a in attributes if a.get("spec_id") == ref.spec_id), None)
            value = spec.coerce(raw)
            out[name] = spec.default if value is None else value
        return out

    def payload(self, lid: Any, label: Label) -> list[dict[str, Any]]:
        """The attribute values to write on the CVAT object of a label.

        Args:
            lid: The CVAT label id the object gets.
            label: The label (its values and its class decide).

        Returns:
            One ``{spec_id, value}`` per project attribute of the class that the CVAT label has, with the
            label's value or the default, as text.
        """
        refs = self.refs.get(lid, {})
        values = effective_values(self.specs, label.label, label.attributes)
        return [{"spec_id": refs[n].spec_id, "value": as_text(v)} for n, v in values.items() if n in refs]

    def differs(
        self, old_lid: Any, old: list[dict[str, Any]], new_lid: Any, new: list[dict[str, Any]]
    ) -> bool:
        """Whether two CVAT objects have other values for the project attributes both labels have.

        Args:
            old_lid: The label id of the first object.
            old: Its ``attributes``.
            new_lid: The label id of the second object.
            new: Its ``attributes``.

        Returns:
            True when a value differs (a missing value is the default).
        """
        a, b = self.effective(old_lid, old), self.effective(new_lid, new)
        return any(a[n] != b[n] for n in a.keys() & b.keys())

    def retarget(self, attributes: list[dict[str, Any]], source: Any, target: Any) -> list[dict[str, Any]]:
        """Attribute values of one CVAT label put on another label (same names, the spec ids of the target).

        Args:
            attributes: The values, with the spec ids of ``source``.
            source: The label they belong to.
            target: The label that takes them.

        Returns:
            The values of the project attributes both labels have, with the spec ids of ``target``.
        """
        names = {r.spec_id: n for n, r in self.refs.get(source, {}).items()}
        to = self.refs.get(target, {})
        return [
            {"spec_id": to[names[a["spec_id"]]].spec_id, "value": a["value"]}
            for a in attributes
            if names.get(a["spec_id"]) in to
        ]

    def merged(
        self, old_lid: Any, old: list[dict[str, Any]], new_lid: Any, new: list[dict[str, Any]]
    ) -> list[dict[str, Any]]:
        """The attributes of an object CVAT has with the project attribute values of ``new``.

        Args:
            old_lid: The label id of the object CVAT has.
            old: Its ``attributes``; the ones that are not project attributes of its class are kept.
            new_lid: The label id of the object built from the label.
            new: Its ``attributes`` (see :meth:`payload`).

        Returns:
            The kept ``old`` attributes followed by the values of ``new`` (with the spec ids of ``old_lid``).
        """
        mine = {r.spec_id for r in self.refs.get(old_lid, {}).values()}
        return [a for a in old if a.get("spec_id") not in mine] + self.retarget(new, new_lid, old_lid)

    def split(
        self, lid: Any, attributes: list[dict[str, Any]]
    ) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        """Attribute values divided into the ones of a track and the ones of its keyframes.

        Args:
            lid: The CVAT label id.
            attributes: Values with the spec ids of ``lid``.

        Returns:
            ``(immutable, rest)``: the values of attributes that are immutable in CVAT (they belong to the
            track) and every other value (mutable attributes and attributes that are not the project's).
        """
        fixed = {r.spec_id for r in self.refs.get(lid, {}).values() if not r.mutable}
        return (
            [a for a in attributes if a.get("spec_id") in fixed],
            [a for a in attributes if a.get("spec_id") not in fixed],
        )

    def keyframe(
        self,
        lid: Any,
        wanted: list[dict[str, Any]],
        current: list[dict[str, Any]],
        visibility: int | None,
    ) -> list[dict[str, Any]]:
        """The attributes of a keyframe written from a label: the current ones that stay, then ``wanted``.

        Args:
            lid: The CVAT label id of the track.
            wanted: The values the keyframe must have (mutable project attributes, :data:`VISIBILITY`).
            current: The ``attributes`` the track shows on that frame; the ones that are neither project
                attributes of the label, nor :data:`VISIBILITY`, nor in ``wanted`` are kept.
            visibility: Id of the :data:`VISIBILITY` attribute of the label, or None.

        Returns:
            The attributes of the keyframe.
        """
        taken = {a.get("spec_id") for a in wanted} | {r.spec_id for r in self.refs.get(lid, {}).values()}
        taken.add(visibility)
        return [a for a in current if a.get("spec_id") not in taken] + wanted


def has_mixed_visibility(label: Label) -> bool:
    """Whether a pose has labeled points of both visibilities (1 and 2): only an attribute keeps that.

    Args:
        label: A label.

    Returns:
        True when its labeled points are not all of the same visibility.
    """
    seen = {kp[2] if len(kp) > 2 else 2.0 for kp in label.keypoints or [] if len(kp) <= 2 or kp[2] > 0}
    return len(seen) > 1


def visibility_of(shape: dict[str, Any], count: int, spec: int | None) -> list[float]:
    """Visibility of each point of a CVAT points shape (before "not labeled" corners are applied).

    ``occluded`` makes every point 1. Otherwise the :data:`VISIBILITY` attribute gives one value per
    point (any other text, or a value for another number of points, is ignored); without it every
    point is 2.

    Args:
        shape: A CVAT points shape (or track keyframe).
        count: Number of points of the shape.
        spec: Id of the :data:`VISIBILITY` attribute of the shape's label, or None when it has none.

    Returns:
        ``count`` values, each 1 or 2.
    """
    if shape.get("occluded"):
        return [1.0] * count
    text = next(
        (str(a.get("value", "")) for a in shape.get("attributes") or [] if a.get("spec_id") == spec), ""
    )
    parts = [x.strip() for x in text.split(",")] if spec is not None and text else []
    if len(parts) == count and all(x in ("0", "1", "2") for x in parts):
        return [1.0 if x == "1" else 2.0 for x in parts]
    return [2.0] * count


def visibility_attrs(label: Label, spec: int | None) -> tuple[bool, list[dict[str, Any]]]:
    """``(occluded, attributes)`` of the CVAT points shape of a pose label.

    Args:
        label: A pose label.
        spec: Id of the :data:`VISIBILITY` attribute of its CVAT label, or None when it has none.

    Returns:
        Occluded when every labeled point is 1; the :data:`VISIBILITY` value when they are mixed (and the
        label has the attribute); else not occluded and no attribute.
    """
    kps = label.keypoints or []
    labeled = [kp[2] for kp in kps if len(kp) > 2 and kp[2] > 0]
    if labeled and all(v == 1 for v in labeled):
        return True, []
    if has_mixed_visibility(label) and spec is not None:
        value = ",".join(str(int(kp[2])) if len(kp) > 2 else "2" for kp in kps)
        return False, [{"spec_id": spec, "value": value}]
    return False, []
