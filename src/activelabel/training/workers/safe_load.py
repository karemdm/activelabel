"""Open a PyTorch checkpoint without running code from it (training environment, #1658).

A ``best.pt`` may come from someone else: a model package or a project package imported into a project. A
pickle can call any function while it is read, so no checkpoint is opened with ``weights_only=False``:

- the names the file asks to load are listed first (``torch.serialization.get_unsafe_globals_in_checkpoint``);
- only network layer classes of ``ultralytics.nn`` and ``torch.nn`` (subclasses of ``torch.nn.Module``) and
  the plain values of :data:`PLAIN_GLOBALS` (Ultralytics' settings namespace, numpy's scalars and arrays, as
  in the random state of ``last.pt``, and the torchvision image transforms an Ultralytics classifier keeps)
  are allowed; any other name refuses the file;
- the file is then read with ``torch.load(weights_only=True)`` and those names allowed.

A checkpoint written by ActiveLabel's own training (``state_dict``, settings, the state of the optimizer and
of the random generators) names nothing else, so it opens the same way. An Ultralytics checkpoint that
Ultralytics reads by itself afterwards (to export or resume it) is checked with :func:`check_globals` first.
"""

from __future__ import annotations

import importlib
from pathlib import Path
from typing import Any

import numpy as np
import torch

#: Prefixes of the modules whose network layer classes a checkpoint may name.
LAYER_MODULES = ("ultralytics.nn.", "torch.nn.")
#: Other names a checkpoint may name: Ultralytics' settings namespace, numpy's scalars, types and arrays, and
#: the torchvision transforms an Ultralytics classifier keeps in ``model.transforms`` (classes whose
#: unpickling only sets their settings).
PLAIN_GLOBALS = (
    "ultralytics.utils.IterableSimpleNamespace",
    "numpy.core.multiarray.scalar",
    "numpy._core.multiarray.scalar",
    "numpy.core.multiarray._reconstruct",
    "numpy._core.multiarray._reconstruct",
    "numpy.ndarray",
    "numpy.dtype",
    "torchvision.transforms.transforms.Compose",
    "torchvision.transforms.transforms.Resize",
    "torchvision.transforms.transforms.CenterCrop",
    "torchvision.transforms.transforms.ToTensor",
    "torchvision.transforms.transforms.Normalize",
    "torchvision.transforms.functional.InterpolationMode",
)
#: numpy's dtype classes (``numpy.dtypes.Float64DType``...): a numpy value names ``numpy.dtype``
#: and the unpickler then meets its class, which ``get_unsafe_globals_in_checkpoint`` does not list.
NUMPY_DTYPES = sorted({type(np.dtype(code)) for code in np.typecodes["All"]}, key=str)
#: Start of the message of a refused checkpoint.
REFUSED = "The weights of this model ask to run code that is not allowed, so they are not opened"


def allowed_global(name: str) -> Any:
    """The object a checkpoint may name, or ``None`` when it may not.

    Args:
        name: ``module.Name`` as listed by ``torch.serialization.get_unsafe_globals_in_checkpoint``.

    Returns:
        A network layer class (a ``torch.nn.Module`` subclass) of ``ultralytics.nn`` or ``torch.nn``, a numpy
        dtype class (``numpy.dtypes.*DType``) or one of ``PLAIN_GLOBALS``; ``None`` for anything else (a
        function, another module...).
    """
    module_name, _, attribute = name.rpartition(".")
    dtype_class = module_name == "numpy.dtypes" and attribute.endswith("DType")
    if not module_name or not (name in PLAIN_GLOBALS or dtype_class or name.startswith(LAYER_MODULES)):
        return None
    try:
        found = getattr(importlib.import_module(module_name), attribute, None)
    except ImportError:
        return None
    if name in PLAIN_GLOBALS:
        return found
    if dtype_class:
        return found if isinstance(found, type) and found.__module__.startswith("numpy") else None
    return found if isinstance(found, type) and issubclass(found, torch.nn.Module) else None


def check_globals(path: Path | str) -> list[Any]:
    """The objects a checkpoint names, all of them allowed.

    Args:
        path: the ``.pt`` file.

    Returns:
        The allowed objects (to pass to ``torch.serialization.safe_globals``).

    Raises:
        ValueError: the file is not a checkpoint written by ``torch.save``, or names something that is not
            allowed (see the module docstring).
    """
    try:
        names = torch.serialization.get_unsafe_globals_in_checkpoint(str(path))
    except Exception as exc:  # noqa: BLE001 - an old pickle or a damaged file: never unpickled
        raise ValueError(f"These are not valid model weights: {str(exc).splitlines()[0][:200]}") from None
    allowed = {name: allowed_global(name) for name in names}
    refused = sorted(name for name, found in allowed.items() if found is None)
    if refused:
        raise ValueError(f"{REFUSED}: {', '.join(refused[:5])}.")
    return list(allowed.values())


def load_checkpoint(path: Path | str) -> Any:
    """Read a checkpoint with ``weights_only=True``, allowing only the names of :func:`allowed_global`.

    Args:
        path: the ``.pt`` file.

    Returns:
        What the file holds (for ActiveLabel's ``best.pt``: ``state_dict`` and the settings of the model).

    Raises:
        ValueError: the file names something that is not allowed, or cannot be read as weights.
    """
    allowed = check_globals(path)
    if np.dtype in allowed:
        allowed += NUMPY_DTYPES
    try:
        with torch.serialization.safe_globals(allowed):
            return torch.load(path, map_location="cpu", weights_only=True)
    except Exception as exc:  # noqa: BLE001 - the restricted unpickler refuses what it does not know
        lines = [line for line in str(exc).splitlines() if line.strip()]
        hits = [line for line in lines if "got" in line or "Unsupported" in line]
        reason = (hits or lines or [""])[0]
        raise ValueError(f"{REFUSED}: {reason[:200]}") from None


def load_ultralytics(path: Path) -> dict[str, Any]:
    """Read an Ultralytics checkpoint, allowing only network layer classes (see the module docstring).

    Args:
        path: the ``.pt`` file.

    Returns:
        The checkpoint (``model`` or ``ema`` is the network).

    Raises:
        ValueError: the file names something that is not allowed, or holds no network.
    """
    data = load_checkpoint(path)
    if not isinstance(data, dict) or not isinstance(data.get("ema") or data.get("model"), torch.nn.Module):
        raise ValueError("This is not an Ultralytics checkpoint: it holds no network.")
    return data
