"""Open a PyTorch checkpoint without running code from it (training environment, #1658).

A ``best.pt`` may come from someone else: a model package or a project package imported into a project. A
pickle can call any function while it is read, so no checkpoint is opened with ``weights_only=False``:

- the names the file asks to load are listed first (``torch.serialization.get_unsafe_globals_in_checkpoint``);
- only the network classes listed in ``checkpoint_classes.LAYER_CLASSES`` (the layers and networks of the
  catalog's YOLO models, each a subclass of ``torch.nn.Module``; never a whole module, so nothing like
  ``ultralytics.nn.autobackend.AutoBackend``, whose constructor opens other files and addresses) and the
  plain values of ``checkpoint_classes.PLAIN_GLOBALS`` (Ultralytics' settings namespace, numpy's scalars and
  arrays, as in the random state of ``last.pt``, and the torchvision image transforms an Ultralytics
  classifier keeps) are allowed; any other name refuses the file;
- a listed network class must appear only as ``torch.save`` writes it, created empty and filled afterwards
  (``checkpoint_classes.direct_calls``): a file that calls one (``DetectionModel(cfg)`` reads a yaml file or
  address) is refused before anything is built;
- the file is then read with ``torch.load(weights_only=True)`` and those names allowed.

A checkpoint written by ActiveLabel's own training (``state_dict``, settings, the state of the optimizer and
of the random generators) names nothing else, so it opens the same way. An Ultralytics checkpoint that
Ultralytics reads by itself afterwards (to export or resume it) is checked with :func:`check_globals` first.
"""

from __future__ import annotations

import importlib
import zipfile
from pathlib import Path
from typing import Any

import numpy as np
import torch

try:
    from activelabel.training.workers.checkpoint_classes import LAYER_CLASSES, PLAIN_GLOBALS, direct_calls
except ImportError:  # run as a script in the training environment (no ActiveLabel)
    from checkpoint_classes import LAYER_CLASSES, PLAIN_GLOBALS, direct_calls  # type: ignore[no-redef]
try:
    from activelabel.training.workers import run_failures
except ImportError:  # run as a script in the training environment (no ActiveLabel)
    import run_failures  # type: ignore[no-redef]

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
        A network class of ``LAYER_CLASSES`` (when it is a ``torch.nn.Module`` subclass), a numpy dtype class
        (``numpy.dtypes.*DType``) or one of ``PLAIN_GLOBALS``; ``None`` for anything else (a function, another
        class of the same modules such as ``ultralytics.nn.autobackend.AutoBackend``...).
    """
    module_name, _, attribute = name.rpartition(".")
    dtype_class = module_name == "numpy.dtypes" and attribute.endswith("DType")
    if not module_name or not (name in PLAIN_GLOBALS or dtype_class or name in LAYER_CLASSES):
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


def called_classes(path: Path | str) -> list[str]:
    """The network classes a checkpoint calls instead of creating them empty (see the module docstring).

    Args:
        path: the ``.pt`` file.

    Returns:
        ``module.Name(...)`` of each one, sorted; empty for a file written by ``torch.save``.

    Raises:
        ValueError: the file is not a zip of readable pickles.
    """
    try:
        with zipfile.ZipFile(path) as archive:
            pickles = [archive.read(n) for n in archive.namelist() if n.endswith(".pkl")]
        called = set().union(*(direct_calls(data, LAYER_CLASSES) for data in pickles))
    except (zipfile.BadZipFile, OSError, ValueError) as exc:
        raise invalid_weights(exc) from None
    return sorted(f"{name}(...)" for name in called)


def invalid_weights(exc: BaseException) -> run_failures.CodedValueError:
    """The failure for a file that cannot be read as weights.

    Args:
        exc: the error the reading raised.

    Returns:
        A ``ValueError`` with the code ``own_model_weights_invalid`` and the first line of the cause.
    """
    detail = str(exc).splitlines()[0][:200] if str(exc) else type(exc).__name__
    return run_failures.CodedValueError(
        f"These are not valid model weights: {detail}", "own_model_weights_invalid", detail=detail
    )


def check_globals(path: Path | str) -> list[Any]:
    """The objects a checkpoint names, all of them allowed.

    Args:
        path: the ``.pt`` file.

    Returns:
        The allowed objects (to pass to ``torch.serialization.safe_globals``).

    Raises:
        ValueError: the file is not a checkpoint written by ``torch.save``, names something that is not
            allowed or calls a network class (see the module docstring).
    """
    try:
        names = torch.serialization.get_unsafe_globals_in_checkpoint(str(path))
    except Exception as exc:  # noqa: BLE001 - an old pickle or a damaged file: never unpickled
        raise invalid_weights(exc) from None
    allowed = {name: allowed_global(name) for name in names}
    refused = sorted(name for name, found in allowed.items() if found is None) + called_classes(path)
    if refused:
        names_text = ", ".join(refused[:5])
        raise run_failures.CodedValueError(
            f"{REFUSED}: {names_text}.", "own_model_weights_refused", detail=names_text
        )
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
        raise run_failures.CodedValueError(
            f"{REFUSED}: {reason[:200]}", "own_model_weights_refused", detail=reason[:200]
        ) from None


def load_ultralytics(path: Path) -> dict[str, Any]:
    """Read an Ultralytics checkpoint, allowing only the listed network classes (see the module docstring).

    Args:
        path: the ``.pt`` file.

    Returns:
        The checkpoint (``model`` or ``ema`` is the network).

    Raises:
        ValueError: the file names something that is not allowed, or holds no network.
    """
    data = load_checkpoint(path)
    if not isinstance(data, dict) or not isinstance(data.get("ema") or data.get("model"), torch.nn.Module):
        raise run_failures.CodedValueError(
            "This is not an Ultralytics checkpoint: it holds no network.", "own_model_not_ultralytics"
        )
    return data
