"""types"""

import re
from pathlib import Path

import pytest
from catalog_cases import LEGACY_READS, TRAINABLE, _reads

from activelabel.training import catalog
from activelabel.training.catalog import types as catalog_types
from activelabel.training.catalog.registry import get_model, models_for
from activelabel.training.catalog.types import METRICS, TILE_PARAM_NAMES
from activelabel.training.environment.processes import FAMILY_WORKER_FILES, WORKER_FILES, WORKERS_DIR


@pytest.mark.parametrize("model", TRAINABLE, ids=lambda m: m.id)
def test_every_declared_parameter_is_read_by_the_worker(model):
    params, spec = _reads(
        WORKERS_DIR / (FAMILY_WORKER_FILES.get(model.family) or WORKER_FILES[model.task_kind])
    )
    declared = {p.name for p in model.param_specs()}
    assert "start" in spec  # the start is a field of the run, not of params
    assert "augmentations" in spec  # the augmentation level reaches the worker as a list of techniques
    unread = declared - params - {"start"} - {"augmentation", *TILE_PARAM_NAMES}
    assert not unread, f"{model.id}: declared but not read: {unread}"
    legacy = LEGACY_READS.get(model.family, set())  # read only to warn about an older configuration
    assert params - legacy <= declared, f"{model.id}: read but not declared: {params - declared - legacy}"


def test_error_metrics_are_better_lower():
    """#619: the selection metrics where lower is better; the catalog says which a model has."""
    assert catalog_types.lower_is_better("rmse") and catalog_types.lower_is_better("mae")
    assert not catalog_types.lower_is_better("accuracy") and not catalog_types.lower_is_better("r2")
    assert get_model("resnet50").as_dict()["lower_metrics"] == []


def test_the_interface_knows_the_same_error_metrics():
    """The comparison table (model_quality.js) marks the same metrics best when lowest, plus the loss."""
    text = (
        Path(catalog.__file__).parents[2] / "web" / "static" / "js" / "cv" / "common" / "model_quality.js"
    ).read_text("utf-8")
    listed = re.search(r"LOWER_IS_BETTER = \[([^\]]*)\]", text).group(1)
    assert set(re.findall(r"'(\w+)'", listed)) == set(catalog_types.LOWER_IS_BETTER) | {"loss"}


def test_keypoint_models_are_selected_by_the_mean_ap_of_their_points():
    """#1773: the keypoints rank by the OKS mAP of the points, not by the box around the person."""
    allowed, default = METRICS["keypoints"]
    assert default == "kp_map50_95" and allowed[0] == "kp_map50_95" and "map50_95" in allowed


def test_instance_models_are_selected_by_the_mean_ap_of_their_masks():
    """An instance model ranks by the mAP of the masks it draws, not by their boxes."""
    allowed, default = METRICS["instance"]
    assert default == "mask_map50_95" and allowed[0] == "mask_map50_95" and "map50_95" in allowed


def test_the_name_shown_is_the_architecture_and_the_variant():
    """The model lists name a network as the Models page does (architecture, variant)."""
    assert get_model("yolo26n").display_name == "YOLO26 n"
    assert get_model("mobilenet_v3_small").display_name == "MobileNet V3 Small"
    assert get_model("convnext_tiny").display_name == "ConvNeXt T"


def test_every_model_states_the_license_of_its_family_and_of_its_weights_when_known():
    """#4099: each family has its code license; Ultralytics' weights are AGPL-3.0, the Hub's say 'other'."""
    models = models_for()
    assert {m.family for m in models} <= set(catalog_types.FAMILY_LICENCES)
    for model in models:
        licence = model.as_dict()["licence"]
        assert licence["code"] == catalog_types.FAMILY_LICENCES[model.family][0]
    assert get_model("yolo26n").licence() == {"code": "AGPL-3.0", "weights": "AGPL-3.0"}
    others = [m for m in models if m.weights_licence]
    assert others and all(m.family == "transformers" and m.licence()["weights"] == "other" for m in others)
    torchvision = next(m for m in models if m.family == "torchvision")
    assert torchvision.licence() == {"code": "BSD-3-Clause", "weights": None}
