"""Failures of a training run that carry a code the interface translates.

Device, memory, network, path and a package missing from the training environment.
"""

from __future__ import annotations

import re
import socket
import urllib.error
from typing import Any

import torch


class CodedFailure(Exception):
    """A failure the interface can translate: a readable message plus a ``code`` and its ``params``.

    The code is a key ``error.<code>`` of ActiveLabel's translations; the worker sends it in its ``error``
    event (see :func:`coded`).
    """

    code = "training_failed"

    def __init__(self, message: str, code: str = "", **params: Any) -> None:
        """Keep the message, the code and its parameters.

        Args:
            message: the readable (English) message.
            code: the translation code; the class default when empty.
            **params: values the translated text names (for example ``device``).
        """
        super().__init__(message)
        self.code = code or type(self).code
        self.params = params


class CodedValueError(CodedFailure, ValueError):
    """A ``ValueError`` of a worker with a code, so the interface shows a translated text.

    Callers that catch ``ValueError`` still catch it.
    """


class CodedRuntimeError(CodedFailure, RuntimeError):
    """A ``RuntimeError`` of a worker with a code (the loss went to NaN or infinity)."""


class CodedImportError(CodedFailure, ImportError):
    """An ``ImportError`` of a worker with a code (a package the training environment lacks)."""


class DeviceError(CodedFailure, ValueError):
    """The device asked for is not available to the training environment (the message is readable)."""

    code = "device_unavailable"


class SingleImageBatch(CodedFailure, ValueError):
    """Batch norm got a batch of one image in training (the training part is too small for the batch)."""

    code = "single_image_batch"


#: Start of PyTorch's message when batch norm gets one value per channel in training mode.
SINGLE_VALUE_MESSAGE = "Expected more than 1 value per channel"


class OutOfMemory(CodedFailure, RuntimeError):
    """Not even the smallest batch fits in the GPU memory (the message is readable)."""

    code = "out_of_memory"


#: Code of a failure when the computer's own memory (RAM, or the Windows paging file) is not enough.
HOST_OUT_OF_MEMORY = "host_out_of_memory"
#: Code of the GPU running out of memory outside the batch fit (a later epoch, or a lost CUDA context).
GPU_OUT_OF_MEMORY = "gpu_out_of_memory"
#: What the memory of the computer running out looks like in a message: PyTorch's CPU allocator, numpy's
#: ``Unable to allocate`` and the Windows error 1455 (the GPU's own ``out of memory`` is another failure).
HOST_MEMORY_MESSAGES = ("not enough memory", "unable to allocate", "paging file is too small")
#: ``ERROR_COMMITMENT_LIMIT`` of Windows: the paging file cannot back the memory asked for.
COMMITMENT_LIMIT_ERROR = 1455


def host_memory_failure(exc: BaseException) -> bool:
    """Whether a failure is the computer running out of memory (RAM), in the error or its causes.

    Args:
        exc: the error that stopped the process.

    Returns:
        True for a ``MemoryError``, Windows error 1455 or a message of the CPU allocator that says there is
        not enough memory; False for the GPU running out of it (:func:`is_out_of_memory`).
    """
    seen: set[int] = set()
    current: BaseException | None = exc
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        text = str(current).lower()
        if isinstance(current, MemoryError) or getattr(current, "winerror", None) == COMMITMENT_LIMIT_ERROR:
            return True
        if isinstance(current, RuntimeError | OSError) and any(m in text for m in HOST_MEMORY_MESSAGES):
            return True
        current = current.__cause__ or current.__context__
    return False


#: Code of a failure to download the pretrained weights (no internet, the server refused): the same in every
#: training of a grid, which then stops (#732).
DOWNLOAD_FAILED = "weights_download_failed"
#: The same failure in a worker that does not train (the map, the text search): no "train from scratch".
MODEL_DOWNLOAD_FAILED = "model_download_failed"
#: Class names of the network errors of the download libraries (requests, huggingface_hub), which this module
#: does not import.
NETWORK_ERROR_NAMES = ("ConnectionError", "ConnectTimeout", "ReadTimeout", "LocalEntryNotFoundError")


def network_failure(exc: BaseException) -> bool:
    """Whether a failure comes from the network: the error itself or one it was raised from or during.

    Args:
        exc: the error that stopped the process.

    Returns:
        True for a URL, connection, timeout or name resolution error (of the standard library or of a
        download library), anywhere in the chain of causes.
    """
    seen: set[int] = set()
    current: BaseException | None = exc
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        if isinstance(current, urllib.error.URLError | ConnectionError | TimeoutError | socket.gaierror):
            return True
        if type(current).__name__ in NETWORK_ERROR_NAMES:
            return True
        current = current.__cause__ or current.__context__
    return False


#: Code of a failure on a path longer than Windows takes (#991).
PATH_TOO_LONG = "path_too_long"
#: Windows errors of a long path: ``ERROR_FILENAME_EXCED_RANGE`` always, ``ERROR_PATH_NOT_FOUND`` when the
#: path it names is past the limit of a folder path (248 characters).
LONG_PATH_ERROR, PATH_NOT_FOUND_ERROR, LONGEST_FOLDER_PATH = 206, 3, 247


def long_path_failure(exc: BaseException) -> bool:
    """Whether a failure comes from Windows refusing a path as too long, in the error or its causes.

    Args:
        exc: the error that stopped the process.

    Returns:
        True for ``WinError 206``, or ``WinError 3`` on a path longer than a folder path can be.
    """
    seen: set[int] = set()
    current: BaseException | None = exc
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        code = getattr(current, "winerror", None)
        if code == LONG_PATH_ERROR:
            return True
        if (
            code == PATH_NOT_FOUND_ERROR
            and len(str(getattr(current, "filename", "") or "")) > LONGEST_FOLDER_PATH
        ):
            return True
        current = current.__cause__ or current.__context__
    return False


#: Code of a failure on a package missing from the training environment (#1778).
PACKAGE_MISSING = "train_package_missing"
#: How transformers says that a class needs a package it cannot import ("... requires the scipy library but it
#: was not found in your environment ...").
REQUIRES_LIBRARY = re.compile(r"requires the ([A-Za-z0-9_.-]+) library but it was not found")


def missing_package(exc: BaseException) -> str:
    """The package a failure says is missing from the environment, in the error or its causes.

    Args:
        exc: the error that stopped the process.

    Returns:
        The top-level module of a ``ModuleNotFoundError``, or the library a transformers ``ImportError``
        names; an empty string for any other failure.
    """
    seen: set[int] = set()
    current: BaseException | None = exc
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        if isinstance(current, ModuleNotFoundError) and current.name:
            return current.name.split(".")[0]
        if isinstance(current, ImportError):
            match = REQUIRES_LIBRARY.search(str(current))
            if match:
                return match.group(1)
        current = current.__cause__ or current.__context__
    return ""


def coded(exc: BaseException, download: str = DOWNLOAD_FAILED) -> dict[str, Any]:
    """The ``code`` and ``params`` fields of an ``error`` event for a failure.

    Args:
        exc: the error that stopped the process.
        download: the code of a network failure (``MODEL_DOWNLOAD_FAILED`` in a worker that does not train).

    Returns:
        ``{"code", "params"}`` for a :class:`CodedFailure`, ``single_image_batch`` for batch norm given a
        batch of one image (#998), ``path_too_long`` for a path Windows refuses as too long
        (:func:`long_path_failure`), ``{"code": download}`` for a network failure
        (:func:`network_failure`), ``host_out_of_memory`` for the computer's memory running out
        (:func:`host_memory_failure`), ``gpu_out_of_memory`` for the GPU running out of memory without a batch
        fit to retry (:func:`is_out_of_memory`), ``train_package_missing`` with the ``package`` for a
        package missing from the environment (:func:`missing_package`), else an empty dict (message only).
    """
    if isinstance(exc, CodedFailure):
        return {"code": exc.code, "params": dict(exc.params)}
    if isinstance(exc, ValueError) and SINGLE_VALUE_MESSAGE in str(exc):
        return {"code": SingleImageBatch.code, "params": {}}
    if long_path_failure(exc):
        return {"code": PATH_TOO_LONG, "params": {}}
    if network_failure(exc):
        return {"code": download, "params": {}}
    if host_memory_failure(exc):
        return {"code": HOST_OUT_OF_MEMORY, "params": {}}
    if is_out_of_memory(exc):
        return {"code": GPU_OUT_OF_MEMORY, "params": {}}
    package = missing_package(exc)
    if package:
        return {"code": PACKAGE_MISSING, "params": {"package": package}}
    return {}


def is_out_of_memory(exc: BaseException) -> bool:
    """Whether an error is the GPU running out of memory.

    Args:
        exc: the error raised by a training step.

    Returns:
        True for ``torch.cuda.OutOfMemoryError`` or a runtime error that says "out of memory".
    """
    kind = getattr(torch.cuda, "OutOfMemoryError", None)
    if kind is not None and isinstance(exc, kind):
        return True
    return isinstance(exc, RuntimeError) and "out of memory" in str(exc).lower()
