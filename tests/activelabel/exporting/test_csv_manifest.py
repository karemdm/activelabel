"""The CSV manifest of a regression export (#962)."""

import csv
import io

from activelabel.exporting.csv_manifest import MANIFEST_NAME, manifest_csv
from activelabel.labels.model import Label


def test_the_manifest_has_one_row_per_image_with_its_split_and_values():
    rows = [
        ("a.png", "train", [Label("w", value=1.5), Label("h", value=-2.0)]),
        ("b,c.png", "val", [Label("w", value=3.0)]),
        ("d.png", "fold_1", []),
    ]
    text = manifest_csv(rows, ["w", "h"])
    assert MANIFEST_NAME == "manifest.csv"
    assert list(csv.reader(io.StringIO(text))) == [
        ["image", "split", "w", "h"],
        ["a.png", "train", "1.5", "-2.0"],
        ["b,c.png", "val", "3.0", ""],
        ["d.png", "fold_1", "", ""],
    ]


def test_the_first_value_of_a_target_is_kept_and_labels_without_value_are_skipped():
    labels = [Label("w"), Label("w", value=0.25), Label("w", value=9.0)]
    assert manifest_csv([("a.png", "test", labels)], ["w"]).splitlines()[1] == "a.png,test,0.25"


def test_numbers_are_written_so_they_read_back_exactly():
    value = 0.1 + 0.2
    cell = manifest_csv([("a.png", "train", [Label("w", value=value)])], ["w"]).splitlines()[1].split(",")[2]
    assert float(cell) == value
