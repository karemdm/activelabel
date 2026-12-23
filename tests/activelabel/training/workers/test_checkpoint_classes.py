"""The closed list of classes a checkpoint may name, the same in the app and in the training environment."""

import zipfile
from pathlib import Path

import pytest

from activelabel.core import checkpoint_scan
from activelabel.core.errors import CodedError
from activelabel.training.workers import checkpoint_classes

#: What the ``best.pt`` of a YOLO26 detection, segmentation, keypoints and classification training names
#: (read with ``checkpoint_scan.checkpoint_globals``), besides tensors and storages.
REAL_CHECKPOINT_NAMES = (
    "__builtin__.set",
    "collections.OrderedDict",
    "torch.nn.modules.activation.SiLU",
    "torch.nn.modules.batchnorm.BatchNorm2d",
    "torch.nn.modules.container.ModuleList",
    "torch.nn.modules.container.Sequential",
    "torch.nn.modules.conv.Conv2d",
    "torch.nn.modules.conv.ConvTranspose2d",
    "torch.nn.modules.linear.Linear",
    "torch.nn.modules.pooling.MaxPool2d",
    "torch.nn.modules.upsampling.Upsample",
    "torchvision.transforms.functional.InterpolationMode",
    "torchvision.transforms.transforms.Compose",
    "torchvision.transforms.transforms.Resize",
    "ultralytics.nn.modules.block.C3k2",
    "ultralytics.nn.modules.block.Proto26",
    "ultralytics.nn.modules.block.RealNVP",
    "ultralytics.nn.modules.head.Classify",
    "ultralytics.nn.modules.head.Detect",
    "ultralytics.nn.modules.head.OBB",
    "ultralytics.nn.modules.head.OBB26",
    "ultralytics.nn.modules.head.Pose26",
    "ultralytics.nn.modules.head.Segment26",
    "ultralytics.nn.tasks.ClassificationModel",
    "ultralytics.nn.tasks.DetectionModel",
    "ultralytics.nn.tasks.OBBModel",
    "ultralytics.nn.tasks.PoseModel",
    "ultralytics.nn.tasks.SegmentationModel",
    "ultralytics.utils.IterableSimpleNamespace",
)


def test_the_app_and_the_training_environment_allow_the_same_classes() -> None:
    assert checkpoint_scan.LAYER_CLASSES == checkpoint_classes.LAYER_CLASSES
    assert checkpoint_classes.PLAIN_GLOBALS <= checkpoint_scan.PLAIN_NAMES


def test_the_list_names_single_classes_of_the_network_modules_only() -> None:
    for name in checkpoint_classes.LAYER_CLASSES:
        module, _, attr = name.rpartition(".")
        assert module.startswith(("torch.nn.modules.", "ultralytics.nn.modules.", "ultralytics.nn.tasks"))
        assert attr[:1].isupper()


@pytest.mark.parametrize("name", REAL_CHECKPOINT_NAMES)
def test_the_names_of_real_checkpoints_are_allowed(name: str) -> None:
    assert checkpoint_scan.is_allowed(name)


@pytest.mark.parametrize(
    "name",
    [
        "ultralytics.nn.autobackend.AutoBackend",
        "ultralytics.nn.modules.block.TorchVision",
        "ultralytics.nn.tasks.WorldModel",
        "ultralytics.nn.text_model.MobileCLIP",
        "ultralytics.nn.modules.block.Unknown",
        "torch.nn.modules.module.Module",
        "torch.nn.modules.rnn.LSTM",
    ],
)
def test_other_classes_of_the_same_modules_are_refused(name: str) -> None:
    assert name not in checkpoint_classes.LAYER_CLASSES
    assert not checkpoint_scan.is_allowed(name)


def test_a_checkpoint_that_names_autobackend_is_refused(tmp_path: Path) -> None:
    """A pickle that only names AutoBackend (GLOBAL then STOP, it calls nothing) is refused."""
    path = tmp_path / "x.pt"
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr("archive/data.pkl", b"\x80\x02cultralytics.nn.autobackend\nAutoBackend\n.")
    with pytest.raises(CodedError) as caught:
        checkpoint_scan.check_weights(path, "best.pt")
    assert caught.value.code == "model_weights_unsafe"
    assert "AutoBackend" in caught.value.params["names"]


DETECTION = b"cultralytics.nn.tasks\nDetectionModel\n"
#: The same class named by ``STACK_GLOBAL`` (protocol 4).
STACKED = b"\x8c\x14ultralytics.nn.tasks\x8c\x0eDetectionModel\x93"
#: ``x.yaml`` pushed as a string (the ``cfg`` a crafted file would pass to ``DetectionModel``).
CFG = b"X\x06\x00\x00\x00x.yaml"
#: Pickles that use ``DetectionModel`` without calling it, as ``torch.save`` writes a network.
AS_TORCH_SAVES = {
    "named, memoized and built empty": b"\x80\x02" + DETECTION + b"q\x00)\x81}b.",
    "a second object from the memo": b"\x80\x02]q\x00(" + DETECTION + b"q\x01)\x81}bh\x01)\x81}be.",
    "a string with the same text": b"\x80\x02X#\x00\x00\x00ultralytics.nn.tasks.DetectionModel.",
}
#: Pickles that call ``DetectionModel`` (or keep it to call later): never written by ``torch.save``.
CALLS = {
    "REDUCE": b"\x80\x02" + DETECTION + CFG + b"\x85R.",
    "NEWOBJ with arguments": b"\x80\x02" + DETECTION + CFG + b"\x85\x81.",
    "REDUCE from the memo": b"\x80\x02" + DETECTION + b"q\x00)\x81}bh\x00" + CFG + b"\x85R.",
    "STACK_GLOBAL then REDUCE": b"\x80\x04" + STACKED + CFG + b"\x85R.",
    "NEWOBJ_EX": b"\x80\x04" + DETECTION + b")}\x92.",
    "INST": b"\x80\x02(" + CFG + b"i" + DETECTION[1:] + b".",
    "kept in a list": b"\x80\x02]" + DETECTION + b"a.",
    "named last": b"\x80\x02" + DETECTION + b".",
}


@pytest.mark.parametrize("data", AS_TORCH_SAVES.values(), ids=AS_TORCH_SAVES.keys())
def test_a_network_class_built_empty_is_not_a_call(data: bytes) -> None:
    assert checkpoint_classes.direct_calls(data, checkpoint_classes.LAYER_CLASSES) == set()
    assert checkpoint_scan.direct_calls(data, checkpoint_scan.LAYER_CLASSES) == set()


@pytest.mark.parametrize("data", CALLS.values(), ids=CALLS.keys())
def test_a_network_class_called_with_arguments_is_refused_by_both_checks(data: bytes) -> None:
    expected = {"ultralytics.nn.tasks.DetectionModel"}
    assert checkpoint_classes.direct_calls(data, checkpoint_classes.LAYER_CLASSES) == expected
    assert checkpoint_scan.direct_calls(data, checkpoint_scan.LAYER_CLASSES) == expected


def test_a_checkpoint_that_calls_detection_model_is_refused_at_import(tmp_path: Path) -> None:
    """Every name is allowed, but the file calls DetectionModel(cfg): refused (#2133)."""
    path = tmp_path / "x.pt"
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr("archive/data.pkl", CALLS["REDUCE"])
    assert checkpoint_scan.checkpoint_globals(path) <= checkpoint_scan.LAYER_CLASSES
    with pytest.raises(CodedError) as caught:
        checkpoint_scan.check_weights(path, "best.pt")
    assert caught.value.params["names"] == "ultralytics.nn.tasks.DetectionModel(...)"


def test_a_checkpoint_that_builds_its_network_empty_is_imported(tmp_path: Path) -> None:
    path = tmp_path / "x.pt"
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr("archive/data.pkl", AS_TORCH_SAVES["a second object from the memo"])
    checkpoint_scan.check_weights(path, "best.pt")
