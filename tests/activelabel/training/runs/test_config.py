from dataclasses import replace

import pytest
import yaml

from activelabel.training.catalog.registry import MODELS, get_model
from activelabel.training.catalog.types import TILE_PARAM_NAMES, ParamSpec
from activelabel.training.runs import config as config_module
from activelabel.training.runs.config import MAX_GRID, ConfigError, RunConfig, double_compensations, validate


def _cfg(**kw):
    return RunConfig(**{"dataset": 1, "model": "resnet18", **kw})


@pytest.mark.parametrize(
    "kw, project, folds, text",
    [
        ({"model": "nope"}, "classification", 0, "Unknown model"),
        ({"model": "yolov8n"}, "classification", 0, "not for classification"),
        ({"params": {"epochs": 0}}, "classification", 0, "at least"),
        ({"params": {"epochs": 2.5}}, "classification", 0, "whole"),
        ({"params": {"optimizer": "x"}}, "classification", 0, "one of"),
        ({"params": {"foo": 1}}, "classification", 0, "not a hyperparameter"),
        ({"params": {"mosaic": True}}, "classification", 0, "not a hyperparameter"),
        ({"params": {"start": "scratch"}}, "classification", 0, "'start' option"),
        ({"start": "x"}, "classification", 0, "start"),
        ({"fold": 0}, "classification", 0, "no folds"),
        ({"fold": 3}, "classification", 3, "fold"),
        ({"metric": "miou"}, "classification", 0, "metric"),
        ({"mode": "grid"}, "classification", 0, "at least one list"),
        ({"grid": {"lr": [0.1]}}, "classification", 0, "single run"),
        ({"mode": "grid", "grid": {"lr": []}}, "classification", 0, "empty"),
        ({"mode": "grid", "grid": {"lr": [0.1, 0.1]}}, "classification", 0, "repeats"),
        ({"mode": "grid", "grid": {"epochs": list(range(1, 52))}}, "classification", 0, "at most"),
    ],
)
def test_validation_errors(kw, project, folds, text):
    with pytest.raises(ConfigError, match=text):
        validate(_cfg(**kw), project, folds)


def test_validation_normalises():
    ok = validate(_cfg(params={"epochs": 3.0}), "classification")
    assert ok.metric == "accuracy" and ok.fold is None and ok.params == {"epochs": 3}
    assert validate(_cfg(), "classification", 3).fold == "all"
    assert validate(_cfg(fold=2), "classification", 3).fold == 2
    assert validate(_cfg(model="lraspp_mobilenet_v3_large"), "segmentation").metric == "miou"
    assert validate(_cfg(model="maskrcnn_resnet50_fpn"), "segmentation").metric == "mask_map50_95"


def test_yaml_round_trip_has_no_device_or_paths():
    cfg = validate(
        _cfg(mode="grid", grid={"lr": [0.01, 0.1], "start": ["transfer", "scratch"]}, params={"seed": 1}),
        "classification",
    )
    cfg.dataset_fingerprint = "abc"
    text = cfg.to_yaml()
    assert RunConfig.from_yaml(text) == cfg and text == RunConfig.from_yaml(text).to_yaml()
    keys = ["dataset", "dataset_fingerprint", "fold", "model", "start", "mode", "metric", "params", "grid"]
    assert list(yaml.safe_load(text)) == keys
    assert "device" not in text and "path" not in text
    for bad in ({"dataset": 1, "model": "resnet18", "device": "cuda"}, {"model": "x"}, []):
        with pytest.raises(ConfigError):
            RunConfig.from_dict(bad)
    with pytest.raises(ConfigError):
        RunConfig.from_yaml("a: [")


def test_grid_expansion_order_and_cap():
    grid = {"lr": [0.1, 0.01], "batch_size": [4, 8, 16], "start": ["scratch"]}
    cfg = validate(_cfg(mode="grid", params={"seed": 7}, grid=grid), "classification")
    runs = cfg.expand()
    pairs = [(r.params["batch_size"], r.params["lr"]) for r in runs]
    assert pairs == [(4, 0.1), (4, 0.01), (8, 0.1), (8, 0.01), (16, 0.1), (16, 0.01)]
    assert all(
        r.mode == "single" and not r.grid and r.start == "scratch" and r.params["seed"] == 7 for r in runs
    )
    assert [r.to_dict() for r in runs] == [r.to_dict() for r in cfg.expand()]
    assert _cfg().expand() == [_cfg()]
    big = {"epochs": list(range(1, 8)), "batch_size": list(range(1, 9))}  # 56
    with pytest.raises(ConfigError, match=str(MAX_GRID)):
        validate(_cfg(mode="grid", grid=big), "classification")
    fifty = {"epochs": list(range(1, 11)), "batch_size": [1, 2, 3, 4, 5]}
    assert len(validate(_cfg(mode="grid", grid=fifty), "classification").expand()) == 50
    ten = {"epochs": list(range(1, 11))}
    folded = validate(_cfg(mode="grid", grid=ten, fold="all"), "classification", folds=5)
    assert folded.is_composite() and len(folded.children(5)) == 50
    with pytest.raises(ConfigError, match="grid and the folds make 60"):
        validate(_cfg(mode="grid", grid=ten, fold="all"), "classification", folds=6)
    kids = folded.children(5)
    assert [(k.params["epochs"], k.fold) for k in kids[:6]] == [
        (1, 0),
        (1, 1),
        (1, 2),
        (1, 3),
        (1, 4),
        (2, 0),
    ]
    assert all(k.mode == "single" and not k.grid and not k.is_composite() for k in kids)
    assert not _cfg().is_composite() and _cfg().children(0) == [_cfg()]


AUGS = [{"name": "hflip", "params": {"p": 0.3}}, {"name": "blur"}]


def _checked_augs():
    return [
        {"name": "hflip", "params": {"p": 0.3}},
        {"name": "blur", "params": {"p": 0.2, "sigma_max": 1.5}},
    ]


def test_augmentations_round_trip():
    cfg = validate(_cfg(augmentations=AUGS), "classification")
    assert cfg.augmentations == _checked_augs()
    assert RunConfig.from_dict(cfg.to_dict()) == cfg
    assert RunConfig.from_yaml(cfg.to_yaml()) == cfg
    assert yaml.safe_load(cfg.to_yaml())["augmentations"] == _checked_augs()


def test_old_configs_have_no_augmentations_key():
    assert "augmentations" not in _cfg().to_dict()
    old = {"dataset": 1, "model": "resnet18", "params": {"epochs": 3}}
    loaded = RunConfig.from_dict(old)
    assert loaded.augmentations is None
    ok = validate(loaded, "classification")
    assert ok.augmentations is None and "augmentation" not in ok.params
    assert "augmentations" not in ok.to_dict()


def test_list_sets_the_custom_level_and_sorts():
    ok = validate(_cfg(augmentations=[{"name": "blur"}, {"name": "hflip"}]), "classification")
    assert ok.params["augmentation"] == "custom"
    assert [e["name"] for e in ok.augmentations] == ["hflip", "blur"]
    explicit = validate(_cfg(params={"augmentation": "custom"}, augmentations=[]), "classification")
    assert explicit.augmentations == []


@pytest.mark.parametrize(
    "kw, code",
    [
        ({"params": {"augmentation": "light"}, "augmentations": AUGS}, "augmentation_list_needs_custom"),
        (
            {"mode": "grid", "grid": {"augmentation": ["custom", "none"]}, "augmentations": AUGS},
            "augmentation_list_needs_custom",
        ),
        ({"params": {"augmentation": "custom"}}, "augmentation_custom_needs_list"),
        ({"mode": "grid", "grid": {"augmentation": ["light", "custom"]}}, "augmentation_custom_needs_list"),
        ({"augmentations": [{"name": "nope"}]}, "augmentation_unknown"),
        ({"augmentations": "hflip"}, "augmentations_not_list"),
    ],
)
def test_augmentation_errors(kw, code):
    with pytest.raises(ConfigError) as info:
        validate(_cfg(**kw), "classification")
    assert info.value.code == code


def test_grid_children_keep_the_augmentations():
    grid = {"lr": [0.1, 0.01]}
    cfg = validate(_cfg(mode="grid", grid=grid, augmentations=AUGS, fold="all"), "classification", folds=2)
    assert len(cfg.expand()) == 2 and len(cfg.children(2)) == 4
    for child in [*cfg.expand(), *cfg.children(2)]:
        assert child.augmentations == _checked_augs() and child.params["augmentation"] == "custom"


@pytest.mark.parametrize(
    "kw, code",
    [
        ({"params": {"epochs": 10, "warmup_epochs": 30}}, "warmup_exceeds_epochs"),
        ({"params": {"epochs": 2, "warmup_epochs": 3, "scheduler": "onecycle"}}, "warmup_exceeds_epochs"),
        ({"params": {"epochs": 3, "patience": 50}}, "patience_exceeds_epochs"),
        ({"params": {"epochs": 3, "patience": 3}}, "patience_exceeds_epochs"),
        (
            {"mode": "grid", "grid": {"epochs": [3, 20]}, "params": {"warmup_epochs": 5}},
            "warmup_exceeds_epochs",
        ),
    ],
)
def test_a_warmup_or_patience_longer_than_the_training_is_refused(kw, code):
    """#546: the combination makes no sense, so the server says why."""
    with pytest.raises(ConfigError) as error:
        validate(_cfg(**kw), "classification")
    assert error.value.code == code


def test_a_warmup_or_patience_that_fits_is_accepted():
    ok = validate(_cfg(params={"epochs": 10, "warmup_epochs": 10, "patience": 5}), "classification")
    assert ok.params["patience"] == 5


def test_the_range_message_is_not_in_scientific_notation():
    with pytest.raises(ConfigError, match=r"at most 2147483647\."):
        validate(_cfg(params={"seed": 2**31}), "classification")


# -- tiles (#331) ------------------------------------------------------------------------------------------


def test_tile_settings_are_offered_to_detection_and_instance_models_only():
    for model in MODELS:
        names = {p.name for p in model.param_specs()}
        assert (set(TILE_PARAM_NAMES) <= names) == (model.task_kind in ("detection", "instance")), model.id
    spec = next(m for m in MODELS if m.id == "yolov8n-seg").param("tile_size")
    assert (spec.default, spec.group, spec.multiple) == (0, "model", 32)


def test_tile_settings_are_checked_and_refused_for_other_kinds():
    base = {"dataset": 1, "model": "fasterrcnn_mobilenet_v3_large_fpn", "metric": "map50_95"}
    ok = validate(RunConfig(**base, params={"tile_size": 640, "tile_overlap": 0.25}), "detection")
    assert ok.params == {"tile_size": 640, "tile_overlap": 0.25}
    grid = validate(RunConfig(**base, mode="grid", grid={"tile_size": [0, 512]}), "detection")
    assert grid.grid == {"tile_size": [0, 512]}
    for bad, text in (({"tile_size": 100}, "multiple of 32"), ({"tile_overlap": 0.9}, "at most")):
        with pytest.raises(ConfigError, match=text):
            validate(RunConfig(**base, params=bad), "detection")
    for kw, project in (
        ({"model": "resnet18", "params": {"tile_size": 640}}, "classification"),
        (
            {"model": "keypointrcnn_resnet50_fpn", "grid": {"tile_overlap": [0.1, 0.2]}, "mode": "grid"},
            "keypoints",
        ),
    ):
        with pytest.raises(ConfigError) as error:
            validate(_cfg(**kw), project)
        assert error.value.code == "tiles_kind_unsupported"


# -- the model as a grid dimension (#730) ------------------------------------------------------------------


def _models(*ids, **kw):
    return RunConfig(**{"dataset": 1, "model": "", "models": list(ids), "mode": "grid", **kw})


def test_models_are_trained_smallest_first_and_the_first_is_the_model():
    cfg = validate(_models("resnet50", "resnet18", "densenet121"), "classification")
    assert cfg.models == ["densenet121", "resnet18", "resnet50"] and cfg.model == "densenet121"
    assert cfg.grid == {} and cfg.is_composite()
    assert cfg.model_ids() == cfg.models and _cfg().model_ids() == ["resnet18"]
    one = validate(_models("resnet34", mode="single"), "classification")
    assert one.models is None and one.model == "resnet34" and "models" not in one.to_dict()


def test_from_dict_takes_the_model_from_models_and_keeps_them_in_the_yaml():
    cfg = RunConfig.from_dict({"dataset": 1, "models": ["resnet34", "resnet18"], "mode": "grid"})
    assert cfg.model == "resnet34" and cfg.models == ["resnet34", "resnet18"]
    checked = validate(cfg, "classification")
    text = checked.to_yaml()
    assert yaml.safe_load(text)["models"] == ["resnet18", "resnet34"]
    assert list(yaml.safe_load(text))[:5] == ["dataset", "dataset_fingerprint", "fold", "model", "models"]
    assert RunConfig.from_yaml(text) == checked
    assert "models" not in _cfg().to_dict()  # old configurations stay as they were


@pytest.mark.parametrize(
    "models, project, code",
    [
        ("resnet18", "classification", "models_not_list"),
        ([], "classification", "models_not_list"),
        (["resnet18", 3], "classification", "models_not_list"),
        (["resnet18", "resnet18"], "classification", "models_repeat"),
        (["resnet18", "nope"], "classification", "model_unknown"),
        (["resnet18", "yolov8n"], "classification", "model_wrong_type"),
        (["lraspp_mobilenet_v3_large", "maskrcnn_resnet50_fpn"], "segmentation", "models_task_kind_mixed"),
    ],
)
def test_models_errors(models, project, code):
    with pytest.raises(ConfigError) as error:
        validate(RunConfig.from_dict({"dataset": 1, "models": models, "mode": "grid"}), project)
    assert error.value.code == code


def test_mixed_kinds_name_the_models_of_the_other_kind():
    with pytest.raises(ConfigError) as error:
        validate(_models("lraspp_mobilenet_v3_large", "maskrcnn_resnet50_fpn"), "segmentation")
    assert error.value.params == {"models": ["maskrcnn_resnet50_fpn"], "model": "lraspp_mobilenet_v3_large"}


def test_mode_must_match_the_number_of_models():
    with pytest.raises(ConfigError) as error:
        validate(_models("resnet18", "resnet34", mode="single"), "classification")
    assert error.value.code == "single_run_has_models"
    with pytest.raises(ConfigError) as error:
        validate(_models("resnet18"), "classification")
    assert error.value.code == "grid_needs_lists"


def test_a_grid_over_the_seed_is_refused():
    """#982: the best of several seeds is an optimistic metric, so ``seed`` is not a grid dimension."""
    for grid in ({"seed": [1, 2, 3]}, {"lr": [0.1, 0.01], "seed": [1]}):
        with pytest.raises(ConfigError) as error:
            validate(_cfg(mode="grid", grid=grid), "classification")
        assert error.value.code == "grid_seed_not_allowed"
    fixed = validate(_cfg(mode="grid", params={"seed": 5}, grid={"lr": [0.1, 0.01]}), "classification")
    assert fixed.params["seed"] == 5


def test_models_count_against_the_limit_with_the_lists_and_the_folds():
    grid = {"lr": [0.1, 0.01], "batch_size": [4, 8, 16, 32]}
    ok = validate(_models("resnet18", "resnet34", "resnet50", grid=grid, fold="all"), "classification", 2)
    assert len(ok.children(2)) == 48
    with pytest.raises(ConfigError) as error:
        validate(_models("resnet18", "resnet34", "resnet50", grid=grid, fold="all"), "classification", 3)
    assert error.value.code == "grid_too_big" and error.value.params["total"] == 72


def test_values_are_checked_against_every_model_and_name_it():
    with pytest.raises(ConfigError) as error:
        validate(_models("yolo26n", "resnet18", grid={"lr": [0.1, 0.01]}), "detection")
    assert error.value.code == "model_wrong_type" and error.value.params["model"] == "resnet18"
    with pytest.raises(ConfigError) as error:
        validate(
            _models("yolo26n", "fasterrcnn_mobilenet_v3_large_fpn", params={"mosaic": True}), "detection"
        )
    assert error.value.code == "param_unknown"
    assert error.value.params["model"] == "fasterrcnn_mobilenet_v3_large_fpn"
    with pytest.raises(ConfigError) as error:
        validate(_models("resnet18", "resnet34", grid={"epochs": [0, 2]}), "classification")
    assert error.value.code == "param_min" and error.value.params["model"] == "resnet18"


def test_each_model_keeps_its_defaults_and_drops_what_its_library_has_not_got():
    detector = "fasterrcnn_mobilenet_v3_large_fpn"
    cfg = validate(
        _models("yolo26l", detector, grid={"grad_clip": [0.0, 1.0]}, params={"epochs": 2}), "detection"
    )
    assert cfg.grid == {"grad_clip": [0.0, 1.0]}
    kids = cfg.expand()
    assert [(k.model, k.params.get("grad_clip")) for k in kids] == [
        (detector, 0.0),
        ("yolo26l", None),
        (detector, 1.0),
        ("yolo26l", None),
    ]
    assert all(k.params["epochs"] == 2 and "batch_size" not in k.params for k in kids)
    batches = {k.model: k.effective_params()["batch_size"] for k in kids}
    assert batches == {m: get_model(m).param("batch_size").default for m in (detector, "yolo26l")}


def test_a_grid_of_models_gives_each_one_its_own_learning_rate():
    """#981: a grid that varies the model and leaves the learning rate out uses each model's default."""
    cfg = validate(_models("vgg16", "resnet18", "vgg16_bn", grid={"epochs": [1, 2]}), "classification")
    rates = {k.model: k.effective_params()["lr"] for k in cfg.expand()}
    assert rates == {"resnet18": 0.001, "vgg16": 0.0001, "vgg16_bn": 0.001}


def test_models_are_inside_each_combination_and_folds_inside_each_model():
    cfg = validate(_models("resnet34", "resnet18", grid={"lr": [0.1, 0.01]}, fold="all"), "classification", 2)
    kids = cfg.children(2)
    assert [(k.params["lr"], k.model, k.fold) for k in kids] == [
        (0.1, "resnet18", 0),
        (0.1, "resnet18", 1),
        (0.1, "resnet34", 0),
        (0.1, "resnet34", 1),
        (0.01, "resnet18", 0),
        (0.01, "resnet18", 1),
        (0.01, "resnet34", 0),
        (0.01, "resnet34", 1),
    ]
    assert all(k.models is None and k.mode == "single" and not k.grid for k in kids)


def test_a_start_from_pretrained_weights_is_refused_for_a_model_without_them(monkeypatch):
    bare = replace(config_module.get_model("resnet34"), supports_pretrained=False)
    real = config_module.get_model
    monkeypatch.setattr(config_module, "get_model", lambda i: bare if i == "resnet34" else real(i))
    with pytest.raises(ConfigError) as error:
        validate(_models("resnet18", "resnet34", grid={"start": ["scratch", "transfer"]}), "classification")
    assert error.value.code == "model_no_pretrained" and error.value.params == {"model": "resnet34"}
    ok = validate(_models("resnet18", "resnet34", start="scratch"), "classification")
    assert ok.models == ["resnet18", "resnet34"]


def test_double_compensations_counts_the_trainings_with_rebalanced_sampling_and_inverse_weights():
    single = validate(_cfg(params={"sampling": "balanced", "class_weights": "inverse"}), "classification")
    assert double_compensations(single.children(0)) == 1
    grid = validate(
        _cfg(mode="grid", params={"class_weights": "inverse"}, grid={"sampling": ["uniform", "balanced"]}),
        "classification",
    )
    assert double_compensations(grid.children(0)) == 1 and len(grid.children(0)) == 2
    plain = validate(_cfg(params={"sampling": "balanced"}), "classification")
    assert double_compensations(plain.children(0)) == 0


def test_a_semantic_project_refuses_instance_models_and_an_instance_one_trains_both():
    instance = _cfg(model="maskrcnn_resnet50_fpn")
    with pytest.raises(ConfigError) as caught:
        validate(instance, "segmentation", 0, "semantic")
    assert caught.value.code == "model_instance_in_semantic" and caught.value.params == {
        "models": ["maskrcnn_resnet50_fpn"]
    }
    assert validate(instance, "segmentation", 0, "instance").model == "maskrcnn_resnet50_fpn"
    assert validate(instance, "segmentation").model == "maskrcnn_resnet50_fpn"  # no mode: no restriction
    semantic = _cfg(model="deeplabv3_resnet50")
    assert validate(semantic, "segmentation", 0, "semantic").model == "deeplabv3_resnet50"
    assert validate(semantic, "segmentation", 0, "instance").model == "deeplabv3_resnet50"


def test_a_random_search_draws_its_combinations_and_counts_against_the_limit():
    """#968: a random search trains the combinations it draws, the same ones for the same seed."""
    search = {
        "trials": 4,
        "seed": 9,
        "space": {"lr": {"min": 1e-4, "max": 1e-1, "scale": "log"}, "epochs": [2, 3]},
    }
    cfg = validate(_cfg(mode="random", search=search, models=["resnet18", "resnet34"]), "classification", 2)
    assert (
        cfg.is_composite()
        and cfg.varied() == ["epochs", "lr"]
        and cfg.search["space"]["lr"]["scale"] == "log"
    )
    children = cfg.children(2)
    assert len(children) == 4 * 2 * 2
    assert all(c.mode == "single" and c.search is None and not c.grid for c in children)
    assert children == validate(
        _cfg(mode="random", search=search, models=["resnet18", "resnet34"]), "classification", 2
    ).children(2)
    assert RunConfig.from_yaml(cfg.to_yaml()) == cfg and "search" not in _cfg().to_dict()
    with pytest.raises(ConfigError) as error:
        validate(
            _cfg(mode="random", search={**search, "trials": 13}, models=["resnet18", "resnet34"]),
            "classification",
            2,
        )
    assert error.value.code == "grid_too_big" and "search" in str(error.value)


@pytest.mark.parametrize(
    "kw, code",
    [
        ({"search": {"trials": 2, "space": {"lr": [0.1, 0.2]}}}, "search_needs_random_mode"),
        (
            {
                "mode": "random",
                "grid": {"lr": [0.1, 0.2]},
                "search": {"trials": 2, "space": {"epochs": [1, 2]}},
            },
            "random_has_grid",
        ),
        ({"mode": "random", "search": {"trials": 2, "space": {"seed": [1, 2]}}}, "grid_seed_not_allowed"),
        (
            {"mode": "random", "params": {"lr": 0.1}, "search": {"trials": 2, "space": {"lr": [0.1, 0.2]}}},
            "param_fixed_and_search",
        ),
        ({"mode": "random"}, "search_not_mapping"),
        (
            {
                "mode": "random",
                "params": {"epochs": 3},
                "search": {"trials": 2, "space": {"warmup_epochs": [1, 5]}},
            },
            "warmup_exceeds_epochs",
        ),
    ],
)
def test_random_search_errors(kw, code):
    with pytest.raises(ConfigError) as error:
        validate(_cfg(**kw), "classification")
    assert error.value.code == code


def test_replicas_train_one_configuration_with_each_seed():
    """#965: the seeds are the one list of the replicas mode; the run trains them as one combination."""
    checked = validate(_cfg(mode="replicas", params={"lr": 0.01}, grid={"seed": [3, 4, 5]}), "classification")
    assert checked.grid == {"seed": [3, 4, 5]} and checked.is_composite() and checked.varied() == ["seed"]
    children = checked.children(0)
    assert [c.params["seed"] for c in children] == [3, 4, 5]
    assert all(c.mode == "single" and c.params["lr"] == 0.01 for c in children)
    assert RunConfig.from_yaml(checked.to_yaml()) == checked
    folded = validate(_cfg(mode="replicas", fold="all", grid={"seed": [1, 2]}), "classification", folds=3)
    assert len(folded.children(3)) == 6
    with pytest.raises(ConfigError) as error:
        validate(_cfg(mode="replicas", fold="all", grid={"seed": list(range(20))}), "classification", folds=3)
    assert error.value.code == "grid_too_big" and error.value.params["total"] == 60


@pytest.mark.parametrize(
    "kw, code",
    [
        ({"grid": {"seed": [1]}}, "replicas_need_seeds"),
        ({"grid": {}}, "replicas_need_seeds"),
        ({"grid": {"seed": [1, 2], "lr": [0.1, 0.01]}}, "replicas_need_seeds"),
        ({"grid": {"seed": [1, 1]}}, "grid_list_repeats"),
        ({"params": {"seed": 1}, "grid": {"seed": [1, 2]}}, "param_fixed_and_grid"),
        ({"grid": {"seed": [1, 2]}, "models": ["resnet18", "resnet34"]}, "replicas_one_model"),
    ],
)
def test_replicas_errors(kw, code):
    with pytest.raises(ConfigError) as error:
        validate(_cfg(mode="replicas", **kw), "classification")
    assert error.value.code == code


@pytest.mark.parametrize("bad", [float("nan"), float("inf"), -float("inf"), 10**400])
def test_param_rejects_non_finite_and_huge(bad):
    for kind in ("int", "float"):
        spec = ParamSpec("x", kind, 1, 0, 1000)
        with pytest.raises(ValueError):
            spec.check(bad)


def test_semantic_needs_batch_of_two():
    base = {"dataset": 1, "model": "deeplabv3_resnet50"}
    with pytest.raises(ConfigError, match="at least 2"):
        validate(RunConfig(**base, params={"batch_size": 1}), "segmentation")
    with pytest.raises(ConfigError, match="at least 2"):
        validate(RunConfig(**base, mode="grid", grid={"batch_size": [4, 1]}), "segmentation")
    assert validate(RunConfig(**base, params={"batch_size": 2}), "segmentation").params["batch_size"] == 2
    # other kinds keep accepting 1
    validate(RunConfig(dataset=1, model="resnet18", params={"batch_size": 1}), "classification")
