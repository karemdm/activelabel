import pytest
from ann_helpers import make_manifest, write

from activelabel.annotations import detect_format, parse
from activelabel.annotations.parsing import unreadable_file
from activelabel.labels.tasks import Task


@pytest.fixture
def env(tmp_path):
    manifest = make_manifest(tmp_path / "p", ["a.png", "b.png", "sub/c.png"])
    recs = {r.name: r for r in manifest.all()}
    return tmp_path / "files", manifest.all(), recs


def test_label_studio_json_is_no_longer_recognised(env):
    folder, images, _ = env
    tasks = [{"id": 1, "data": {"image": "/data/upload/1/1a2b3c4d-a.png"}, "annotations": [{"result": []}]}]
    path = write(folder, "export.json", tasks)
    assert detect_format([path]) is None
    with pytest.raises(ValueError, match="Unknown annotation format"):
        parse([path], "labelstudio", images)


def test_matching_case_subfolders_and_ambiguity(tmp_path):
    manifest = make_manifest(tmp_path / "p", ["x/a.png", "y/a.png", "Photo.PNG"])
    recs = {r.name: r for r in manifest.all()}
    data = {
        "images": [
            {"id": 1, "file_name": "x/a.png"},  # exact relative name
            {"id": 2, "file_name": "a.png"},  # ambiguous basename
            {"id": 3, "file_name": "photo.png"},  # case-insensitive
            {"id": 4, "file_name": "x/a.png"},  # duplicate entry
        ],
        "categories": [{"id": 1, "name": "cat"}],
        "annotations": [{"image_id": i, "category_id": 1, "bbox": [0, 0, 10, 10]} for i in (1, 2, 3, 4)],
    }
    res = parse([write(tmp_path / "f", "c.json", data)], "coco", manifest.all())
    assert set(res.labels) == {recs["x/a.png"].id, recs["Photo.PNG"].id}
    codes = {p.code: p for p in res.problems}
    assert codes["ambiguous_image_name"].examples == ["a.png"]
    assert "duplicate_image_entry" in codes


def test_detect_none_and_mixed(env):
    folder, _, _ = env
    readme = write(folder, "readme.txt", "hello there")
    coco = write(folder, "c.json", {"images": [], "annotations": []})
    voc = write(folder, "v.xml", "<annotation/>")
    assert detect_format([readme]) is None
    assert detect_format([coco, voc]) is None
    assert detect_format([coco, readme]) == "coco"
    assert detect_format([write(folder, "x.json", {"a": 1})]) is None


def test_an_annotation_named_after_a_repeated_upload_matches_the_first_image(tmp_path):
    manifest = make_manifest(tmp_path / "p", ["a.png"])
    manifest.add_aliases({manifest.all()[0].id: ["copy.png", "a.png"]})
    data = {
        "images": [{"id": 1, "file_name": "copy.png"}],
        "categories": [{"id": 1, "name": "cat"}],
        "annotations": [{"image_id": 1, "category_id": 1, "bbox": [0, 0, 10, 10]}],
    }
    res = parse([write(tmp_path / "f", "c.json", data)], "coco", manifest.all())
    assert set(res.labels) == {manifest.all()[0].id}
    assert manifest.all()[0].aliases == ["copy.png"]  # a name the image already has is not an alias


def test_the_format_of_each_file_comes_from_its_content(tmp_path):
    voc = write(tmp_path, "v.xml", "<annotation><filename>a.png</filename></annotation>")
    cvat = write(tmp_path, "c.xml", "<annotations><version>1.1</version></annotations>")
    other_xml = write(tmp_path, "o.xml", "<html/>")
    cut_xml = write(tmp_path, "cut.xml", "not xml at all")
    values = write(tmp_path, "r.json", {"a.png": {"age": 3}})
    cut_json = write(tmp_path, "cut.json", '{"images": [')
    assert detect_format([voc]) == "voc" and detect_format([cvat]) == "cvat"
    assert detect_format([other_xml]) is None and detect_format([cut_xml]) is None
    assert detect_format([cut_json]) is None
    assert detect_format([values]) == "regression"


def test_yolo_files_are_told_apart_from_names_lists_and_unrelated_text(tmp_path):
    labels = write(tmp_path, "a.txt", "0 0.5 0.5 0.2 0.2\n")
    names = write(tmp_path, "data.yaml", "names: [cat, dog]\n")
    no_names = write(tmp_path, "other.yaml", "path: x\n")
    broken = write(tmp_path, "broken.yml", "names: [cat\n")
    classes = write(tmp_path, "classes.names", "cat\ndog\n")
    paths = write(tmp_path, "train.txt", "images/a.png\nimages/b.png\n")
    empty = write(tmp_path, "empty.txt", "")
    assert detect_format([labels, names]) == "yolo"
    assert detect_format([no_names]) is None and detect_format([broken]) is None
    assert detect_format([classes]) is None and detect_format([paths]) is None
    assert detect_format([empty]) is None


def test_a_csv_is_class_per_image_in_a_classification_project_and_values_in_any_other(tmp_path):
    table = write(tmp_path, "t.csv", "image,class\na.png,cat\n")
    assert detect_format([table], Task.CLASSIFICATION) == "classcsv"
    assert detect_format([table], Task.DETECTION) == "regression"
    assert detect_format([table]) == "regression"


def test_images_in_class_folders_are_the_folders_format(tmp_path):
    files = [tmp_path / "cat" / "1.png", tmp_path / "cat" / "2.png", tmp_path / "dog" / "1.png"]
    for path in files:
        path.parent.mkdir(exist_ok=True)
        path.write_bytes(b"x")
    assert detect_format(files) == "folders"
    assert detect_format(files[:2]) is None


def test_mot_text_is_told_apart_from_yolo_labels(tmp_path):
    mot = write(tmp_path, "gt.txt", "1,1,10,10,20,20,1,1,1\n2,1,11,10,20,20,1,1,1\n")
    assert detect_format([mot]) == "mot"


def test_unreadable_file_says_where_a_json_or_xml_file_is_cut(tmp_path):
    good = write(tmp_path, "g.json", {"a": 1})
    cut = write(tmp_path, "cut.json", '{"images": [\n  1,')
    xml = write(tmp_path, "cut.xml", "<annotation>\n<a>")
    text = tmp_path / "bad.json"
    text.write_bytes(b"\xff\xfe\x00{")
    assert unreadable_file([good, tmp_path / "missing.json"]) is None
    found = unreadable_file([good, cut])
    assert found and (found.file, found.kind, found.line) == ("cut.json", "json", 2)
    xml_found = unreadable_file([xml])
    assert xml_found and (xml_found.kind, xml_found.line) == ("xml", 2)
    assert unreadable_file([text]).kind == "text"


def test_a_video_format_without_a_video_task_and_the_folders_format_are_parsed(env):
    folder, images, _ = env
    with pytest.raises(ValueError, match="video"):
        parse([], "mot", images)
    assert parse([], "folders", images).labels == {}
