"""Check the weights of an imported model before they join a project, without opening them (#1658).

A ``best.pt`` of a model package or of a project package was written by someone else. A PyTorch checkpoint
is a zip whose ``data.pkl`` is a pickle, and a pickle can call any function it names while it is read. The
application has no PyTorch, so it reads the names the pickle asks for (its ``GLOBAL``, ``STACK_GLOBAL`` and
``INST`` instructions, with :mod:`pickletools`, which never runs anything) and refuses the file when one is
not a name a checkpoint of ActiveLabel or Ultralytics needs: PyTorch's tensors, storages and data types,
numpy's plain values, Ultralytics' settings namespace, the image transforms of a classifier, and the network
classes of the catalog's YOLO models, listed one by one (:data:`LAYER_CLASSES`): the unpickler may call a
class it is allowed to build, so a whole module is never allowed (``ultralytics.nn.autobackend.AutoBackend``
opens other files and addresses when it is built).

The training environment checks again when it opens the weights (``training/workers/safe_load.py``, with
``torch.load(weights_only=True)``) and allows the same names (``training/workers/checkpoint_classes.py``,
kept equal to this list by a test); this check gives the person a clear answer at import time.
"""

from __future__ import annotations

import pickletools
import re
import zipfile
from collections import deque
from pathlib import Path
from typing import Any

from activelabel.core.errors import CodedError

#: Names any checkpoint may hold (PyTorch reads them by itself with ``weights_only=True``, or they are plain).
PLAIN_NAMES = frozenset(
    {
        "_codecs.encode",
        "builtins.bytearray",
        "builtins.complex",
        "builtins.set",
        "__builtin__.set",
        "collections.Counter",
        "collections.OrderedDict",
        "torch.Size",
        "torch.Tensor",
        "torch.device",
        "torch.nn.parameter.Parameter",
        "torch.serialization._get_layout",
        "torch._tensor._rebuild_from_type_v2",
        "torch.storage.TypedStorage",
        "torch.storage.UntypedStorage",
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
    }
)
#: Tensor rebuilders, storage and tensor types, data types and quantisation schemes of PyTorch, numpy dtypes.
PLAIN_PATTERN = re.compile(
    r"torch\._utils\._rebuild_\w+"
    r"|torch\.(cuda\.|sparse\.|cuda\.sparse\.)?[A-Z]\w*(Storage|Tensor)"
    r"|torch\.(u?int\d+|float(16|32|64|8_\w+|4_\w+)|bfloat16|bool|b?complex\d+|bits\w+|q?u?int\d+x?\d*)"
    r"|torch\.per_(tensor|channel)_\w+"
    r"|numpy\.dtypes\.\w+DType"
)
#: The network classes of the catalog's YOLO models (YOLO26, YOLO11, YOLOv8; detection, segmentation,
#: keypoints, classification): the same list as ``training/workers/checkpoint_classes.LAYER_CLASSES``.
LAYER_CLASSES = frozenset(
    {
        "torch.nn.modules.activation.SiLU",
        "torch.nn.modules.activation.Tanh",
        "torch.nn.modules.batchnorm.BatchNorm2d",
        "torch.nn.modules.container.ModuleList",
        "torch.nn.modules.container.Sequential",
        "torch.nn.modules.conv.Conv2d",
        "torch.nn.modules.conv.ConvTranspose2d",
        "torch.nn.modules.dropout.Dropout",
        "torch.nn.modules.linear.Identity",
        "torch.nn.modules.linear.Linear",
        "torch.nn.modules.pooling.AdaptiveAvgPool2d",
        "torch.nn.modules.pooling.MaxPool2d",
        "torch.nn.modules.upsampling.Upsample",
        "ultralytics.nn.modules.block.Attention",
        "ultralytics.nn.modules.block.Bottleneck",
        "ultralytics.nn.modules.block.C2PSA",
        "ultralytics.nn.modules.block.C2f",
        "ultralytics.nn.modules.block.C3k",
        "ultralytics.nn.modules.block.C3k2",
        "ultralytics.nn.modules.block.DFL",
        "ultralytics.nn.modules.block.PSABlock",
        "ultralytics.nn.modules.block.Proto",
        "ultralytics.nn.modules.block.Proto26",
        "ultralytics.nn.modules.block.RealNVP",
        "ultralytics.nn.modules.block.SPPF",
        "ultralytics.nn.modules.conv.Concat",
        "ultralytics.nn.modules.conv.Conv",
        "ultralytics.nn.modules.conv.DWConv",
        "ultralytics.nn.modules.head.Classify",
        "ultralytics.nn.modules.head.Detect",
        "ultralytics.nn.modules.head.Pose",
        "ultralytics.nn.modules.head.Pose26",
        "ultralytics.nn.modules.head.Segment",
        "ultralytics.nn.modules.head.Segment26",
        "ultralytics.nn.tasks.ClassificationModel",
        "ultralytics.nn.tasks.DetectionModel",
        "ultralytics.nn.tasks.PoseModel",
        "ultralytics.nn.tasks.SegmentationModel",
    }
)
#: The pickle instructions that push a string (the module and the name of a ``STACK_GLOBAL``).
STRING_OPS = frozenset(
    {"SHORT_BINUNICODE", "BINUNICODE", "BINUNICODE8", "UNICODE", "STRING", "BINSTRING", "SHORT_BINSTRING"}
)
MEMO_GETS = frozenset({"GET", "BINGET", "LONG_BINGET"})
MEMO_PUTS = frozenset({"PUT", "BINPUT", "LONG_BINPUT"})
#: What a ``STACK_GLOBAL`` whose module and name are not plain strings is called (always refused).
UNKNOWN = "<computed name>"


def pickle_globals(data: bytes) -> set[str]:
    """The ``module.name`` of every object a pickle asks for, read without running it.

    Args:
        data: The pickle.

    Returns:
        The names; :data:`UNKNOWN` for a ``STACK_GLOBAL`` whose two strings are not pushed just before it.

    Raises:
        ValueError: the bytes are not a readable pickle.
    """
    names: set[str] = set()
    pushed: deque[str | None] = deque(
        [None, None], maxlen=2
    )  # what the last two pushes were (None: no string)
    memo: dict[Any, str | None] = {}
    for opcode, arg, _ in pickletools.genops(data):
        name = opcode.name
        if name in ("GLOBAL", "INST"):
            names.add(str(arg).replace(" ", ".", 1))
            pushed.append(None)
        elif name == "STACK_GLOBAL":
            module, attr = pushed
            names.add(f"{module}.{attr}" if module and attr else UNKNOWN)
            pushed.append(None)
        elif name == "MEMOIZE":
            memo[len(memo)] = pushed[-1]
        elif name in MEMO_PUTS:
            memo[arg] = pushed[-1]
        elif name in MEMO_GETS:
            pushed.append(memo.get(arg))
        else:
            pushed.append(str(arg) if name in STRING_OPS else None)
    return names


def is_allowed(name: str) -> bool:
    """Whether a checkpoint may name this object (see the module docstring).

    Args:
        name: ``module.name``.

    Returns:
        True for a plain value of :data:`PLAIN_NAMES` or :data:`PLAIN_PATTERN`, or a network class of
        :data:`LAYER_CLASSES`.
    """
    return name in PLAIN_NAMES or name in LAYER_CLASSES or bool(PLAIN_PATTERN.fullmatch(name))


def checkpoint_globals(path: Path) -> set[str]:
    """The names the pickles of a PyTorch checkpoint ask for.

    Args:
        path: The ``.pt`` file.

    Returns:
        The names of every ``.pkl`` member of the zip (``data.pkl``, and others when there are).

    Raises:
        ValueError: the file is not a zip with a ``data.pkl`` (an old-style pickle, or not weights at all), or
            a pickle in it cannot be read.
    """
    try:
        with zipfile.ZipFile(path) as archive:
            members = [n for n in archive.namelist() if n.endswith(".pkl")]
            if not any(n.rsplit("/", 1)[-1] == "data.pkl" for n in members):
                raise ValueError("no data.pkl")
            names: set[str] = set()
            for member in members:
                names |= pickle_globals(archive.read(member))
            return names
    except (zipfile.BadZipFile, OSError) as exc:
        raise ValueError(str(exc)) from None


def check_weights(path: Path, label: str) -> None:
    """Refuse weights that ask for anything but tensors, plain values and the listed network classes.

    Args:
        path: The ``.pt`` file.
        label: How the file is named in the message (``best.pt``, ``models/m2/best.pt``...).

    Raises:
        CodedError: ``model_weights_unsafe`` (``file``, ``names``: the first refused names) when the file
            asks for other code, or is not a checkpoint written by ``torch.save``.
    """
    try:
        refused = sorted(n for n in checkpoint_globals(path) if not is_allowed(n))
    except ValueError:
        refused = ["(not a PyTorch checkpoint)"]
    if refused:
        names = ", ".join(refused[:5])
        raise CodedError(
            "model_weights_unsafe",
            f"The weights {label} ask to run code that is not allowed, so the model is not imported: "
            f"{names}.",
            file=label,
            names=names,
        )
