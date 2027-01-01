import csv
import io

from activelabel.training.runs.csv import RUN_COLUMNS, metrics_csv, run_row, runs_csv

RUN = {
    "number": 3,
    "name": "=SUM(A1)",
    "tags": ["a", "b"],
    "note": "n",
    "status": "done",
    "created": "2026-01-01T10:00:00+00:00",
    "started": "2026-01-01T10:00:10+00:00",
    "finished": "2026-01-01T10:01:10+00:00",
    "model": "resnet18",
    "dataset": 2,
    "dataset_fingerprint": "abc",
    "device_choice": "cpu",
    "metric": "accuracy",
}
RESULTS = {"val": {"accuracy": 0.5, "loss": 1.0}, "test": {"accuracy": 0.25}}


def _parse(content: bytes, delimiter: str) -> list[list[str]]:
    text = content.decode("utf-8")
    assert text.startswith("﻿")
    return list(csv.reader(io.StringIO(text[1:]), delimiter=delimiter))


def test_run_row_has_one_value_per_column_and_the_final_metric_of_each_part():
    row = dict(zip(RUN_COLUMNS, run_row(RUN, RESULTS), strict=True))
    assert row["number"] == 3 and row["duration"] == 60.0 and row["device"] == "cpu"
    assert row["val"] == 0.5 and row["test"] == 0.25 and row["metric"] == "accuracy"
    assert row["fingerprint"] == "abc" and row["fold"] is None


def test_run_row_without_results_or_times_has_empty_cells():
    row = dict(zip(RUN_COLUMNS, run_row({"number": 1, "metric": "miou"}, None), strict=True))
    assert row["val"] is None and row["test"] is None and row["duration"] is None


def test_run_row_ignores_a_part_value_that_is_not_a_number():
    results = {"metric": "f1", "val": {"f1": [1, 2]}, "test": {"f1": True}}
    row = dict(zip(RUN_COLUMNS, run_row(RUN, results), strict=True))
    assert row["metric"] == "f1" and row["val"] is None and row["test"] is None


def test_pt_csv_uses_semicolon_decimal_comma_and_translated_titles():
    table = _parse(runs_csv([run_row(RUN, RESULTS)], "pt"), ";")
    assert table[0][0] == "Execução" and table[0][1] == "Nome" and len(table[0]) == len(RUN_COLUMNS)
    data = dict(zip(RUN_COLUMNS, table[1], strict=True))
    assert data["val"] == "0,5" and data["duration"] == "60,0" and data["tags"] == "a, b"


def test_en_csv_uses_comma_and_decimal_point_and_neutralises_formulas():
    content = runs_csv([run_row(RUN, RESULTS)], "en")
    assert b"\r\n" in content
    table = _parse(content, ",")
    assert table[0][1] == "Name"
    data = dict(zip(RUN_COLUMNS, table[1], strict=True))
    assert data["val"] == "0.5" and data["name"] == "'=SUM(A1)" and data["fold"] == ""


def test_metrics_csv_flattens_lines_and_unions_the_columns():
    lines = [
        {"epoch": 1, "loss": 0.5, "val": {"acc": 0.1, "per": [1, 2]}},
        {"epoch": 2, "loss": 0.25, "lr": 0.01, "ok": True},
    ]
    table = _parse(metrics_csv(lines, "pt"), ";")
    assert table[0] == ["epoch", "loss", "val.acc", "lr", "ok"]
    assert table[1] == ["1", "0,5", "0,1", "", ""] and table[2] == ["2", "0,25", "", "0,01", "true"]
    assert _parse(metrics_csv(lines, "en"), ",")[1][1] == "0.5"


def test_metrics_csv_of_a_run_without_epochs_is_only_the_mark():
    assert metrics_csv([], "en") == "﻿".encode()
