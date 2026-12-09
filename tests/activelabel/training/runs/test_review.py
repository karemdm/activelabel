"""The review of a run before it is queued (#957)."""

from activelabel.training.catalog.registry import get_model
from activelabel.training.environment.licences import LICENCES, licence_of_model
from activelabel.training.runs.config import RunConfig, validate
from activelabel.training.runs.ranking import child_entry
from activelabel.training.runs.review import children, review, validation_images, warnings

MODELS = ["resnet18", "vit_b_16"]


def _grid(**extra):
    options = {"dataset": 1, "mode": "grid", "models": MODELS, "grid": {"batch_size": [4, 8]}, **extra}
    return validate(RunConfig.from_dict(options), "classification")


def test_each_model_of_a_grid_shows_its_own_learning_rate_default():
    config = _grid()
    got = children(config, 0)
    assert [c["id"] for c in got] == ["c1", "c2", "c3", "c4"]
    rates = {c["model"]: c["params"]["lr"] for c in got}
    assert rates == {"resnet18": 0.001, "vit_b_16": 0.0001}
    assert all("lr" in c["defaults"] and "batch_size" not in c["defaults"] for c in got)
    assert {c["params"]["batch_size"] for c in got} == {4, 8}
    assert got[0]["label"] == get_model(got[0]["model"]).label


def test_the_review_shows_what_config_yaml_and_run_json_store():
    """The values of each training are the ones its config.yaml holds and its run.json entry names."""
    config = _grid(params={"epochs": 3, "optimizer": "sgd"})
    trainings = config.children(0)
    for index, (shown, child) in enumerate(zip(children(config, 0), trainings, strict=True)):
        stored = RunConfig.from_yaml(child.to_yaml())
        effective = stored.effective_params(get_model(stored.model))
        assert shown["params"] == {name: effective[name] for name in shown["params"]}
        entry = child_entry(config, child, index, 1)
        assert (shown["id"], shown["model"], shown["values"]) == (
            entry["id"],
            entry["model"],
            entry["values"],
        )
    assert RunConfig.from_yaml(review(config, 0, {}, [])["config_yaml"]) == config


def test_a_custom_augmentation_lists_its_techniques():
    options = {
        "dataset": 1,
        "model": "resnet18",
        "params": {"augmentation": "custom"},
        "augmentations": [{"name": "hflip", "params": {}}],
    }
    config = validate(RunConfig.from_dict(options), "classification")
    (single,) = children(config, 0)
    assert single["id"] == "c1" and single["values"] == {} and single["augmentations"] == ["hflip"]


def test_all_folds_give_one_training_per_fold():
    config = validate(
        RunConfig.from_dict({"dataset": 1, "model": "resnet18", "fold": "all"}), "classification", 3
    )
    assert [(c["id"], c["fold"]) for c in children(config, 3)] == [("c1", 0), ("c2", 1), ("c3", 2)]


def test_validation_images_of_parts_and_folds():
    assert validation_images({"parts": {"val": ["a", "b"]}}) == 2
    assert validation_images({"folds": [["a", "b", "c"], ["d"]]}) == 1
    assert validation_images({}) == 0


def test_warnings_say_double_compensation_licences_and_few_validation_images():
    params = {"sampling": "balanced", "class_weights": "inverse"}
    config = validate(
        RunConfig.from_dict({"dataset": 1, "model": "resnet18", "params": params}), "classification"
    )
    yolo = get_model("yolo26n")
    licence = licence_of_model(yolo)
    assert licence is LICENCES[licence.id]
    trainings = [*config.children(0), RunConfig(model="yolo26n", dataset=1)]
    found = warnings(trainings, {"parts": {"val": ["a"]}}, [licence])
    assert found == [
        {"code": "double_compensation", "params": {"n": 1, "total": 2}},
        {"code": "licence", "params": {"name": licence.name, "models": ["yolo26n"]}},
        {"code": "few_val_images", "params": {"n": 1, "min": 10}},
    ]


def test_a_sound_selection_has_no_warning():
    config = validate(RunConfig.from_dict({"dataset": 1, "model": "resnet18"}), "classification")
    assert warnings(config.children(0), {"parts": {"val": list("abcdefghijkl")}}, []) == []
