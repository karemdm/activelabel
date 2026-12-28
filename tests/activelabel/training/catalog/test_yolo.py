"""yolo"""

import pytest
from catalog_cases import _reads

from activelabel.training.catalog import registry
from activelabel.training.catalog import yolo as catalog_yolo
from activelabel.training.catalog.registry import MODELS, get_model
from activelabel.training.catalog.types import COMMON_PARAMS
from activelabel.training.environment.processes import (
    FAMILY_WORKER_FILES,
    WORKER_FILES,
    WORKERS_DIR,
    worker_key,
)
from activelabel.training.runs.config import ConfigError, RunConfig, validate


def test_yolo_worker_reads_the_options_only_yolo_models_declare():
    read = _reads(WORKERS_DIR / FAMILY_WORKER_FILES["ultralytics"])[0]
    assert {"mosaic", "close_mosaic"} <= read
    assert all(worker_key(m) == "ultralytics" for m in MODELS if m.family == "ultralytics")
    torchvision_read = set().union(*(_reads(WORKERS_DIR / name)[0] for name in set(WORKER_FILES.values())))
    assert not {"mosaic", "close_mosaic"} & torchvision_read  # the other workers know no mosaic option


def test_yolo_offers_only_the_schedules_ultralytics_has():
    """Ultralytics has no step, one-cycle or plateau schedule: the form must not offer them (#635)."""
    for model in (m for m in MODELS if m.family == "ultralytics"):
        assert model.param("scheduler").choices == ("none", "cosine")
    assert (
        get_model("resnet18").param("scheduler").choices
        == next(p for p in COMMON_PARAMS if p.name == "scheduler").choices
    )
    base = {"dataset": 1, "model": "yolov8n", "start": "transfer", "mode": "single"}
    with pytest.raises(ConfigError) as info:
        validate(RunConfig.from_dict({**base, "params": {"scheduler": "onecycle"}}), "detection")
    assert info.value.code == "param_not_choice"
    assert validate(RunConfig.from_dict({**base, "params": {"scheduler": "cosine"}}), "detection")


def test_ultralytics_offers_three_generations_every_size_and_task():
    """#632: YOLOv8, YOLO11 and YOLO26 (the default; no YOLO12), sizes n to x, for every project type."""
    yolo = [m for m in registry.MODELS if m.family == "ultralytics"]
    assert len(yolo) == 3 * 5 * 4 and not any("yolo12" in m.id for m in yolo)
    assert {m.arch for m in yolo} == {"YOLOv8", "YOLO11", "YOLO26"} and catalog_yolo.DEFAULT_ARCH[
        "ultralytics"
    ] == "YOLO26"
    assert {m.variant for m in yolo} == set("nsmlx")
    for model_id in ("yolo26x", "yolo26n-seg", "yolo11m-pose", "yolov8l-cls", "yolov8n", "yolo11s-seg"):
        assert get_model(model_id) is not None, (
            model_id
        )  # yolov8n and yolo11s-seg: runs saved before stay valid
    cls = get_model("yolo26s-cls")
    assert (cls.types, cls.task_kind, cls.image_size) == (("classification",), "classification", 224)
    assert (
        get_model("yolo11n").param("batch_size").default == 16
        and get_model("yolo11x").param("batch_size").default == 4
    )
    assert (
        get_model("yolo11n").as_dict()["params_m"] == 2.6
        and get_model("yolo26n").as_dict()["params_m"] == 2.4
    )


def test_every_yolo_model_shows_its_parameters_and_file_size():
    yolo = [m for m in registry.MODELS if m.family == "ultralytics"]
    assert any(m.id.startswith("yolo26") for m in yolo)
    for m in yolo:
        d = m.as_dict()
        assert d["params_m"] is not None and d["file_mb"] is not None, m.id
    assert get_model("yolo26n").as_dict()["file_mb"] == 5.5  # the published 5.29 MiB, in MB
    assert get_model("yolo26x-pose").as_dict()["file_mb"] == 126.2
    assert get_model("yolo11n").as_dict()["file_mb"] == 10.4  # no published size: four bytes per parameter


def test_the_size_proposed_first_follows_the_device():
    assert catalog_yolo.device_size(None, False) == "n"
    assert catalog_yolo.device_size(None, True) == catalog_yolo.device_size(6144, True) == "s"
    assert catalog_yolo.device_size(8192, True) == catalog_yolo.device_size(24576, True) == "m"


def test_ultralytics_models_do_not_offer_a_backbone_factor():
    """#666: Ultralytics has one learning rate for the whole network; the 0.1 default made every YOLO
    fine-tune end with the yolo_backbone_lr_ignored warning."""
    for model in (m for m in MODELS if m.family == "ultralytics"):
        assert model.param("backbone_lr_factor") is None, model.id
    assert get_model("resnet18").param("backbone_lr_factor") is not None
    base = {"dataset": 1, "model": "yolov8n", "start": "finetune", "mode": "single"}
    assert validate(RunConfig.from_dict(base), "detection")
    older = validate(
        RunConfig.from_dict({**base, "params": {"backbone_lr_factor": 0.1, "epochs": 3}}), "detection"
    )
    assert older.params == {"epochs": 3}  # an older configuration still runs (Reproduce), without the factor
