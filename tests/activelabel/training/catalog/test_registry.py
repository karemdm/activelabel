"""registry"""

import json
from dataclasses import replace
from pathlib import Path

import pytest

from activelabel import i18n
from activelabel.core.errors import CodedError
from activelabel.training.catalog.registry import MODELS, get_model, models_for
from activelabel.training.catalog.types import COMMON_PARAMS, PROJECT_TYPES, ParamSpec
from activelabel.training.runs.config import ConfigError, RunConfig, validate


@pytest.mark.parametrize("model", MODELS, ids=lambda m: m.id)
def test_defaults_are_valid_for_each_model(model):
    for spec in model.param_specs():
        assert spec.check(spec.default) == spec.default, f"{model.id}.{spec.name}"
        if spec.min is not None:
            assert spec.min <= spec.max


@pytest.mark.parametrize(
    ("model_id", "size", "low", "high"),
    [
        ("resnet18", 224, 32, 2048),
        ("efficientnet_b0", 224, 32, 2048),
        ("efficientnet_b3", 288, 32, 2048),
        ("vit_b_16", 224, 224, 224),  # fixed position embeddings
        ("fasterrcnn_resnet50_fpn", 640, 32, 2048),
        ("ssdlite320_mobilenet_v3_large", 320, 320, 320),  # fixed input
        ("deeplabv3_resnet50", 512, 32, 2048),
        ("yolov8n", 640, 32, 2048),
        ("yolo11s-seg", 640, 32, 2048),
    ],
)
def test_image_size_per_family(model_id, size, low, high):
    spec = get_model(model_id).param("image_size")
    assert (spec.default, spec.min, spec.max) == (size, low, high)


def test_family_defaults():
    yolo = {p.name: p.default for p in get_model("yolov8n").param_specs()}
    assert (yolo["optimizer"], yolo["lr"], yolo["weight_decay"]) == ("sgd", 0.01, 0.0005)
    assert {p.name for p in get_model("yolov8n").params} == {"mosaic", "close_mosaic"}
    detection = {p.name: p.default for p in get_model("retinanet_resnet50_fpn").param_specs()}
    assert (detection["optimizer"], detection["lr"], detection["batch_size"]) == ("sgd", 0.005, 4)
    assert get_model("vit_b_16").param("lr").default == 0.0001
    assert get_model("resnet18").param("lr").default == 0.001
    semantic = {p.name for p in get_model("deeplabv3_resnet50").params}
    # no score threshold nor backbone layers (the worker reads neither): only the imbalance options
    assert semantic == {"class_weights", "sampling", "loss"}


def test_imbalance_options_keep_the_old_behaviour_by_default():
    for model_id in ("resnet18", "deeplabv3_resnet50"):
        assert get_model(model_id).param("sampling").default == "uniform"  # #328
        model = get_model(model_id)
        assert model.param("class_weights").default == "none"
        assert model.param("loss").default == "cross_entropy"
    assert get_model("resnet18").param("loss").choices == ("cross_entropy", "focal")
    assert get_model("deeplabv3_resnet50").param("loss").choices == (
        "cross_entropy",
        "dice",
        "cross_entropy_dice",
    )
    assert get_model("resnet18").param("focal_gamma").default == 2.0
    assert "focal_gamma" not in {p.name for p in get_model("deeplabv3_resnet50").param_specs()}
    assert "class_weights" not in {p.name for p in get_model("yolov8n").param_specs()}


def test_limits_do_not_change_the_common_parameters():
    assert get_model("vit_b_16").param("image_size").max == 224
    assert next(p for p in COMMON_PARAMS if p.name == "image_size").max == 2048


def test_validation_uses_the_model_limits():
    base = {"dataset": 1, "model": "vit_b_16", "start": "transfer", "mode": "single"}
    with pytest.raises(ConfigError):
        validate(RunConfig.from_dict({**base, "params": {"image_size": 256}}), "classification")
    assert validate(RunConfig.from_dict({**base, "params": {"image_size": 224}}), "classification")


def test_a_model_can_ask_for_a_multiple_and_the_check_and_the_api_say_it():
    """#635: an input size the network halves five times must be a multiple of 32; the API gives the rule to
    the form, so the dialog and the server refuse the same values."""
    spec = ParamSpec("image_size", "int", 256, 128, 1024, multiple=32)
    assert spec.check(320) == 320 and spec.as_dict()["multiple"] == 32
    with pytest.raises(CodedError) as info:
        spec.check(300)
    assert info.value.code == "param_not_multiple" and info.value.params["multiple"] == 32
    model = replace(get_model("resnet18"), multiples={"image_size": 32})
    assert model.param("image_size").multiple == 32
    assert get_model("resnet18").param("image_size").multiple is None
    assert next(p for p in model.as_dict()["params"] if p["name"] == "image_size")["multiple"] == 32


def test_catalog_consistency():
    ids = [m.id for m in MODELS]
    assert len(ids) == len(set(ids))
    for m in MODELS:
        assert (
            m.packages
            and m.task_kind
            in {"classification", "detection", "semantic", "instance", "keypoints", "regression"}
            and m.types
        )
        for spec in m.param_specs():
            assert spec.check(spec.default) == spec.default, (m.id, spec.name)
            if spec.kind == "choice":
                assert spec.default in spec.choices
        assert m.param("image_size").default == m.image_size
    for t in PROJECT_TYPES:
        assert models_for(t)
    assert {m.task_kind for m in models_for("segmentation")} == {"semantic", "instance"}
    for wanted in (
        "resnet18",
        "vit_b_16",
        "ssdlite320_mobilenet_v3_large",
        "yolov8n",
        "yolo11l-seg",
        "yolo11m-pose",
    ):
        assert get_model(wanted)
    assert "ultralytics" in get_model("yolov8s").packages


def test_resize_policy_defaults_keep_what_each_model_did():
    assert get_model("resnet18").param("resize").default == "stretch"
    assert get_model("deeplabv3_resnet50").param("resize").default == "stretch"
    assert get_model("fasterrcnn_resnet50_fpn").param("resize").default == "letterbox"
    assert get_model("ssdlite320_mobilenet_v3_large").param("resize").default == "stretch"
    assert get_model("resnet18").param("resize").choices == ("stretch", "letterbox", "center_crop")
    old = RunConfig.from_dict({"dataset": 1, "model": "resnet18"})  # a config made before the policy
    assert old.effective_params()["resize"] == "stretch"


def test_every_hyperparameter_has_its_name_help_and_choices_in_both_languages():
    """The dialog showed raw names ("warmup epochs", "onecycle") and English help inside the pt interface."""
    folder = Path(i18n.__file__).parent
    missing = []
    for lang in ("pt", "en"):
        texts = json.loads((folder / f"{lang}.json").read_text(encoding="utf-8"))
        for model in MODELS:
            for spec in model.param_specs():
                if spec.name == "start":  # shown as the start cards (tr.start_*)
                    continue
                keys = [f"tr.p.{spec.name}", f"tr.ph.{spec.name}"] + [
                    f"tr.opt.{c}" for c in spec.choices or ()
                ]
                missing += [f"{lang}: {key}" for key in keys if key not in texts]
    assert not sorted(set(missing))


def test_training_options_are_checked_and_yolo_leaves_out_what_it_does_itself():
    """#319, #330: accumulate, grad_clip and ema have limits; Ultralytics keeps its own EMA and clipping."""
    for model in (m for m in MODELS if m.family == "ultralytics"):
        assert model.param("ema") is None and model.param("grad_clip") is None, model.id
        assert model.param("accumulate") is not None
    resnet = get_model("resnet18")
    assert (
        resnet.param("accumulate").default,
        resnet.param("ema").default,
        resnet.param("grad_clip").default,
    ) == (
        1,
        False,
        0.0,
    )
    base = {"dataset": 1, "model": "resnet18", "mode": "single"}
    for params, code in (
        ({"accumulate": 0}, "param_min"),
        ({"accumulate": 1.5}, "param_not_whole"),
        ({"grad_clip": -1}, "param_min"),
        ({"ema": "yes"}, "param_not_bool"),
    ):
        with pytest.raises(CodedError) as refused:
            validate(RunConfig.from_dict({**base, "params": params}), "classification")
        assert refused.value.code == code, params
    yolo = {"dataset": 1, "model": "yolov8n", "mode": "single", "params": {"ema": True, "grad_clip": 5.0}}
    assert (
        validate(RunConfig.from_dict(yolo), "detection").params == {}
    )  # dropped, as with backbone_lr_factor


def test_sampling_is_offered_where_the_worker_draws_by_class():
    """#328: classification, detection and segmentation (torchvision, timm, smp, transformers); not regression
    or YOLO."""
    offered = {m.family for m in MODELS if m.param("sampling") is not None}
    assert offered == {"torchvision", "timm", "smp", "transformers"}
    assert not any(
        m.param("sampling") for m in MODELS if m.task_kind == "regression" or m.family == "ultralytics"
    )


@pytest.mark.parametrize(
    ("model_id", "lr", "flag"),
    [
        ("vgg11", 0.0001, True),
        ("vgg16", 0.0001, True),
        ("vgg19", 0.0001, True),
        ("alexnet", 0.0001, True),
        ("vgg16_bn", 0.001, False),
        ("vgg11_bn", 0.001, False),
        ("resnet18", 0.001, False),
        ("reg_vgg16", 0.0001, False),
    ],
)
def test_networks_without_batch_norm_start_at_a_lower_learning_rate(model_id, lr, flag):
    """#981: VGG without BN and AlexNet start at 1e-4 (as ViT) and the dialog is told to warn about them."""
    model = get_model(model_id)
    assert model.param("lr").default == lr
    assert model.as_dict()["no_batch_norm"] is flag
