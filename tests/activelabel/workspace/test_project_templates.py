"""Project templates kept in the workspace (#4060)."""

import threading
import time

import pytest

from activelabel.core.errors import CodedError, ConflictError, NotFoundError
from activelabel.workspace import project_templates
from activelabel.workspace.project_templates import FIELDS, TemplateStore, draft_of
from activelabel.workspace.projects import ProjectStore


def _project(tmp_path):
    store = ProjectStore(tmp_path / "projects")
    project = store.create("Det", "boxes", "detection", ["car", "person"])
    return store.update(project.id, class_colors={"car": "#ff0000"})


def test_a_draft_holds_the_type_classes_and_colors_never_the_work(tmp_path):
    draft = draft_of(_project(tmp_path))
    assert set(draft) == {"name", "description", *FIELDS}
    assert (draft["task"], draft["classes"], draft["class_colors"]) == (
        "detection",
        ["car", "person"],
        {"car": "#ff0000"},
    )
    assert draft["description"] == ""


def test_a_template_is_saved_listed_read_and_deleted(tmp_path):
    templates = TemplateStore(tmp_path)
    saved = templates.save(_project(tmp_path), "  Street  ", "cars")
    assert (saved["id"], saved["name"], saved["description"]) == ("t0001", "Street", "cars")
    assert templates.get("t0001")["classes"] == ["car", "person"]
    second = templates.save(_project(tmp_path / "b"), "Alley")
    assert [item["name"] for item in templates.list()] == ["Alley", "Street"]
    assert second["id"] == "t0002"
    templates.delete("t0001")
    assert [item["id"] for item in templates.list()] == ["t0002"]
    with pytest.raises(NotFoundError):
        templates.delete("t0001")


def test_names_are_unique_ignoring_case_and_checked_as_a_project_name(tmp_path):
    templates, project = TemplateStore(tmp_path), _project(tmp_path)
    templates.save(project, "Street")
    with pytest.raises(ConflictError) as taken:
        templates.save(project, "street")
    assert taken.value.code == "template_name_taken"
    for name, code in [
        ("  ", "template_name_empty"),
        ("x" * 101, "project_name_too_long"),
        ("a\x00b", "control_characters"),
    ]:
        with pytest.raises(CodedError) as refused:
            templates.save(project, name)
        assert refused.value.code == code
    with pytest.raises(CodedError):
        templates.save(project, "Long", "d" * 2001)


@pytest.mark.parametrize("bad", ["../x", "t1", "tabcd", "p0001"])
def test_an_id_that_is_not_a_template_is_not_found(tmp_path, bad):
    with pytest.raises(NotFoundError):
        TemplateStore(tmp_path).get(bad)


def test_a_damaged_file_is_left_out_of_the_list_and_keeps_its_number(tmp_path):
    templates = TemplateStore(tmp_path)
    templates.dir.mkdir()
    (templates.dir / "t0001.json").write_text("{", encoding="utf-8")
    assert templates.list() == []
    assert templates.save(_project(tmp_path), "Street")["id"] == "t0002"


def _slow_now():
    time.sleep(0.05)
    return "2027-01-01T00:00:00Z"


def _save_after(barrier, workspace, project, name, out):
    barrier.wait()
    out.append(TemplateStore(workspace).save(project, name))


def test_saves_at_once_from_two_requests_get_two_ids_and_two_files(tmp_path, monkeypatch):
    # Each request builds its own store: the lock must be the folder's, not the store's (#4378).
    monkeypatch.setattr(project_templates, "now", _slow_now)
    project, saved, barrier = _project(tmp_path), [], threading.Barrier(4)
    threads = [
        threading.Thread(target=_save_after, args=(barrier, tmp_path, project, name, saved))
        for name in ("Cars", "People", "Bikes", "Trucks")
    ]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert sorted(item["id"] for item in saved) == ["t0001", "t0002", "t0003", "t0004"]
    assert len(list((tmp_path / "templates").glob("t*.json"))) == 4


def test_the_same_name_saved_at_once_twice_is_kept_once(tmp_path, monkeypatch):
    monkeypatch.setattr(project_templates, "now", _slow_now)
    project, saved, barrier, errors = _project(tmp_path), [], threading.Barrier(2), []
    threads = [
        threading.Thread(target=_save_or_note, args=(barrier, tmp_path, project, saved, errors))
        for _ in range(2)
    ]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert (len(saved), [error.code for error in errors]) == (1, ["template_name_taken"])


def _save_or_note(barrier, workspace, project, saved, errors):
    try:
        _save_after(barrier, workspace, project, "Cars", saved)
    except ConflictError as error:
        errors.append(error)
