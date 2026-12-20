"""package_import"""

import hashlib
import io
import json
import pickle
import zipfile

import pytest
from training_fakes import saved_model

from activelabel.training.models import package, package_import
from activelabel.training.models.store import ModelStore


def make_zip(source, changes=None, drop=(), extra=None):
    """A copy of a package zip with some files changed, dropped or added."""
    out = io.BytesIO()
    with zipfile.ZipFile(source) as archive, zipfile.ZipFile(out, "w") as target:
        for name in archive.namelist():
            if name not in drop:
                target.writestr(name, (changes or {}).get(name, archive.read(name)))
        for name, data in (extra or {}).items():
            target.writestr(name, data)
    return out.getvalue()


def with_link(data, name):
    """The zip with a member that is a symbolic link."""
    out = io.BytesIO()
    link = zipfile.ZipInfo(name)
    link.external_attr = 0o120777 << 16
    with zipfile.ZipFile(io.BytesIO(data)) as archive, zipfile.ZipFile(out, "w") as target:
        for member in archive.namelist():
            if member != name:
                target.writestr(member, archive.read(member))
        target.writestr(link, "best.pt")
    return out.getvalue()


@pytest.fixture
def packed(setup):
    client, state, runner = setup
    number = saved_model(state, runner)
    (ModelStore(state.store.dir(1)).path(number) / "model.onnx").write_bytes(b"onnx")
    response = client.get(f"/api/projects/1/models/{number}/package")
    assert response.status_code == 200
    return client, state, response.content, number


def upload(client, project, data, note=""):
    return client.post(
        f"/api/projects/{project}/models/import", files={"file": ("package.zip", data)}, data={"note": note}
    )


def new_project(state, task="classification", classes=("a", "b", "c")):
    name = f"Other {len(state.store.list())}"
    return state.store.create(name, "", task, list(classes)).id


def test_a_package_imported_in_another_project_keeps_the_weights_and_the_lineage(packed):
    client, state, data, number = packed
    original = client.get(f"/api/projects/1/models/{number}").json()
    pid = new_project(state)
    response = upload(client, pid, data, " from a colleague ")
    assert response.status_code == 200, response.text
    card = response.json()
    assert card["source"] == "imported" and card["run"] is None and card["number"] == 1 and card["current"]
    assert card["note"] == "from a colleague"
    assert card["model"] == original["model"] and card["classes"] == ["a", "b"] and card["can_predict"]
    assert card["sha256"] == original["sha256"] and card["resize"] == original["resize"]
    assert "dataset" not in card and "fold" not in card and "dataset_fingerprint" not in card
    assert card["origin"]["run"] == original["run"] and card["origin"]["dataset"] == original["dataset"]
    assert card["origin"]["sha256"] == original["sha256"]
    assert card["exports"]["onnx"]["status"] == "done" and card["export_formats"]
    folder = ModelStore(state.store.dir(pid)).path(1)
    mine = ModelStore(state.store.dir(1)).path(number)
    for name in ("best.pt", "model.onnx", "config.yaml", "results.json", "environment.txt"):
        assert (folder / name).read_bytes() == (mine / name).read_bytes()
    assert not list(folder.parent.glob(".import-*")) and not list(folder.parent.glob(".upload-*"))
    assert card["size"] == (folder / "best.pt").stat().st_size
    # packed again, the imported model keeps the lineage of the first one
    again = client.get(f"/api/projects/{pid}/models/1/package")
    assert again.status_code == 200
    second = upload(client, new_project(state), again.content).json()
    assert second["source"] == "imported" and second["origin"] == card["origin"]


def test_classes_the_project_lacks_are_listed_with_the_classes_of_the_model(packed):
    client, state, data, _ = packed
    pid = new_project(state, classes=("a", "z"))
    response = upload(client, pid, data)
    body = response.json()
    assert response.status_code == 400 and body["code"] == "package_classes_mismatch"
    assert body["params"] == {"missing": ["b"], "classes": ["a", "b"]}
    assert client.get(f"/api/projects/{pid}/models").json()["models"] == []


def test_another_kind_of_project_is_refused(packed):
    client, state, data, _ = packed
    response = upload(client, new_project(state, "detection"), data)
    assert response.status_code == 400 and response.json()["code"] == "package_wrong_task"
    assert response.json()["params"] == {"kind": "classification", "project": "detection"}


def test_a_changed_or_missing_file_is_refused_by_its_hash(packed, tmp_path):
    client, state, data, _ = packed
    source = tmp_path / "p.zip"
    source.write_bytes(data)
    pid = new_project(state)
    for name in ("best.pt", "model.onnx"):
        response = upload(client, pid, make_zip(source, {name: b"changed"}))
        assert response.status_code == 400 and response.json()["code"] == "package_hash_mismatch"
        assert response.json()["params"] == {"file": name}
    assert (
        upload(client, pid, make_zip(source, drop=("model.onnx",))).json()["code"] == "package_hash_mismatch"
    )
    card = json.loads(zipfile.ZipFile(source).read("model.json"))
    nohash = make_zip(source, {"model.json": json.dumps({**card, "sha256": None})})
    assert upload(client, pid, nohash).json()["code"] == "package_hash_mismatch"
    assert client.get(f"/api/projects/{pid}/models").json()["models"] == []


class RunsCode:
    """Creates a file when unpickled: what a malicious best.pt does (#1658)."""

    def __init__(self, path):
        self.path = path

    def __reduce__(self):
        return (open, (str(self.path), "w"))


def test_weights_that_run_code_are_refused_even_with_a_matching_hash(packed, tmp_path):
    """The hash is written by whoever made the package: it proves nothing about the weights (#1658)."""
    client, state, data, _ = packed
    source = tmp_path / "p.zip"
    source.write_bytes(data)
    evil = io.BytesIO()
    with zipfile.ZipFile(evil, "w") as weights:
        weights.writestr(
            "best/data.pkl", pickle.dumps({"state_dict": {}, "x": RunsCode(tmp_path / "ran")}, 2)
        )
    card = json.loads(zipfile.ZipFile(source).read("model.json"))
    card["sha256"] = hashlib.sha256(evil.getvalue()).hexdigest()
    changed = make_zip(source, {"best.pt": evil.getvalue(), "model.json": json.dumps(card)})
    pid = new_project(state)
    response = upload(client, pid, changed)
    assert response.status_code == 400 and response.json()["code"] == "model_weights_unsafe"
    assert response.json()["params"] == {"file": "best.pt", "names": f"{open.__module__}.open"}
    assert client.get(f"/api/projects/{pid}/models").json()["models"] == []
    assert not (tmp_path / "ran").exists()


def test_a_zip_that_is_not_a_package_is_refused(packed, tmp_path):
    client, state, data, _ = packed
    source = tmp_path / "p.zip"
    source.write_bytes(data)
    pid = new_project(state)
    card = json.loads(zipfile.ZipFile(source).read("model.json"))
    newer = {"model.json": json.dumps({**card, "package": {"format_version": 99}})}
    cases = {
        "package_not_a_model": [
            b"not a zip",
            make_zip(source, drop=("config.yaml",)),
            make_zip(source, {"model.json": b"[1"}),
            make_zip(source, {"model.json": json.dumps({**card, "package": None})}),
        ],
        "package_newer": [make_zip(source, newer)],
        "package_path_unsafe": [
            make_zip(source, extra={"../evil.txt": b"x"}),
            make_zip(source, extra={"sub/best.pt": b"x"}),
            make_zip(source, extra={"other.bin": b"x"}),
            with_link(data, "README.txt"),
        ],
        "package_model_unknown": [make_zip(source, {"model.json": json.dumps({**card, "model": "nope"})})],
    }
    for code, zips in cases.items():
        for blob in zips:
            response = upload(client, pid, blob)
            assert (response.status_code, response.json()["code"]) == (400, code)
    none = client.post(f"/api/projects/{pid}/models/import")
    assert none.status_code == 400 and none.json()["code"] == "package_no_file"
    assert client.get(f"/api/projects/{pid}/models").json()["models"] == []


def test_not_enough_disk_is_refused_before_unpacking(packed, monkeypatch):
    client, state, data, _ = packed
    monkeypatch.setattr(package_import.shutil, "disk_usage", lambda path: type("U", (), {"free": 1})())
    response = upload(client, new_project(state), data)
    assert response.status_code == 400 and response.json()["code"] == "not_enough_disk"


def test_the_card_of_a_package_has_the_hash_of_what_it_holds(packed):
    _, _, data, _ = packed
    archive = zipfile.ZipFile(io.BytesIO(data))
    card = json.loads(archive.read("model.json"))
    assert card["sha256"] == hashlib.sha256(archive.read("best.pt")).hexdigest()
    assert card["package"]["format_version"] == package.PACKAGE_FORMAT


def test_a_model_the_project_already_has_is_refused_with_its_number(packed):
    client, state, data, number = packed
    pid = new_project(state)
    assert upload(client, pid, data).status_code == 200
    again = upload(client, pid, data)
    assert again.status_code == 400 and again.json()["code"] == "package_already_here"
    assert again.json()["params"] == {"n": 1}
    home = upload(client, 1, data)  # sent back to the project it was trained in
    assert home.status_code == 400 and home.json()["params"] == {"n": number}
    assert len(client.get(f"/api/projects/{pid}/models").json()["models"]) == 1
