from activelabel.workspace.origin import ORIGIN_FILE, Origin, read_origin


def test_origin_roundtrip(tmp_path):
    assert read_origin(tmp_path) is None
    (tmp_path / ORIGIN_FILE).write_text('{"tool": "cvat"}', encoding="utf-8")
    assert read_origin(tmp_path) == {"tool": "cvat"}


def test_origin_as_dict_adds_the_import_time():
    data = Origin("cvat", "http://c", "3", "project", "Street").as_dict()
    assert data["remote_id"] == "3" and data["kind"] == "project" and data["imported_at"]
