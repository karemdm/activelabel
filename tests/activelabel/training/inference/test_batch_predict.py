import io
import json
import zipfile

import numpy as np
import pytest
from sample_images import make_image
from training_fakes import saved_model_project, wait_for

from activelabel.core.errors import CodedError
from activelabel.training.inference import batch_predict

FINISHED = ("done", "failed", "cancelled")


@pytest.fixture
def project(tmp_path):
    """A classification project with a saved model m1 whose worker is the fake ``predict.py``."""
    client, state, runner = saved_model_project(tmp_path, images=4)
    yield state, runner, state.store.dir(1)
    runner.shutdown()


def png(tmp_path, name, seed=1, size=(40, 30)):
    """Bytes of a small PNG."""
    return make_image(tmp_path / "pics" / name, seed=seed, fmt="PNG", size=size).read_bytes()


def archive(entries):
    """A ``.zip`` in memory with the given ``{name: bytes}``."""
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as out:
        for name, data in entries.items():
            out.writestr(name, data)
    buffer.seek(0)
    return buffer


def rle(mask):
    """Run-length counts of a boolean mask (row-major, zeros first), as the predict worker sends them."""
    flat = np.concatenate([[False], mask.ravel()])
    edges = np.flatnonzero(flat[1:] != flat[:-1]) + 1
    counts = np.diff(np.concatenate([[1], edges, [flat.size]])).tolist()
    return {"size": list(mask.shape), "counts": counts}


def finished(project_dir):
    return lambda: batch_predict.store(project_dir).read().get("status") in FINISHED


def upload(tmp_path, project_dir, runner, count=3):
    files = [(f"photo {k}.png", io.BytesIO(png(tmp_path, f"{k}.png", seed=k))) for k in range(count)]
    return batch_predict.add_files(project_dir, runner, files)


def test_images_and_zips_are_kept_and_the_rest_rejected(project, tmp_path):
    state, runner, project_dir = project
    zipped = archive(
        {
            "inside/a.png": png(tmp_path, "z1.png"),
            "notes.txt": b"text",
            "__MACOSX/._a.png": b"junk",
            ".hidden/b.png": png(tmp_path, "z2.png"),
            "bad.png": b"not an image",
        }
    )
    files = [
        ("one.png", io.BytesIO(png(tmp_path, "1.png"))),
        ("broken.jpg", io.BytesIO(b"xx")),
        ("set.zip", zipped),
    ]
    answer = batch_predict.add_files(project_dir, runner, files)
    assert answer == {"files": 2, "rejected": ["broken.jpg", "bad.png"]}
    names = [i["name"] for i in batch_predict._index(project_dir)]  # noqa: SLF001
    assert names == ["one.png", "inside/a.png"]
    assert batch_predict.state_of(runner, project_dir)["waiting"] == 2
    more = batch_predict.add_files(project_dir, runner, [("bad.zip", io.BytesIO(b"no zip"))])
    assert more == {"files": 2, "rejected": ["bad.zip"]}


def test_too_many_files_are_rejected(project, tmp_path, monkeypatch):
    state, runner, project_dir = project
    monkeypatch.setattr(batch_predict, "MAX_FILES", 1)
    data = png(tmp_path, "1.png")
    zipped = archive({"a.png": data})
    files = [("a.png", io.BytesIO(data)), ("b.png", io.BytesIO(data)), ("c.zip", zipped)]
    assert batch_predict.add_files(project_dir, runner, files) == {"files": 1, "rejected": ["b.png", "a.png"]}


def test_a_zip_too_large_is_rejected_whole(project, tmp_path, monkeypatch):
    state, runner, project_dir = project
    monkeypatch.setattr(batch_predict, "MAX_ZIP_ENTRIES", 1)
    zipped = archive({"a.png": png(tmp_path, "1.png"), "b.png": png(tmp_path, "2.png")})
    assert batch_predict.add_files(project_dir, runner, [("big.zip", zipped)]) == {
        "files": 0,
        "rejected": ["big.zip"],
    }


def test_starting_without_images_is_refused(project):
    state, runner, project_dir = project
    with pytest.raises(CodedError) as error:
        batch_predict.start(runner, state.project(1), project_dir, 1)
    assert error.value.code == "batch_prediction_no_images"


def test_a_batch_is_predicted_and_its_images_are_deleted(project, tmp_path):
    state, runner, project_dir = project
    upload(tmp_path, project_dir, runner)
    queued = batch_predict.start(runner, state.project(1), project_dir, 1, confidence=0.4)
    assert queued["status"] in ("queued", "running") and queued["images"] == 3
    wait_for(finished(project_dir))
    data = batch_predict.state_of(runner, project_dir)
    assert data["status"] == "done", data
    assert (data["rows"], data["unreadable"], data["waiting"], data["result"]) == (3, 0, 0, True)
    assert not batch_predict.input_dir(project_dir).exists()
    spec = json.loads((project_dir / "models" / "m1" / "predict_spec.json").read_text())
    assert spec["logits"] is True and spec["threshold"] == pytest.approx(0.4)
    rows = json.loads(batch_predict.result_file(project_dir).read_text())["rows"]
    assert rows[0]["file"] == "photo 0.png" and rows[0]["class"] == "a" and rows[0]["confidence_2"] < 0.5
    text = batch_predict.csv_bytes(project_dir, "en").decode("utf-8-sig").splitlines()
    assert text[0] == "File,Class,Confidence,Class 2,Confidence 2,Class 3,Confidence 3"
    assert text[1].startswith("photo 0.png,a,0.8808,b,0.1192")


def test_an_unreadable_image_is_counted(project, tmp_path):
    state, runner, project_dir = project
    upload(tmp_path, project_dir, runner, count=2)
    batch_predict.start(runner, state.project(1), project_dir, 1, device="skip")
    wait_for(finished(project_dir))
    data = batch_predict.state_of(runner, project_dir)
    assert (data["status"], data["rows"], data["unreadable"]) == ("done", 1, 1)


def test_a_failed_batch_deletes_its_images_too(project, tmp_path):
    state, runner, project_dir = project
    upload(tmp_path, project_dir, runner, count=1)
    batch_predict.start(runner, state.project(1), project_dir, 1, device="fail")
    wait_for(finished(project_dir))
    data = batch_predict.state_of(runner, project_dir)
    assert data["status"] == "failed" and "too strict" in data["error"] and not data["result"]
    assert not batch_predict.input_dir(project_dir).exists()
    with pytest.raises(CodedError) as error:
        batch_predict.csv_bytes(project_dir, "pt")
    assert error.value.code == "batch_prediction_no_result"


def test_a_running_batch_refuses_changes_and_can_be_cancelled(project, tmp_path):
    state, runner, project_dir = project
    upload(tmp_path, project_dir, runner, count=2)
    batch_predict.start(runner, state.project(1), project_dir, 1, device="slow")
    wait_for(lambda: batch_predict.store(project_dir).read().get("done") == 1)
    for call in (
        lambda: batch_predict.add_files(project_dir, runner, []),
        lambda: batch_predict.discard(project_dir, runner),
        lambda: batch_predict.start(runner, state.project(1), project_dir, 1),
    ):
        with pytest.raises(CodedError) as error:
            call()
        assert error.value.code == "batch_prediction_running"
    assert batch_predict.state_of(runner, project_dir)["waiting"] == 0
    batch_predict.cancel(runner, 1, project_dir)
    wait_for(finished(project_dir))
    assert batch_predict.store(project_dir).read()["status"] == "cancelled"
    wait_for(lambda: not batch_predict.input_dir(project_dir).exists())


def test_a_queued_batch_cancelled_never_runs(project, tmp_path):
    state, runner, project_dir = project
    gate: list[bool] = []
    runner.enqueue_tool(1, "block", lambda progress: wait_for(lambda: progress.check() or gate, 30))
    upload(tmp_path, project_dir, runner, count=1)
    assert batch_predict.start(runner, state.project(1), project_dir, 1)["status"] == "queued"
    assert batch_predict.cancel(runner, 1, project_dir)["status"] == "cancelled"
    assert not batch_predict.input_dir(project_dir).exists()
    gate.append(True)
    assert not batch_predict.result_file(project_dir).exists()


def test_discard_deletes_the_waiting_images_and_the_result(project, tmp_path):
    state, runner, project_dir = project
    upload(tmp_path, project_dir, runner, count=1)
    batch_predict.result_file(project_dir).write_text("{}")
    data = batch_predict.discard(project_dir, runner)
    assert data["waiting"] == 0
    assert not (project_dir / batch_predict.FOLDER).exists()


def test_images_left_by_a_job_that_ended_are_deleted_when_read(project, tmp_path):
    state, runner, project_dir = project
    upload(tmp_path, project_dir, runner, count=1)
    batch_predict.store(project_dir).update(status="done", uploading=False)
    assert batch_predict.state_of(runner, project_dir)["waiting"] == 0
    assert not batch_predict.input_dir(project_dir).exists()


def test_a_classifier_row_without_logits_has_the_one_label():
    assert batch_predict.class_row("x.jpg", [{"label": "cat", "score": 0.7}], None, ["cat", "dog"]) == {
        "file": "x.jpg",
        "class": "cat",
        "confidence": 0.7,
    }
    assert batch_predict.class_row("x.jpg", [], None, ["cat"]) == {"file": "x.jpg"}


def test_object_rows_are_in_pixels_of_the_photo():
    event = {"labels": [{"label": "car", "score": 0.91234, "bbox": [0.1, 0.2, 0.5, 0.25]}]}
    image = {"name": "x.jpg", "width": 200, "height": 100}
    assert batch_predict.rows_of("detection", image, event, []) == [
        {
            "file": "x.jpg",
            "class": "car",
            "confidence": 0.9123,
            "x_min": 20.0,
            "y_min": 20.0,
            "x_max": 120.0,
            "y_max": 45.0,
        }
    ]
    assert batch_predict.rows_of("instance", image, {"labels": []}, []) == [{"file": "x.jpg"}]


def test_semantic_rows_count_the_pixels_of_each_class_at_the_photo_size():
    mask = np.zeros((10, 10), dtype=bool)
    mask[:5, :2] = True  # 10 of 100 pixels
    labels = [{"label": "road", "mask": rle(mask)}, {"label": "sky"}]
    rows = batch_predict.rows_of(
        "semantic", {"name": "x.jpg", "width": 40, "height": 20}, {"labels": labels}, []
    )
    assert rows == [{"file": "x.jpg", "class": "road", "pixels": 80}]
    assert batch_predict.rows_of("semantic", {"name": "y", "width": 1, "height": 1}, {"labels": []}, []) == [
        {"file": "y"}
    ]


def test_regression_rows_have_one_column_per_target(project):
    state, runner, project_dir = project
    event = {"labels": [{"label": "age", "value": 3.5}, {"label": "weight", "value": 12}]}
    row = batch_predict.rows_of("regression", {"name": "x.jpg"}, event, ["age", "weight"])
    assert row == [{"file": "x.jpg", "age": 3.5, "weight": 12}]
    result = {"kind": "regression", "targets": ["age", "weight"], "rows": row}
    batch_predict.result_file(project_dir).parent.mkdir(parents=True, exist_ok=True)
    batch_predict.result_file(project_dir).write_text(json.dumps(result))
    pt = batch_predict.csv_bytes(project_dir, "pt")
    assert pt.startswith(b"\xef\xbb\xbf")
    assert pt.decode("utf-8-sig").splitlines() == ["Arquivo;age;weight", "x.jpg;3,5;12"]


def test_the_columns_follow_the_kind():
    assert batch_predict.columns({"kind": "detection"}) == list(batch_predict.BOX_COLUMNS)
    assert batch_predict.columns({"kind": "semantic"}) == list(batch_predict.PIXEL_COLUMNS)
    assert batch_predict.columns({"kind": "classification"}) == list(batch_predict.CLASS_COLUMNS)


def test_softmax_sums_to_one():
    assert sum(batch_predict.softmax([1.0, 2.0, 3.0])) == pytest.approx(1.0)
