from activelabel.training.catalog.gradcam_layers import TARGET_LAYERS, target_layer
from activelabel.training.catalog.registry import MODELS, get_model


def test_every_family_with_a_target_is_in_the_catalogue():
    families = {(m.family, m.arch) for m in MODELS if m.task_kind == "classification"}
    assert set(TARGET_LAYERS) <= families


def test_the_asked_convolutional_families_have_a_target():
    for model_id in ("resnet18", "efficientnet_v2_s", "mobilenet_v3_small", "densenet121", "regnet_y_400mf"):
        assert target_layer(get_model(model_id)), model_id
    assert target_layer(get_model("convnext_tiny")) == "features"
    assert target_layer(get_model("vgg11")) == "features"


def test_transformers_and_yolo_have_none():
    for model_id in ("vit_b_16", "swin_t", "yolo11n-cls"):
        assert target_layer(get_model(model_id)) is None, model_id
    detector = next(m for m in MODELS if m.task_kind == "detection")
    assert target_layer(detector) is None
