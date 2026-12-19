"""Image and video paths of an unpacked project package (#1657)."""

import pickle
import zipfile
from pathlib import Path

import pytest

from activelabel.core.errors import CodedError
from activelabel.core.storage import read_json, write_json
from activelabel.workspace.package_paths import (
    check_images,
    check_stored_paths,
    check_videos,
    check_weights_files,
)


def _image(image_id: str = "ab12", file: object = "images/ab12.jpg") -> dict[str, object]:
    return {
        "id": image_id,
        "name": "a.jpg",
        "file": file,
        "width": 1,
        "height": 1,
        "size_bytes": 1,
        "added": "",
    }


def test_safe_paths_are_kept_in_their_plain_form(tmp_path: Path) -> None:
    write_json(
        tmp_path / "images.json", [_image(file="images\\ab12.jpg"), _image("cd34", "./images/cd34.png")]
    )
    write_json(tmp_path / "videos.json", [{"id": "v1", "ext": ".mp4"}])
    check_stored_paths(tmp_path)
    assert [i["file"] for i in read_json(tmp_path / "images.json")] == ["images/ab12.jpg", "images/cd34.png"]


def test_a_project_without_lists_passes(tmp_path: Path) -> None:
    check_stored_paths(tmp_path)
    assert not (tmp_path / "images.json").exists()


@pytest.mark.parametrize(
    "file", ["../../../outside/canary.txt", "C:/Windows/win.ini", "/etc/passwd", "images/../../x", "", None]
)
def test_an_image_file_outside_the_project_is_refused(tmp_path: Path, file: object) -> None:
    write_json(tmp_path / "images.json", [_image(), _image("cd34", file)])
    with pytest.raises(CodedError) as caught:
        check_images(tmp_path)
    assert caught.value.code == "package_path_unsafe"


@pytest.mark.parametrize("image_id", ["..\\..\\x", "../x", "", 7])
def test_an_image_id_that_is_a_path_is_refused(tmp_path: Path, image_id: object) -> None:
    write_json(tmp_path / "images.json", [_image(image_id=image_id)])  # type: ignore[arg-type]
    with pytest.raises(CodedError) as caught:
        check_images(tmp_path)
    assert caught.value.code == "package_path_unsafe"


@pytest.mark.parametrize("video", [{"id": "../v"}, {"id": "v", "ext": "/../../x"}, {"id": "v", "ext": "mp4"}])
def test_a_video_that_names_a_file_elsewhere_is_refused(tmp_path: Path, video: dict[str, str]) -> None:
    write_json(tmp_path / "videos.json", [video])
    with pytest.raises(CodedError) as caught:
        check_videos(tmp_path)
    assert caught.value.code == "package_path_unsafe"


def test_a_list_that_is_not_a_list_of_objects_is_invalid(tmp_path: Path) -> None:
    write_json(tmp_path / "images.json", {"not": "a list"})
    with pytest.raises(CodedError) as caught:
        check_images(tmp_path)
    assert caught.value.code == "package_invalid"


class RunsCode:
    """Creates a file when unpickled: what a malicious best.pt does (#1658)."""

    def __init__(self, path: Path) -> None:
        self.path = path

    def __reduce__(self) -> tuple[object, tuple[str, str]]:
        return (open, (str(self.path), "w"))


def _weights(path: Path, value: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr("best/data.pkl", pickle.dumps(value, protocol=2))


def test_plain_weights_of_the_models_pass(tmp_path: Path) -> None:
    _weights(tmp_path / "models" / "m1" / "best.pt", {"state_dict": {}})
    check_weights_files(tmp_path)


@pytest.mark.parametrize("name", ["models/m1/best.pt", "runs/r1/last.pt"])
def test_weights_that_run_code_refuse_the_package(tmp_path: Path, name: str) -> None:
    _weights(tmp_path / name, {"x": RunsCode(tmp_path / "ran")})
    with pytest.raises(CodedError) as caught:
        check_stored_paths(tmp_path)
    assert caught.value.code == "model_weights_unsafe" and caught.value.params["file"] == name
    assert not (tmp_path / "ran").exists()
