"""Heavy packages imported on first use (activelabel.core.lazy)."""

from __future__ import annotations

import copy
import sys

import pytest

from activelabel.core.lazy import LazyModule, LazyName


def test_a_lazy_module_imports_on_the_first_attribute(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delitem(sys.modules, "colorsys", raising=False)
    colorsys = LazyModule("colorsys")
    assert "colorsys" not in sys.modules
    assert colorsys.rgb_to_hsv(1.0, 0.0, 0.0) == (0.0, 1.0, 1.0)
    assert "colorsys" in sys.modules
    assert repr(colorsys) == "<lazy module 'colorsys'>"


def test_a_lazy_name_imports_when_called_or_read(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delitem(sys.modules, "fractions", raising=False)
    fraction = LazyName("fractions", "Fraction")
    assert "fractions" not in sys.modules
    assert fraction(1, 2) + fraction(1, 2) == 1
    assert fraction.from_float(0.5) == fraction(1, 2)
    assert repr(fraction) == "<lazy fractions.Fraction>"


def test_private_attributes_never_import(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delitem(sys.modules, "colorsys", raising=False)
    lazy = LazyModule("colorsys")
    with pytest.raises(AttributeError):
        _ = lazy.__wrapped__
    with pytest.raises(AttributeError):
        _ = LazyName("colorsys", "rgb_to_hsv")._missing
    assert copy.copy(lazy) is not lazy  # copy probes __reduce_ex__ & co. without importing
    assert "colorsys" not in sys.modules


def test_a_missing_attribute_is_an_attribute_error() -> None:
    with pytest.raises(AttributeError):
        _ = LazyModule("colorsys").no_such_function
