"""own_files"""

from __future__ import annotations

import io
import json
import struct
import zipfile
from pathlib import Path
from typing import Any

import pytest
from own_model_cases import code_of

from activelabel.training.models import own_files

SYMLINK = 0o120777 << 16


def make_zip(path: Path, entries: dict[str, bytes], link: str | None = None) -> Path:
    """A zip with these entries (and a symbolic link entry named ``link``, when given)."""
    with zipfile.ZipFile(path, "w") as archive:
        for name, data in entries.items():
            archive.writestr(name, data)
        if link is not None:
            info = zipfile.ZipInfo(link)
            info.external_attr = SYMLINK
            archive.writestr(info, "target")
    return path


def make_safetensors(path: Path, header: dict[str, Any] | None = None) -> Path:
    """A safetensors file with one tensor of four bytes."""
    head = json.dumps(
        header or {"w": {"dtype": "F32", "shape": [1], "data_offsets": [0, 4]}}, separators=(",", ":")
    ).encode()
    path.write_bytes(struct.pack("<Q", len(head)) + head + b"\0\0\0\0")
    return path


def hf_entries(**extra: bytes) -> dict[str, bytes]:
    """The files of a small Hugging Face folder."""
    return {"config.json": b"{}", "model.safetensors": b"weights", **extra}


# --- file names and streams ---


@pytest.mark.parametrize(
    ("name", "suffix"),
    [
        ("a.pt", ".pt"),
        ("a.PTH", ".pt"),
        ("a.ckpt", ".pt"),
        ("w.safetensors", ".safetensors"),
        ("m.ONNX", ".onnx"),
        ("folder.zip", ".zip"),
        ("dir/sub/a.pt", ".pt"),
    ],
)
def test_format_suffix_accepts_the_known_kinds(name: str, suffix: str) -> None:
    assert own_files.format_suffix(name) == suffix


@pytest.mark.parametrize("name", ["model.bin", "run.py", "weights", "", "a.pt.exe", "m.h5"])
def test_format_suffix_refuses_other_files(name: str) -> None:
    assert code_of(own_files.format_suffix, name) == "own_model_file_type"


def test_save_stream_writes_the_upload(tmp_path: Path) -> None:
    target = tmp_path / "up.pt"
    assert own_files.save_stream(io.BytesIO(b"x" * 10), target) == 10
    assert target.read_bytes() == b"x" * 10


def test_save_stream_stops_at_the_limit_and_removes_the_partial_file(tmp_path: Path) -> None:
    target = tmp_path / "up.pt"
    assert code_of(own_files.save_stream, io.BytesIO(b"x" * 10), target, 5) == "own_model_too_large"
    assert not target.exists()


def test_save_stream_accepts_a_file_exactly_at_the_limit(tmp_path: Path) -> None:
    assert own_files.save_stream(io.BytesIO(b"x" * 5), tmp_path / "up.pt", 5) == 5


def test_save_stream_refuses_an_empty_upload(tmp_path: Path) -> None:
    target = tmp_path / "up.pt"
    assert code_of(own_files.save_stream, io.BytesIO(b""), target) == "own_model_empty"
    assert not target.exists()


# --- reading bytes only ---


def test_safetensors_header_reads_the_json_only(tmp_path: Path) -> None:
    header = {"__metadata__": {"format": "pt"}, "w": {"dtype": "F32", "shape": [1], "data_offsets": [0, 4]}}
    path = make_safetensors(tmp_path / "w.safetensors", header)
    assert own_files.safetensors_header(path) == header


@pytest.mark.parametrize(
    "content",
    [
        b"this is not a safetensors file at all",
        b"short",
        b"",
        struct.pack("<Q", 5) + b"{not]",  # a length that fits, then bad JSON
        struct.pack("<Q", 2) + b"[]",  # JSON, but not an object
        struct.pack("<Q", 1000) + b"{}",  # longer than the file
    ],
)
def test_safetensors_header_refuses_what_is_not_one(tmp_path: Path, content: bytes) -> None:
    path = tmp_path / "w.safetensors"
    path.write_bytes(content)
    assert code_of(own_files.safetensors_header, path) == "own_model_unreadable"


# --- the zip of a Hugging Face folder ---


def test_extract_hf_zip_strips_the_one_top_folder(tmp_path: Path) -> None:
    make_zip(
        tmp_path / "m.zip",
        {f"model/{name}": data for name, data in hf_entries(**{"README.md": b"hi"}).items()},
    )
    total = own_files.extract_hf_zip(tmp_path / "m.zip", tmp_path / "out")
    assert sorted(p.name for p in (tmp_path / "out").iterdir()) == [
        "README.md",
        "config.json",
        "model.safetensors",
    ]
    assert total == 2 + len(b"weights") + 2


def test_extract_hf_zip_keeps_a_zip_of_loose_files(tmp_path: Path) -> None:
    make_zip(tmp_path / "m.zip", hf_entries())
    own_files.extract_hf_zip(tmp_path / "m.zip", tmp_path / "out")
    assert (tmp_path / "out" / "config.json").read_text() == "{}"


def test_extract_hf_zip_keeps_the_subfolders_below_the_top_one(tmp_path: Path) -> None:
    make_zip(tmp_path / "m.zip", {"m/config.json": b"{}", "m/w/model.safetensors": b"w"})
    own_files.extract_hf_zip(tmp_path / "m.zip", tmp_path / "out")
    assert (tmp_path / "out" / "w" / "model.safetensors").exists()


def test_extract_hf_zip_refuses_a_damaged_zip(tmp_path: Path) -> None:
    (tmp_path / "m.zip").write_bytes(b"not a zip")
    assert code_of(own_files.extract_hf_zip, tmp_path / "m.zip", tmp_path / "out") == "own_model_unreadable"


@pytest.mark.parametrize(
    "name",
    ["../x.json", "a/../../x.json", "/abs/x.json", "C:/x.json", "m/Q:x.json", "m\\Q:x.json", "x.json:s"],
)
def test_extract_hf_zip_refuses_unsafe_paths_before_writing_anything(tmp_path: Path, name: str) -> None:
    make_zip(tmp_path / "m.zip", {**hf_entries(), name: b"{}"})
    assert code_of(own_files.extract_hf_zip, tmp_path / "m.zip", tmp_path / "out") == "own_model_zip_unsafe"
    assert not (tmp_path / "out").exists()


def test_extract_hf_zip_refuses_a_symbolic_link(tmp_path: Path) -> None:
    make_zip(tmp_path / "m.zip", hf_entries(), link="alias.json")
    assert code_of(own_files.extract_hf_zip, tmp_path / "m.zip", tmp_path / "out") == "own_model_zip_unsafe"
    assert not (tmp_path / "out").exists()


@pytest.mark.parametrize("name", ["model.py", "pytorch_model.bin", "weights.pt", "run.sh", "noext"])
def test_extract_hf_zip_refuses_code_and_pickled_weights(tmp_path: Path, name: str) -> None:
    make_zip(tmp_path / "m.zip", {**hf_entries(), name: b"x"})
    assert (
        code_of(own_files.extract_hf_zip, tmp_path / "m.zip", tmp_path / "out") == "own_model_zip_file_type"
    )
    assert not (tmp_path / "out").exists()


@pytest.mark.parametrize(
    "entries",
    [
        {"model.safetensors": b"w"},  # no config.json
        {"config.json": b"{}"},  # no weights
        {"readme.md": b"x"},
    ],
)
def test_extract_hf_zip_needs_config_and_weights(tmp_path: Path, entries: dict[str, bytes]) -> None:
    make_zip(tmp_path / "m.zip", entries)
    assert code_of(own_files.extract_hf_zip, tmp_path / "m.zip", tmp_path / "out") == "own_model_zip_not_hf"


def test_extract_hf_zip_refuses_too_many_files(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(own_files, "MAX_ZIP_FILES", 2)
    make_zip(tmp_path / "m.zip", hf_entries(**{"extra.txt": b"x"}))
    assert code_of(own_files.extract_hf_zip, tmp_path / "m.zip", tmp_path / "out") == "own_model_zip_too_many"


def test_extract_hf_zip_refuses_too_much_data(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(own_files, "MAX_UNZIPPED_BYTES", 5)
    make_zip(tmp_path / "m.zip", hf_entries())
    assert (
        code_of(own_files.extract_hf_zip, tmp_path / "m.zip", tmp_path / "out") == "own_model_zip_too_large"
    )


# --- what the JSON files of a Hugging Face folder say ---


def hf_folder(tmp_path: Path, config: Any, processor: Any = None) -> Path:
    (tmp_path / "config.json").write_text(json.dumps(config))
    if processor is not None:
        (tmp_path / "preprocessor_config.json").write_text(json.dumps(processor))
    return tmp_path


def test_hf_details_reads_kind_categories_and_input(tmp_path: Path) -> None:
    folder = hf_folder(
        tmp_path,
        {"architectures": ["ViTForImageClassification"], "id2label": {"10": "k", "2": "b", "0": "a"}},
        {"size": {"height": 224, "width": 224}, "image_mean": [0.5, 0.5, 0.5], "image_std": [0.2, 0.3, 0.4]},
    )
    assert own_files.hf_details(folder) == {
        "task_kind": "classification",
        "label": "ViTForImageClassification",
        "categories": ["a", "b", "k"],  # by the number, not by the text of the key
        "input": {"size": 224, "mean": [0.5, 0.5, 0.5], "std": [0.2, 0.3, 0.4]},
    }


@pytest.mark.parametrize(
    ("architecture", "kind"),
    [
        ("DetrForObjectDetection", "detection"),
        ("SegformerForSemanticSegmentation", "semantic"),
        ("BertModel", ""),
        ("Mask2FormerForUniversalSegmentation", ""),
    ],
)
def test_hf_details_kind_follows_the_architecture(tmp_path: Path, architecture: str, kind: str) -> None:
    folder = hf_folder(tmp_path, {"architectures": [architecture]})
    assert own_files.hf_details(folder)["task_kind"] == kind


def test_hf_details_takes_the_shortest_edge_or_a_plain_size(tmp_path: Path) -> None:
    assert own_files.hf_details(hf_folder(tmp_path, {}, {"size": {"shortest_edge": 256}}))["input"] == {
        "size": 256
    }
    assert own_files.hf_details(hf_folder(tmp_path, {}, {"size": 192}))["input"] == {"size": 192}


def test_hf_details_drops_values_that_do_not_fit(tmp_path: Path) -> None:
    processor = {"size": 8, "image_mean": [0.5, 0.5], "image_std": ["a", "b", "c"]}
    assert own_files.hf_details(hf_folder(tmp_path, {"id2label": {"x": "a"}}, processor)) == {
        "task_kind": "",
        "label": "",
        "categories": [],
        "input": {},
    }


def test_hf_details_of_a_folder_without_json_is_empty(tmp_path: Path) -> None:
    (tmp_path / "config.json").write_text("[1, 2]")
    assert own_files.hf_details(tmp_path)["task_kind"] == ""


# --- staging an upload ---


def test_stage_upload_of_an_onnx_file(tmp_path: Path) -> None:
    fields = own_files.stage_upload(io.BytesIO(b"onnx"), "Net.onnx", tmp_path)
    assert fields == {"format": "onnx", "file": "model.onnx"}
    assert (tmp_path / "files" / "model.onnx").read_bytes() == b"onnx"
    assert not (tmp_path / "upload.onnx").exists()


def test_stage_upload_of_safetensors_is_a_checkpoint(tmp_path: Path) -> None:
    source = make_safetensors(tmp_path / "src.safetensors")
    (tmp_path / "stage").mkdir()
    fields = own_files.stage_upload(io.BytesIO(source.read_bytes()), "w.safetensors", tmp_path / "stage")
    assert fields == {"format": "checkpoint", "file": "weights.safetensors"}


def test_stage_upload_refuses_a_fake_safetensors_file(tmp_path: Path) -> None:
    assert code_of(own_files.stage_upload, io.BytesIO(b"garbage garbage"), "w.safetensors", tmp_path) == (
        "own_model_unreadable"
    )


def test_stage_upload_tells_ultralytics_from_a_checkpoint(tmp_path: Path) -> None:
    yolo = make_zip(tmp_path / "y.pt", {"a/data.pkl": b"ultralytics.nn.tasks"})
    plain = make_zip(tmp_path / "p.pth", {"a/data.pkl": b"collections"})
    (tmp_path / "one").mkdir()
    (tmp_path / "two").mkdir()
    assert own_files.stage_upload(io.BytesIO(yolo.read_bytes()), "y.pt", tmp_path / "one") == {
        "format": "ultralytics",
        "file": "weights.pt",
    }
    assert own_files.stage_upload(io.BytesIO(plain.read_bytes()), "p.pth", tmp_path / "two") == {
        "format": "checkpoint",
        "file": "weights.pt",
    }


@pytest.mark.parametrize(
    ("pickle", "kind"),
    [
        (b"\x80\x02cultralytics.nn.tasks\nSegmentationModel\nq\x00", "instance"),  # protocol 2
        (b"\x8c\x14ultralytics.nn.tasks\x94\x8c\x08OBBModel\x94\x93", "obb"),  # protocol 4
        (b"cultralytics.nn.tasks\nPoseModel\n", "keypoints"),
        (b"cultralytics.nn.tasks\nClassificationModel\n", "classification"),
        (b"cultralytics.nn.tasks\nDetectionModel\n", "detection"),
        (b"cultralytics.nn.tasks\nRTDETRDetectionModel\n", ""),  # another network: not told
        (b"cultralytics.nn.tasks\nWorldModel\n", ""),
        (b"cultralytics.nn.tasks\nOBBModel\ncultralytics.nn.tasks\nPoseModel\n", ""),  # two: not told
        (b"ultralytics.nn.modules", ""),
    ],
)
def test_ultralytics_kind_reads_the_network_class_of_the_pickle(pickle: bytes, kind: str) -> None:
    assert own_files.ultralytics_kind(pickle) == kind


def test_stage_upload_tells_the_kind_of_an_ultralytics_network(tmp_path: Path) -> None:
    yolo = make_zip(tmp_path / "y.pt", {"a/data.pkl": b"\x80\x02cultralytics.nn.tasks\nOBBModel\n"})
    (tmp_path / "one").mkdir()
    assert own_files.stage_upload(io.BytesIO(yolo.read_bytes()), "y.pt", tmp_path / "one") == {
        "format": "ultralytics",
        "file": "weights.pt",
        "task_kind": "obb",
    }


def test_stage_upload_of_a_zip_extracts_the_hf_folder_and_reads_it(tmp_path: Path) -> None:
    config = json.dumps({"architectures": ["DetrForObjectDetection"], "id2label": {"0": "cat"}}).encode()
    source = make_zip(tmp_path / "src.zip", {"m/config.json": config, "m/model.safetensors": b"w"})
    (tmp_path / "stage").mkdir()
    fields = own_files.stage_upload(io.BytesIO(source.read_bytes()), "m.zip", tmp_path / "stage")
    assert (fields["format"], fields["file"], fields["task_kind"], fields["categories"]) == (
        "hf",
        "hf",
        "detection",
        ["cat"],
    )
    assert (tmp_path / "stage" / "files" / "hf" / "config.json").exists()
    assert not (tmp_path / "stage" / "upload.zip").exists()


def test_stage_upload_refuses_other_files_before_reading_them(tmp_path: Path) -> None:
    assert code_of(own_files.stage_upload, io.BytesIO(b"x"), "evil.py", tmp_path) == "own_model_file_type"


# --- kinds and architectures ---


# --- the settings ---


# --- how the model runs ---


# --- the blocker ---


# --- packages and new cards ---
