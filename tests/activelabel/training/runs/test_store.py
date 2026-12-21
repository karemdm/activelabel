import json
from pathlib import Path

import pytest

from activelabel.core.errors import CodedError
from activelabel.training.runs.config import RunConfig
from activelabel.training.runs.store import (
    MAX_NAME,
    MAX_NOTE,
    MAX_TAG,
    MAX_TAGS,
    RunBusy,
    RunNotFound,
    RunStore,
)


def _cfg(**kw):
    return RunConfig(**{"dataset": 1, "model": "resnet18", **kw})


def _rename_in_use(path, target):
    raise PermissionError(f"in use: {path}")


def _rmtree_leaves_files(path, ignore_errors=False):
    assert ignore_errors  # a file still open must not fail the deletion


def test_run_store_numbers_and_files(tmp_path):
    store = RunStore(tmp_path)
    assert store.list() == []
    first = store.create(_cfg())
    assert first["number"] == 1 and first["status"] == "queued" and first["children"] == []
    assert (tmp_path / "runs" / "r1" / "config.yaml").exists()
    assert store.config(1) == _cfg()
    store.create(_cfg())
    store.delete(2)
    assert not (tmp_path / "runs" / "r2").exists()
    assert store.create(_cfg())["number"] == 3  # never reused
    assert [r["number"] for r in store.list()] == [3, 1]

    store.update(1, status="running", started="t")
    assert store.get(1)["status"] == "running" and store.get(1)["created"] == first["created"]
    with pytest.raises(RunBusy):
        store.delete(1)
    with pytest.raises(ValueError):
        store.update(1, status="weird")
    store.update(1, status="done")
    assert store.metrics(1) == [] and store.results(1) is None
    folder = tmp_path / "runs" / "r1"
    (folder / "metrics.jsonl").write_text('{"epoch": 1}\n{"epoch": 2}\n{"epo', encoding="utf-8")
    (folder / "results.json").write_text('{"best": 2}', encoding="utf-8")
    assert store.metrics(1) == [{"epoch": 1}, {"epoch": 2}] and store.results(1) == {"best": 2}
    store.delete(1)
    assert not folder.exists() and not list((tmp_path / "runs").glob(".deleting-*"))
    with pytest.raises(RunNotFound):
        store.get(1)


def test_a_finished_run_drops_its_checkpoints_and_keeps_its_weights(tmp_path):
    store = RunStore(tmp_path)
    store.create(_cfg())
    folder = store.path(1)
    child = folder / "children" / "c1"
    child.mkdir(parents=True)
    for place in (folder, child):
        (place / "best.pt").write_bytes(b"w" * 3)
        (place / "last.pt").write_bytes(b"c" * 5)
    assert store.drop_checkpoints(1) == 10
    kept = sorted(p.relative_to(folder).as_posix() for p in folder.rglob("*.pt"))
    assert kept == ["best.pt", "children/c1/best.pt"]
    assert store.drop_checkpoints(1) == 0  # nothing left to drop
    assert store.drop_checkpoints(99) == 0  # no folder


def test_old_run_without_labels_reads_with_defaults(tmp_path):
    store = RunStore(tmp_path)
    store.create(_cfg())
    path = tmp_path / "runs" / "r1" / "run.json"
    data = json.loads(path.read_text(encoding="utf-8"))
    for key in ("name", "note", "tags"):
        del data[key]  # a run written before the labels existed
    path.write_text(json.dumps(data), encoding="utf-8")
    assert store.get(1)["name"] == "" and store.get(1)["note"] == "" and store.get(1)["tags"] == []
    assert store.list()[0]["tags"] == []
    store.get(1)["tags"].append("x")
    assert store.get(1)["tags"] == []  # the default list is not shared


def test_describe_keeps_the_fields_not_sent_and_cleans_tags(tmp_path):
    store = RunStore(tmp_path)
    store.create(_cfg())
    run = store.describe(1, name="  Strong aug ", tags=["a", " A ", "", "b  c"])
    assert run["name"] == "Strong aug" and run["tags"] == ["a", "b c"] and run["note"] == ""
    assert store.describe(1, note="n")["name"] == "Strong aug"
    assert store.describe(1, name=None, tags=None)["name"] == "" and store.get(1)["tags"] == []
    with pytest.raises(RunNotFound):
        store.describe(9, name="x")


@pytest.mark.parametrize(
    ("fields", "code", "params"),
    [
        ({"name": "x" * (MAX_NAME + 1)}, "run_name_too_long", {"max": MAX_NAME}),
        ({"note": "x" * (MAX_NOTE + 1)}, "run_note_too_long", {"max": MAX_NOTE}),
        ({"name": 5}, "run_text_invalid", {}),
        ({"tags": "a"}, "run_tags_invalid", {}),
        ({"tags": ["a", 1]}, "run_tags_invalid", {}),
        ({"tags": ["x" * (MAX_TAG + 1)]}, "run_tag_too_long", {"max": MAX_TAG}),
        ({"tags": [f"t{k}" for k in range(MAX_TAGS + 1)]}, "run_tags_too_many", {"max": MAX_TAGS}),
    ],
)
def test_describe_refuses_with_a_code(tmp_path, fields, code, params):
    store = RunStore(tmp_path)
    store.create(_cfg())
    with pytest.raises(CodedError) as caught:
        store.describe(1, **fields)
    assert caught.value.code == code and caught.value.params == params
    assert store.get(1)["name"] == ""  # nothing was saved


def test_limits_are_inclusive(tmp_path):
    store = RunStore(tmp_path)
    store.create(_cfg())
    run = store.describe(1, name="x" * MAX_NAME, note="y" * MAX_NOTE, tags=["z" * MAX_TAG] * 2)
    assert len(run["name"]) == MAX_NAME and len(run["note"]) == MAX_NOTE and len(run["tags"]) == 1


def test_delete_leaves_a_run_whole_when_a_file_is_in_use(tmp_path, monkeypatch):
    store = RunStore(tmp_path)
    store.create(_cfg())
    monkeypatch.setattr("activelabel.core.storage.time.sleep", lambda seconds: None)
    monkeypatch.setattr(Path, "rename", _rename_in_use)
    with pytest.raises(PermissionError):
        store.delete(1)
    monkeypatch.undo()
    assert store.get(1)["number"] == 1 and (tmp_path / "runs" / "r1" / "config.yaml").exists()


def test_delete_hides_the_run_even_when_its_folder_is_not_fully_removed(tmp_path, monkeypatch):
    store = RunStore(tmp_path)
    store.create(_cfg())
    store.create(_cfg())
    monkeypatch.setattr("activelabel.training.runs.store.shutil.rmtree", _rmtree_leaves_files)
    store.delete(1)
    monkeypatch.undo()
    assert [r["number"] for r in store.list()] == [2] and not (tmp_path / "runs" / "r1").exists()
    assert (tmp_path / "runs" / ".deleting-r1").exists()  # what Windows kept open waits for the next try
    store.delete(2)
    assert not list((tmp_path / "runs").glob("*r[12]"))
