import uuid

import fiftyone as fo
import pytest

from activelabel.core.errors import CodedError
from activelabel.curation.evaluation import fiftyone as ef
from activelabel.curation.evaluation import regression
from activelabel.fiftyone_bridge import fields
from activelabel.labels.model import Label
from activelabel.labels.tasks import Task


def test_the_predicted_values_skip_labels_without_a_number():
    labels = [Label("age", value=3.0), Label("weight", value=None), Label("size", value=float("nan"))]
    assert regression.predicted_values(labels) == {"age": 3.0}


def test_the_spread_is_the_standard_deviation_or_one_when_the_target_does_not_vary():
    truth = {"a": {"age": 1.0, "kg": 5.0}, "b": {"age": 3.0, "kg": 5.0}}
    assert regression.spreads(truth) == {"age": 1.0, "kg": 1.0}
    assert regression.spreads({"a": {"age": 0.0}, "b": {"age": 4.0}}) == {"age": 2.0}


def test_the_training_spreads_come_from_target_std_or_back_from_the_normalised_mae():
    assert regression.training_spreads({"target_std": {"age": 2.0, "kg": 0.0}}) == {"age": 2.0}
    old = {"val": {"per_target": {"age": {"mae": 3.0, "nmae": 1.5}, "kg": {"mae": 0.0, "nmae": 0.0}}}}
    old["test"] = {"per_target": {"age": {"mae": 9.0, "nmae": 1.0}, "kg": {"mae": 4.0, "nmae": 0.5}}}
    assert regression.training_spreads(old) == {"age": 2.0, "kg": 8.0}  # the first part that tells wins
    assert regression.training_spreads({}) == {}


def test_the_error_of_an_image_is_normalised_by_the_spread_of_each_target():
    errors = regression.image_errors({"age": 10.0, "kg": 50.0, "cm": 3.0}, {"age": 12.0, "kg": 40.0})
    assert errors == {"age": 2.0, "kg": 10.0}  # cm was not predicted
    assert regression.image_score(errors, {"age": 2.0, "kg": 20.0}) == 0.75  # (1 + 0.5) / 2
    assert regression.image_score({}, {}) is None


def test_the_metrics_of_each_target_and_the_overall_numbers():
    truth = {"a": {"age": 1.0}, "b": {"age": 3.0}, "c": {"age": 5.0}}
    predicted = {"a": {"age": 2.0}, "b": {"age": 3.0}, "c": {"age": 4.0}}
    spread = regression.spreads(truth)
    rows = regression.target_rows(truth, predicted, spread)
    assert len(rows) == 1 and rows[0]["target"] == "age" and rows[0]["images"] == 3
    assert rows[0]["mae"] == pytest.approx(2 / 3, abs=1e-6) and rows[0]["r2"] == pytest.approx(0.75)
    assert rows[0]["mae_norm"] == pytest.approx((2 / 3) / spread["age"], abs=1e-6)
    assert rows[0]["rmse_norm"] == pytest.approx((2 / 3) ** 0.5 / spread["age"], abs=1e-6)
    main = regression.overall(rows)
    assert main["mae"] == rows[0]["mae"] and main["rmse"] == rows[0]["rmse"] and main["r2"] == rows[0]["r2"]
    two = regression.overall([{**rows[0], "r2": 0.5}, {**rows[0], "target": "kg", "r2": 1.0}])
    assert two["r2"] == 0.75 and "mae" not in two  # values of different units are not averaged
    assert two["rmse_norm"] == rows[0]["rmse_norm"]
    assert regression.overall([]) == {"rmse_norm": None, "mae_norm": None, "r2": None}


def test_a_target_whose_real_values_do_not_vary_has_no_r2_and_stays_out_of_the_mean():
    constant = regression.target_row("lote", [(3.0, 3.0)] * 3, 1.0)
    assert constant["r2"] is None and constant["mae"] == 0.0
    varying = regression.target_row("peso", [(1.0, 1.0), (2.0, 2.0), (3.0, 3.0)], 1.0)
    assert regression.overall([varying, constant])["r2"] == varying["r2"]
    assert regression.overall([constant])["r2"] is None


def test_the_worst_images_have_the_largest_error_and_a_perfect_one_is_left_out():
    scores = {"a": 0.2, "b": 0.9, "c": 0.0, "d": None, "e": 0.9}
    assert regression.worst(scores, 50) == ["b", "e", "a"]
    assert regression.worst(scores, 1) == ["b"]


@pytest.fixture
def dataset(tmp_path):
    data = fo.Dataset(f"test-evaluation-{uuid.uuid4().hex[:8]}")
    targets = fields.target_fields(["Age", "Weight"])
    for name in targets.values():
        data.add_sample_field(name, fo.FloatField)
    data.info = {fields.TARGETS_INFO: targets}
    data.save()
    rows = [(1.0, 10.0), (3.0, 20.0), (5.0, None), (7.0, 40.0)]
    samples = []
    for k, (age, weight) in enumerate(rows):
        sample = fo.Sample(filepath=str(tmp_path / f"{k}.png"), image_id=f"i{k}")
        sample[targets["Age"]], sample[targets["Weight"]] = age, weight
        samples.append(sample)
    data.add_samples(samples)
    yield data
    data.delete()


@pytest.mark.integration
def test_a_regression_model_is_evaluated_with_its_errors_and_worst_images(dataset):
    predictions = {
        "i0": [Label("Age", value=1.0), Label("Weight", value=10.0)],  # perfect
        "i1": [Label("Age", value=6.0), Label("Weight", value=20.0)],  # far off in age
        "i2": [Label("Age", value=5.5)],
        "i3": [Label("Age", value=7.0), Label("Weight", value=50.0)],
        "gone": [Label("Age", value=1.0)],  # deleted meanwhile
    }
    result = ef.evaluate(dataset, Task.REGRESSION, 2, predictions)
    assert result["kind"] == "regression" and result["images"] == 4 and result["view"] == "evaluation m2"
    assert [r["target"] for r in result["targets"]] == ["Age", "Weight"]
    assert result["targets"][1]["images"] == 3 and result["targets"][1]["mae"] == pytest.approx(
        10 / 3, abs=1e-6
    )
    assert set(result["metrics"]) == {"rmse_norm", "mae_norm", "r2"}
    assert result["worst"][0] == "i1" and "i0" not in result["worst"]
    assert list(result["worst_notes"]) == result["worst"] and result["worst_notes"]["i1"]["error"] > 0
    assert result["fields"] == ["eval_m2_pred", "eval_m2_errors", "eval_m2"]
    sample = dataset.match(fo.ViewField("image_id") == "i3").first()
    assert (
        sample["eval_m2_errors"] == {"Age": 0.0, "Weight": 10.0} and sample["eval_m2_pred"]["Weight"] == 50.0
    )
    assert sample["eval_m2"] > 0
    assert len(dataset.load_saved_view("evaluation m2")) == 4
    ef.forget(dataset, 2)
    assert not any(dataset.has_sample_field(f) for f in result["fields"])


@pytest.mark.integration
def test_a_regression_evaluation_normalises_by_the_training_spread(dataset):
    predictions = {"i0": [Label("Age", value=3.0), Label("Weight", value=10.0)]}
    result = ef.evaluate(dataset, Task.REGRESSION, 2, predictions, spreads={"Age": 4.0})
    age, weight = result["targets"]
    assert age["mae_norm"] == pytest.approx(0.5) and weight["mae_norm"] == 0.0  # Weight: its own spread
    assert result["worst_notes"]["i0"]["error"] == pytest.approx(0.25)


@pytest.mark.integration
def test_a_regression_evaluation_without_any_comparable_value_is_refused(dataset):
    with pytest.raises(CodedError) as caught:
        ef.evaluate(dataset, Task.REGRESSION, 2, {"i0": [Label("Height", value=1.0)]})
    assert caught.value.code == "no_images_in_part"
