"""The classes a checkpoint may name when it is opened (training environment, #1658, #2101).

``torch.load(weights_only=True)`` rebuilds only the objects it is told about, and it may call each of them
with arguments read from the file, so the list is closed: the network layers and network classes of the YOLO
models of the catalog (YOLO26, YOLO11 and YOLOv8, every size, for detection, segmentation, keypoints and
classification), as Ultralytics writes them in its official weights and in the ``best.pt`` of a training,
and the plain values those files also hold. Nothing that opens other files or addresses, imports code or
loads other weights when it is built (``ultralytics.nn.autobackend.AutoBackend``, the torchvision backbone
``ultralytics.nn.modules.block.TorchVision``...) is in it.

Standalone like the workers (standard library only). The application checks the same names when weights are
imported (``core/checkpoint_scan.py``); a test keeps both lists equal.
"""

from __future__ import annotations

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
        "ultralytics.nn.modules.head.Pose",
        "ultralytics.nn.modules.head.Pose26",
        "ultralytics.nn.modules.head.Segment",
        "ultralytics.nn.modules.head.Segment26",
    }
)
#: The network classes of the four kinds of task ActiveLabel trains.
ULTRALYTICS_MODELS = frozenset(
    {
        "ultralytics.nn.tasks.ClassificationModel",
        "ultralytics.nn.tasks.DetectionModel",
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
