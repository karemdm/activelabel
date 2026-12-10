"""Shared helpers of the own model tests (own_models, own_files)."""

from __future__ import annotations

from typing import Any

import pytest

from activelabel.training.models.own_models import OwnModelError


def code_of(call: Any, *args: Any, **kwargs: Any) -> str:
    """The code of the OwnModelError a call raises.

    Args:
        call: the function to call.
        *args: its positional arguments.
        **kwargs: its keyword arguments.

    Returns:
        The ``code`` of the raised error.
    """
    with pytest.raises(OwnModelError) as caught:
        call(*args, **kwargs)
    return caught.value.code
