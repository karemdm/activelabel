import pytest
from ann_helpers import make_manifest, write

from activelabel.annotations import detect_format, parse
from activelabel.labels.model import task_of
from activelabel.labels.tasks import Task


@pytest.fixture
def env(tmp_path):
    manifest = make_manifest(tmp_path / "p", ["a.png", "b.png", "sub/c.png"])
    recs = {r.name: r for r in manifest.all()}
    return tmp_path / "files", manifest.all(), recs


def classes_of(res, recs):
    return {name: [lb.label for lb in res.labels.get(rec.id, [])] for name, rec in recs.items()}


def test_the_project_decides_what_a_csv_is(env):
    """#3520: the same file is classes in a classification project and values in another."""
    folder, _images, _recs = env
    path = write(folder, "v.csv", "filename,class\na.png,cat\nb.png,dog\n")
    assert detect_format([path], Task.CLASSIFICATION) == "classcsv"
    assert detect_format([path], Task.REGRESSION) == "regression"
    assert detect_format([path], Task.DETECTION) == "regression"
    assert detect_format([path]) == "regression"


@pytest.mark.parametrize("header", ["filename,class", "image,label", "File;Label", "class,path"])
def test_filename_class_and_filename_label_import_as_classes(env, header):
    folder, images, recs = env
    delimiter = ";" if ";" in header else ","
    rows = [("a.png", "cat"), ("b.png", "dog"), ("sub/c.png", "cat")]
    first, second = header.split(delimiter)
    lines = [(n, c) if first.lower() in ("filename", "image", "file", "path") else (c, n) for n, c in rows]
    path = write(folder, "v.csv", header + "\n" + "\n".join(delimiter.join(r) for r in lines) + "\n")
    res = parse([path], "classcsv", images)
    assert res.format == "classcsv" and res.files == ["v.csv"] and not res.problems
    assert res.classes == ["cat", "dog"]
    assert classes_of(res, recs) == {"a.png": ["cat"], "b.png": ["dog"], "sub/c.png": ["cat"]}
    assert task_of(res.all_labels()) is Task.CLASSIFICATION


def test_numbers_are_class_names(env):
    folder, images, recs = env
    path = write(folder, "v.csv", "filename,class\na.png,0\nb.png,1\nsub/c.png,10\n")
    res = parse([path], "classcsv", images)
    assert res.classes == ["0", "1", "10"] and not res.problems
    assert classes_of(res, recs)["sub/c.png"] == ["10"]


def test_a_missing_image_and_an_empty_class_are_reported_per_row(env):
    folder, images, recs = env
    path = write(folder, "v.csv", "filename,class\na.png,cat\nnone.png,dog\nb.png,\n")
    res = parse([path], "classcsv", images)
    assert "invalid_annotation" in {p.code for p in res.problems}
    assert res.unmatched_count == 1
    assert classes_of(res, recs) == {"a.png": ["cat"], "b.png": [], "sub/c.png": []}


def test_a_file_with_no_class_column_is_reported(env):
    folder, images, _recs = env
    path = write(folder, "v.csv", "filename,score\na.png,0.5\n")
    res = parse([path], "classcsv", images)
    assert [p.code for p in res.problems] == ["invalid_file"] and not res.labels
