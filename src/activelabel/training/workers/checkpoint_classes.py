"""The classes a checkpoint may name when it is opened (training environment, #1658, #2101).

``torch.load(weights_only=True)`` rebuilds only the objects it is told about, and it may call each of them
with arguments read from the file, so the list is closed: the network layers and network classes of the YOLO
models of the catalog (YOLO26, YOLO11 and YOLOv8, every size, for detection, segmentation, keypoints and
classification) and of the oriented-box models a project imports, as Ultralytics writes them in its official
weights and in the ``best.pt`` of a training, and the plain values those files also hold. Nothing that opens
other files or addresses, imports code or loads other weights when it is built
(``ultralytics.nn.autobackend.AutoBackend``, the torchvision backbone
``ultralytics.nn.modules.block.TorchVision``...) is in it. Even these are never called: a file that uses one
in another way than ``torch.save`` writes it (:func:`direct_calls`) is refused, so no constructor runs.

Standalone like the workers (standard library only). The application checks the same names and the same
calls when weights are imported (``core/checkpoint_scan.py``); a test keeps both lists and both checks equal.
"""

from __future__ import annotations

import pickletools

#: PyTorch layers used by those networks.
TORCH_LAYERS = frozenset(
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
    }
)
#: Ultralytics layers used by those networks.
ULTRALYTICS_LAYERS = frozenset(
    {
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
        "ultralytics.nn.modules.head.OBB",
        "ultralytics.nn.modules.head.OBB26",
        "ultralytics.nn.modules.head.Pose",
        "ultralytics.nn.modules.head.Pose26",
        "ultralytics.nn.modules.head.Segment",
        "ultralytics.nn.modules.head.Segment26",
    }
)
#: The network classes of the kinds of task ActiveLabel trains or imports (oriented boxes included).
ULTRALYTICS_MODELS = frozenset(
    {
        "ultralytics.nn.tasks.ClassificationModel",
        "ultralytics.nn.tasks.DetectionModel",
        "ultralytics.nn.tasks.OBBModel",
        "ultralytics.nn.tasks.PoseModel",
        "ultralytics.nn.tasks.SegmentationModel",
    }
)
#: Every network class a checkpoint may name (each one is a ``torch.nn.Module`` subclass).
LAYER_CLASSES = TORCH_LAYERS | ULTRALYTICS_LAYERS | ULTRALYTICS_MODELS
#: Other names a checkpoint may name: Ultralytics' settings namespace, numpy's scalars, types and arrays, and
#: the torchvision transforms an Ultralytics classifier keeps in ``model.transforms`` (classes whose
#: unpickling only sets their settings).
PLAIN_GLOBALS = frozenset(
    {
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
#: The instructions that copy the top of the stack into the memo (the stack does not change).
MEMO_WRITES = frozenset({"PUT", "BINPUT", "LONG_BINPUT", "MEMOIZE"})
#: The instructions that push an object of the memo.
MEMO_GETS = frozenset({"GET", "BINGET", "LONG_BINGET"})
#: The instructions that push a string (the module and the name of a ``STACK_GLOBAL``).
STRING_OPS = frozenset(
    {"SHORT_BINUNICODE", "BINUNICODE", "BINUNICODE8", "UNICODE", "STRING", "BINSTRING", "SHORT_BINSTRING"}
)
#: What follows a network class in a file written by ``torch.save``: an empty tuple and ``NEWOBJ``
#: (``cls.__new__(cls)``, no constructor); its attributes come later with ``BUILD``.
NEW_EMPTY = ("EMPTY_TUPLE", "NEWOBJ")


def direct_calls(data: bytes, classes: frozenset[str]) -> set[str]:
    """The classes a pickle uses in another way than ``torch.save`` writes a network object (#2133).

    ``torch.save`` never calls a network class: every time it names one (``GLOBAL``, ``STACK_GLOBAL`` or a
    memo read) the next instructions are ``EMPTY_TUPLE`` and ``NEWOBJ``, which create the object empty (only
    ``__new__`` runs), and its attributes come later with ``BUILD``. Any other use (``REDUCE``, ``NEWOBJ``
    with arguments, ``NEWOBJ_EX``, ``OBJ``, ``INST``...) can run the constructor with arguments read from the
    file, and ``DetectionModel(cfg)`` opens a yaml file or address. The pickle is read with
    :mod:`pickletools`, which never runs anything.

    Args:
        data: The pickle.
        classes: ``module.Name`` of the network classes to watch.

    Returns:
        The classes of ``classes`` used in another way (empty for a file written by ``torch.save``).

    Raises:
        ValueError: the bytes are not a readable pickle.
    """
    refused: set[str] = set()
    pushed: list[tuple[str, str] | None] = [None, None]  # the last two pushes: ("str"|"class", text) or None
    memo: dict[object, tuple[str, str] | None] = {}
    waiting: str | None = None  # the class just named, while its NEW_EMPTY instructions come
    step = 0
    for opcode, arg, _ in pickletools.genops(data):
        name = opcode.name
        if name in MEMO_WRITES:
            memo[len(memo) if name == "MEMOIZE" else arg] = pushed[-1]
            continue
        if waiting is not None and name == NEW_EMPTY[step]:
            step += 1
            waiting = waiting if step < len(NEW_EMPTY) else None
            pushed = [pushed[-1], None]
            continue
        if waiting is not None:
            refused.add(waiting)
            waiting = None
        found: tuple[str, str] | None = None
        if name == "INST":
            refused |= {str(arg).replace(" ", ".", 1)} & classes
        elif name == "GLOBAL":
            found = ("class", str(arg).replace(" ", ".", 1))
        elif name == "STACK_GLOBAL":
            module, attr = pushed
            if module and attr and module[0] == attr[0] == "str":
                found = ("class", f"{module[1]}.{attr[1]}")
        elif name in MEMO_GETS:
            found = memo.get(arg)
        elif name in STRING_OPS:
            found = ("str", str(arg))
        pushed = [pushed[-1], found]
        if found and found[0] == "class" and found[1] in classes:
            waiting, step = found[1], 0
    return refused
