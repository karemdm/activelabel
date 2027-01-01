import io
import os
import re
import subprocess
import threading
import zipfile
from functools import partial, partialmethod
from pathlib import Path

import numpy as np
import pytest
from PIL import Image
from sample_images import make_corrupt, make_image

from activelabel.core.errors import CodedError
from activelabel.images.ingest import IngestReport, ingest_files, ingest_folder, ingest_frames, thumbnail
from activelabel.images.manifest import ImageRecord, Manifest
from activelabel.jobs.jobs import Cancelled, Job, Progress


def _bytes(tmp_path: Path, name: str, **kw) -> bytes:
    return make_image(tmp_path / "_src" / name, **kw).read_bytes()


def _zip(entries: dict[str, bytes]) -> io.BytesIO:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for name, data in entries.items():
            z.writestr(name, data)
    buf.seek(0)
    return buf


@pytest.fixture
def manifest(tmp_path):
    return Manifest(tmp_path / "project")


def test_images_are_stored_by_content(manifest, tmp_path):
    a, b = _bytes(tmp_path, "a.jpg", seed=1), _bytes(tmp_path, "b.png", seed=2, fmt="PNG")
    report = ingest_files(manifest, [("x/a.JPG", io.BytesIO(a)), ("b.png", io.BytesIO(b))])
    assert report.added == 2 and not report.rejected
    records = manifest.all()
    assert {r.name for r in records} == {"x/a.JPG", "b.png"}
    first = next(r for r in records if r.name == "x/a.JPG")
    assert first.file == f"images/{first.id}.jpg" and len(first.id) == 16
    assert manifest.file_path(first).read_bytes() == a
    assert (first.width, first.height, first.size_bytes) == (64, 48, len(a))
    assert not list((manifest.project_dir / "images").glob(".*"))


def test_duplicates_within_and_across_uploads(manifest, tmp_path):
    a = _bytes(tmp_path, "a.jpg", seed=1)
    report = ingest_files(manifest, [("a.jpg", io.BytesIO(a)), ("copy.jpg", io.BytesIO(a))])
    assert report.added == 1 and report.duplicates == ["copy.jpg"] and report.duplicate_of == ["a.jpg"]
    again = ingest_files(manifest, [("other.jpg", io.BytesIO(a))])
    assert again.added == 0 and again.duplicates == ["other.jpg"] and again.duplicate_of == ["a.jpg"]
    assert again.as_dict()["duplicate_of"] == ["a.jpg"]
    assert len(manifest.all()) == 1


def test_a_repeated_image_keeps_its_other_names_as_aliases(manifest, tmp_path):
    a = _bytes(tmp_path, "a.jpg", seed=1)
    ingest_files(manifest, [("a.jpg", io.BytesIO(a)), ("copy.jpg", io.BytesIO(a)), ("a.jpg", io.BytesIO(a))])
    ingest_files(manifest, [("other/copy.jpg", io.BytesIO(a)), ("copy.jpg", io.BytesIO(a))])
    (record,) = manifest.all()
    assert record.name == "a.jpg" and record.aliases == ["copy.jpg", "other/copy.jpg"]


def test_corrupt_small_and_unsupported(manifest, tmp_path):
    bad = make_corrupt(tmp_path / "bad.jpg").read_bytes()
    tiny = tmp_path / "tiny.png"
    Image.new("RGB", (4, 40)).save(tiny)
    report = ingest_files(
        manifest,
        [
            ("bad.jpg", io.BytesIO(bad)),
            ("tiny.png", io.BytesIO(tiny.read_bytes())),
            ("doc.pdf", io.BytesIO(b"x")),
        ],
    )
    assert report.added == 0 and manifest.all() == []
    assert {(r["name"], r["reason"]) for r in report.rejected} == {
        ("bad.jpg", "corrupt"),
        ("tiny.png", "too_small"),
        ("doc.pdf", "unsupported"),
    }
    assert not list((manifest.project_dir / "images").iterdir())


def test_a_video_is_rejected_with_a_reason_that_points_to_the_videos_tab(manifest):
    report = ingest_files(manifest, [("clip.MP4", io.BytesIO(b"x")), ("doc.pdf", io.BytesIO(b"x"))])
    assert {(r["name"], r["reason"]) for r in report.rejected} == {
        ("clip.MP4", "video"),
        ("doc.pdf", "unsupported"),
    }


def test_exif_orientation_swaps_size(manifest, tmp_path):
    path = tmp_path / "rot.jpg"
    exif = Image.Exif()
    exif[0x0112] = 6
    Image.new("RGB", (40, 20), "red").save(path, exif=exif)
    ingest_files(manifest, [("rot.jpg", io.BytesIO(path.read_bytes()))])
    record = manifest.all()[0]
    assert (record.width, record.height) == (20, 40)
    with Image.open(thumbnail(manifest, record)) as thumb:
        assert thumb.size == (20, 40)


def test_zip_with_subfolders_and_other_files(manifest, tmp_path):
    a, b = _bytes(tmp_path, "a.jpg", seed=1), _bytes(tmp_path, "b.jpg", seed=2)
    archive = _zip(
        {
            "set/a.jpg": a,
            "set/deep/b.jpg": b,
            "set/labels.json": b"{}",
            "set/notes.txt": b"hi",
            "set/README.txt": b"0 1 2 3 4",
            "set/labels/a.txt": b"0 0.5 0.5 0.2 0.2\n",
            "set/readme.pdf": b"%PDF",
            "__MACOSX/set/._a.jpg": b"junk",
            "set/.hidden.jpg": a,
            "set/.DS_Store": b"x",
            "set/Thumbs.db": b"x",
            "set/dir/": b"",
        }
    )
    report = ingest_files(manifest, [("data.zip", archive)])
    assert report.added == 2
    assert {r.name for r in manifest.all()} == {"set/a.jpg", "set/deep/b.jpg"}
    assert sorted(report.other_files) == [
        "set/labels.json",
        "set/labels/a.txt",
    ]  # notes and a README are no annotations: they are rejected with a reason (#1052)
    assert report.rejected == [
        {"name": "set/notes.txt", "reason": "not_image_or_annotation"},
        {"name": "set/README.txt", "reason": "not_image_or_annotation"},
        {"name": "set/readme.pdf", "reason": "unsupported"},
    ]
    assert report.duplicates == []


def test_zip_slip_is_rejected(manifest, tmp_path):
    a = _bytes(tmp_path, "a.jpg", seed=1)
    archive = _zip({"../evil.jpg": a, "/abs.jpg": a, "ok/a.jpg": a})
    report = ingest_files(manifest, [("s.zip", archive)])
    assert report.added == 1
    assert {r["reason"] for r in report.rejected} == {"unsafe_path"} and len(report.rejected) == 2
    assert not (manifest.project_dir.parent / "evil.jpg").exists()


def test_bad_zip_and_size_limit(manifest, monkeypatch, tmp_path):
    report = ingest_files(manifest, [("x.zip", io.BytesIO(b"not a zip"))])
    assert report.rejected == [{"name": "x.zip", "reason": "corrupt"}]
    monkeypatch.setattr("activelabel.images.ingest.MAX_ZIP_BYTES", 10)
    big = _zip({"a.jpg": _bytes(tmp_path, "a.jpg")})
    report = ingest_files(manifest, [("big.zip", big)])
    assert report.added == 0 and report.rejected[0]["reason"] in {"archive_too_large"}


def test_an_empty_zip_is_rejected_as_empty(manifest):
    report = ingest_files(manifest, [("none.zip", _zip({})), ("dirs.zip", _zip({"only/": b""}))])
    assert report.added == 0
    assert report.rejected == [
        {"name": "none.zip", "reason": "empty_archive"},
        {"name": "dirs.zip", "reason": "empty_archive"},
    ]


def test_folder_import(manifest, tmp_path):
    root = tmp_path / "root"
    make_image(root / "set" / "a.jpg", seed=1)
    make_image(root / "set" / "sub" / "b.jpg", seed=2)
    (root / "set" / "notes.md").write_text("x")
    report = ingest_folder(manifest, root / "set", root)
    assert report.added == 2
    assert {r.name for r in manifest.all()} == {"a.jpg", "sub/b.jpg"}
    assert report.rejected == [{"name": "notes.md", "reason": "unsupported"}]


def test_folder_import_refused(manifest, tmp_path):
    make_image(tmp_path / "outside" / "a.jpg")
    with pytest.raises(ValueError, match="ACTIVELABEL_IMPORT_ROOT"):
        ingest_folder(manifest, tmp_path / "outside", None)
    (tmp_path / "root").mkdir()
    with pytest.raises(ValueError, match="inside the import root"):
        ingest_folder(manifest, tmp_path / "outside", tmp_path / "root")
    with pytest.raises(ValueError, match="inside the import root"):
        ingest_folder(manifest, tmp_path / "root" / ".." / "outside", tmp_path / "root")
    assert manifest.all() == []


def _cancel_at_three(cancel, original, done=None, total=None, message=None):
    """``Progress.update`` that cancels the job when the third file is reported."""
    if done == 3:
        cancel.set()
    original(done, total, message)


def test_cancellation_keeps_manifest_consistent(manifest, tmp_path):
    files = [(f"{i}.jpg", io.BytesIO(_bytes(tmp_path, f"{i}.jpg", seed=i))) for i in range(6)]
    cancel = threading.Event()
    progress = Progress(Job("j", 1, "ingest"), cancel)
    progress.update = partial(_cancel_at_three, cancel, progress.update)  # type: ignore[method-assign]
    with pytest.raises(Cancelled):
        ingest_files(manifest, files, progress)
    stored = sorted(p.name for p in (manifest.project_dir / "images").iterdir())
    records = manifest.all()
    assert 0 < len(records) < 6
    assert stored == sorted(Path(r.file).name for r in records)


def _counting_add(calls, real, records):
    """``Manifest.add`` that notes how many records each call gets."""
    calls.append(len(records))
    return real(records)


def test_batches_flush_manifest(manifest, tmp_path, monkeypatch):
    monkeypatch.setattr("activelabel.images.ingest.BATCH_SIZE", 2)
    calls = []
    monkeypatch.setattr(manifest, "add", partial(_counting_add, calls, manifest.add))
    files = [(f"{i}.jpg", io.BytesIO(_bytes(tmp_path, f"{i}.jpg", seed=i))) for i in range(5)]
    assert ingest_files(manifest, files).added == 5
    assert calls == [2, 2, 1]


def test_in_a_large_project_a_batch_waits_for_a_tenth_of_its_images(manifest, tmp_path, monkeypatch):
    """#3247: the whole images.json is written per batch; 200 at a time made 100 writes for 20,000 images."""
    monkeypatch.setattr("activelabel.images.ingest.BATCH_SIZE", 2)
    monkeypatch.setattr("activelabel.images.ingest.BATCH_SHARE", 4)
    calls = []
    monkeypatch.setattr(manifest, "add", partial(_counting_add, calls, manifest.add))
    files = [(f"{i}.jpg", io.BytesIO(_bytes(tmp_path, f"{i}.jpg", seed=i))) for i in range(19)]
    assert ingest_files(manifest, files).added == 19
    assert calls == [2, 2, 2, 2, 2, 3, 4, 2] and len(manifest.all()) == 19


def test_thumbnail_cached_and_regenerated(manifest, tmp_path):
    data = _bytes(tmp_path, "a.png", size=(600, 300), fmt="PNG")
    ingest_files(manifest, [("a.png", io.BytesIO(data))])
    record = manifest.all()[0]
    path = thumbnail(manifest, record)
    assert path == manifest.project_dir / "thumbs" / f"{record.id}.jpg"
    with Image.open(path) as thumb:
        assert thumb.format == "JPEG" and thumb.mode == "RGB" and thumb.size == (256, 128)
    mtime = path.stat().st_mtime_ns
    assert thumbnail(manifest, record) == path and path.stat().st_mtime_ns == mtime
    path.unlink()
    assert thumbnail(manifest, record).exists()


def test_thumbnail_of_a_big_rotated_jpeg_keeps_orientation_and_colour(manifest, tmp_path):
    """A JPEG decoded at reduced scale (draft) keeps the EXIF turn, the 256 px side and the colour."""
    exif = Image.Exif()
    exif[0x0112] = 6  # rotate 90°: the 2000x1000 photo shows as 1000x2000
    buffer = io.BytesIO()
    Image.new("RGB", (2000, 1000), (200, 30, 30)).save(buffer, format="JPEG", quality=90, exif=exif)
    ingest_files(manifest, [("big.jpg", io.BytesIO(buffer.getvalue()))])
    with Image.open(thumbnail(manifest, manifest.all()[0])) as thumb:
        assert thumb.size == (128, 256)
        red, green, blue = thumb.getpixel((64, 128))
    assert abs(red - 200) < 12 and green < 45 and blue < 45


def _flaky_replace(real_replace, failures, src, dst):
    """``os.replace`` that fails twice, as Windows does for a file in use, then works."""
    if len(failures) < 2:
        failures.append(src)
        raise PermissionError("in use")
    real_replace(src, dst)


def test_thumbnail_retries_when_windows_holds_the_file(manifest, tmp_path, monkeypatch):
    ingest_files(manifest, [("a.png", io.BytesIO(_bytes(tmp_path, "a.png", fmt="PNG")))])
    record = manifest.all()[0]
    failures: list = []
    monkeypatch.setattr("activelabel.images.ingest.os.replace", partial(_flaky_replace, os.replace, failures))
    monkeypatch.setattr("activelabel.core.storage.RETRY_DELAY", 0)
    assert thumbnail(manifest, record).exists() and len(failures) == 2


def _blocked_replace(target, src, dst):
    """``os.replace`` that stays blocked while another request writes the target file."""
    target.write_bytes(b"other request")
    raise PermissionError("in use")


def test_thumbnail_keeps_existing_file_when_replace_stays_blocked(manifest, tmp_path, monkeypatch):
    ingest_files(manifest, [("a.png", io.BytesIO(_bytes(tmp_path, "a.png", fmt="PNG")))])
    record = manifest.all()[0]
    target = manifest.project_dir / "thumbs" / f"{record.id}.jpg"

    monkeypatch.setattr("activelabel.images.ingest.os.replace", partial(_blocked_replace, target))
    monkeypatch.setattr("activelabel.core.storage.RETRY_DELAY", 0)
    assert thumbnail(manifest, record) == target
    assert target.read_bytes() == b"other request" and not list(target.parent.glob("*.part"))


def test_report_as_dict_caps_lists():
    report = IngestReport(added=1, duplicates=[str(i) for i in range(300)])
    data = report.as_dict()
    assert len(data["duplicates"]) == 200 and data["duplicates_count"] == 300 and data["added"] == 1


def test_annotation_files_sent_with_images_are_listed(tmp_path):
    report = ingest_files(Manifest(tmp_path / "p"), [("labels.json", io.BytesIO(b"{}"))])
    assert report.other_files == ["labels.json"] and report.rejected == []


def test_a_text_file_sent_with_images_counts_only_with_yolo_lines(tmp_path):
    files = [
        ("README.txt", io.BytesIO(b"0 0.5 0.5 0.2 0.2\n")),
        ("LICENSE", io.BytesIO(b"MIT")),
        ("notes.txt", io.BytesIO(b"how this was made\n")),
        ("empty.txt", io.BytesIO(b"")),
        ("a.txt", io.BytesIO(b"3 0.5 0.5 0.2 0.2\n")),
        ("classes.txt", io.BytesIO(b"cat\ndog\n")),
    ]
    report = ingest_files(Manifest(tmp_path / "p"), files)
    assert report.other_files == ["a.txt"]
    assert [(r["name"], r["reason"]) for r in report.rejected] == [
        ("README.txt", "not_image_or_annotation"),
        ("LICENSE", "unsupported"),
        ("notes.txt", "not_image_or_annotation"),
        ("empty.txt", "not_image_or_annotation"),
        ("classes.txt", "not_image_or_annotation"),
    ]


def test_a_lone_text_file_is_reported_not_dropped(manifest):
    """#1052: a .txt that is not labels is rejected with a reason, so the upload report adds up."""
    report = ingest_files(manifest, [("notes.txt", io.BytesIO(b"how this was made\n"))])
    assert report.added == 0 and report.other_files == []
    assert [(r["name"], r["reason"]) for r in report.rejected] == [("notes.txt", "not_image_or_annotation")]


def test_report_ids_are_exactly_the_images_stored_in_order(tmp_path):
    manifest = Manifest(tmp_path / "p")
    first = _bytes(tmp_path, "a.png", seed=1, fmt="PNG")
    second = _bytes(tmp_path, "b.png", seed=2, fmt="PNG")
    report = ingest_files(
        manifest,
        [("b.png", io.BytesIO(second)), ("a.png", io.BytesIO(first)), ("dup.png", io.BytesIO(first))],
    )
    stored = list(manifest.load())
    assert report.ids == stored and len(report.ids) == 2 and report.duplicates == ["dup.png"]
    assert manifest.get(report.ids[0]).name == "b.png"
    again = ingest_files(manifest, [("a.png", io.BytesIO(first))])
    assert again.ids == []


class _NoSeekable:
    """An upload stream without ``seekable`` is copied to a temporary file first."""

    def __init__(self, data: bytes) -> None:
        self._buf = io.BytesIO(data)

    def read(self, n: int = -1) -> bytes:
        return self._buf.read(n)

    def seek(self, offset: int, whence: int = 0) -> int:
        return self._buf.seek(offset, whence)

    def tell(self) -> int:
        return self._buf.tell()


def test_zip_upload_without_seekable(manifest, tmp_path):
    data = _zip({"a.png": _bytes(tmp_path, "a.png", seed=5, fmt="PNG")}).getvalue()
    assert not hasattr(_NoSeekable(data), "seekable")
    report = ingest_files(manifest, [("pics.zip", _NoSeekable(data))])
    assert report.added == 1 and not report.rejected


def test_the_content_decides_the_kind_of_a_file(manifest, tmp_path):
    png = _bytes(tmp_path, "p.png", seed=1, fmt="PNG")
    gif = io.BytesIO()
    Image.new("RGB", (64, 48), "red").save(gif, format="GIF")
    report = ingest_files(
        manifest, [("fake.jpg", io.BytesIO(gif.getvalue())), ("photo.jpg", io.BytesIO(png))]
    )
    assert report.rejected == [{"name": "fake.jpg", "reason": "unsupported"}] and report.added == 1
    stored = manifest.all()[0]
    assert stored.name == "photo.jpg" and stored.file.endswith(".png")  # stored as what it really is


def test_a_colon_in_a_name_is_fine_but_a_drive_path_is_not(manifest, tmp_path):
    files = [
        (name, io.BytesIO(_bytes(tmp_path, "a.jpg", seed=i)))
        for i, name in enumerate(["a:b.jpg", "C:/x.jpg", "d:y.jpg"])
    ]
    report = ingest_files(manifest, files)
    assert report.added == 2 and [r["name"] for r in report.rejected] == ["C:/x.jpg"]
    assert {r.name for r in manifest.all()} == {"a:b.jpg", "d:y.jpg"}


def test_a_huge_image_is_too_large_not_corrupt(manifest, tmp_path, monkeypatch):
    monkeypatch.setattr(Image, "MAX_IMAGE_PIXELS", 100)
    report = ingest_files(manifest, [("big.jpg", io.BytesIO(_bytes(tmp_path, "big.jpg", seed=4)))])
    assert report.rejected == [{"name": "big.jpg", "reason": "too_large"}]


def test_report_tells_which_image_each_file_became(manifest, tmp_path):
    a, b = _bytes(tmp_path, "a.jpg", seed=1), _bytes(tmp_path, "b.jpg", seed=2)
    report = ingest_files(
        manifest,
        [
            ("a.jpg", io.BytesIO(a)),
            ("copy.jpg", io.BytesIO(a)),
            ("bad.jpg", io.BytesIO(b"nope")),
            ("b.jpg", io.BytesIO(b)),
        ],
    )
    first, _, third, fourth = report.per_file[0], report.per_file[1], report.per_file[2], report.per_file[3]
    assert (
        report.per_file[1] == first and third is None and fourth == report.ids[1]
    )  # a duplicate points to the first
    assert len(report.per_file) == 4 and report.ids == [first, fourth]


def test_an_empty_file_and_an_archive_inside_an_archive_get_their_own_reasons(manifest, tmp_path):
    """A 0-byte file is "empty" (not "corrupt") and a zip in a zip is "nested_archive" (#433)."""
    inner = _zip({"a.jpg": _bytes(tmp_path, "a.jpg", seed=3)}).getvalue()
    outer = _zip({"inner.zip": inner})
    report = ingest_files(manifest, [("zero.jpg", io.BytesIO(b"")), ("outer.zip", outer)])
    assert report.added == 0
    assert {(r["name"], r["reason"]) for r in report.rejected} == {
        ("zero.jpg", "empty"),
        ("inner.zip", "nested_archive"),
    }


def test_a_project_package_is_refused_instead_of_becoming_loose_images(manifest, tmp_path):
    """The zip "Export project" writes is not new images: nothing is stored, the reason names it (#2287)."""
    package = _zip(
        {
            "package.json": b"{}",
            "format.json": b"{}",
            "project/project.json": b"{}",
            "project/images/a.jpg": _bytes(tmp_path, "a.jpg", seed=4),
        }
    )
    report = ingest_files(manifest, [("Det.zip", package)])
    assert report.added == 0
    assert report.rejected == [{"name": "Det.zip", "reason": "project_package"}]


def _encoded(image: Image.Image, fmt: str, **kw) -> io.BytesIO:
    out = io.BytesIO()
    image.save(out, format=fmt, **kw)
    out.seek(0)
    return out


def test_colour_modes_wrong_extensions_and_damaged_files(manifest):
    """#620: CMYK, alpha and palette images are kept and look right; 16-bit gray is refused (it would turn
    white in RGB); a truncated file is corrupt; a PNG named .jpg is stored as .png."""
    cmyk = Image.new("CMYK", (40, 30), (255, 0, 255, 0))  # pure green in CMYK
    rgba = Image.new("RGBA", (40, 30), (200, 10, 10, 128))
    palette = Image.new("RGB", (40, 30), (10, 10, 200)).convert("P")
    grey16 = Image.fromarray(np.linspace(0, 65535, 40 * 30).reshape(30, 40).astype(np.uint16))
    full = _encoded(Image.new("RGB", (80, 60), (90, 90, 90)), "JPEG").getvalue()
    report = ingest_files(
        manifest,
        [
            ("cmyk.jpg", _encoded(cmyk, "JPEG")),
            ("alpha.png", _encoded(rgba, "PNG")),
            ("palette.png", _encoded(palette, "PNG")),
            ("deep.png", _encoded(grey16, "PNG")),
            ("cut.jpg", io.BytesIO(full[: len(full) // 2])),
            ("named.jpg", _encoded(Image.new("RGB", (40, 30), (1, 2, 3)), "PNG")),
        ],
    )
    assert {(r["name"], r["reason"]) for r in report.rejected} == {
        ("deep.png", "high_bit_depth"),
        ("cut.jpg", "corrupt"),
    }
    records = {r.name: r for r in manifest.all()}
    assert set(records) == {"cmyk.jpg", "alpha.png", "palette.png", "named.jpg"}
    assert records["named.jpg"].file.endswith(".png")
    with Image.open(thumbnail(manifest, records["cmyk.jpg"])) as thumb:
        r, g, b = thumb.convert("RGB").getpixel((20, 15))
        assert g > 200 and r < 60 and b < 60


def _note_report(reports, original, done=None, total=None, message=None):
    """``Progress.update`` that notes what is reported."""
    reports.append((done, total))
    original(done, total, message)


def test_the_frames_of_a_video_end_the_progress_at_n_of_n(manifest, tmp_path):
    """The last report said "8 of 9" for a finished video task (#264): it comes after the last frame."""
    paths = [make_image(tmp_path / f"f{i}.jpg", seed=i) for i in range(4)]
    items = [(f"v/frame_{i}.jpg", path, "vid", i, i / 30) for i, path in enumerate(paths)]
    progress = Progress(Job("j", 1, "video_task"), threading.Event())
    reports: list[tuple[int | None, int | None]] = []
    progress.update = partial(_note_report, reports, progress.update)  # type: ignore[method-assign]
    ids = ingest_frames(manifest, items, progress)
    assert len(ids) == 4
    assert reports[-1] == (4, 4)


def test_frames_an_earlier_cut_attempt_stored_are_taken_again_not_stored_twice(manifest, tmp_path):
    """#3436: an extraction cut after storing 2 of its 4 frames, run again with the same salt, takes them."""
    paths = [make_image(tmp_path / f"f{i}.jpg", seed=i) for i in range(4)]
    items = [(f"v/frame_{i}.jpg", path, "vid", i, i / 30) for i, path in enumerate(paths)]
    cut = ingest_frames(manifest, items[:2], salt="t1")
    with pytest.raises(CodedError):  # without reuse, a frame already there is refused as before
        ingest_frames(manifest, items, salt="t1")
    ids = ingest_frames(manifest, items, salt="t1", reuse=True)
    assert ids[:2] == cut and len(set(ids)) == 4
    assert len(manifest.load()) == 4


def test_thumbnail_of_an_id_that_is_a_path_is_refused(manifest):
    """Thumbnails are named by id: an id with ``..`` would name a file elsewhere (#1657)."""
    record = ImageRecord("..\\..\\x", "a.jpg", "images/a.jpg", 1, 1, 1, "2026-01-01T00:00:00+00:00")
    with pytest.raises(FileNotFoundError):
        thumbnail(manifest, record)


def test_a_file_named_only_by_its_extension_is_rejected_with_a_reason(manifest, tmp_path):
    """``.png`` used to pass as a hidden file and vanish; every other hidden file still goes unmentioned."""
    png = _bytes(tmp_path, "a.png", fmt="PNG")
    report = ingest_files(
        manifest, [(".png", io.BytesIO(png)), ("sub/.JPG", io.BytesIO(png)), (".hidden", io.BytesIO(b"x"))]
    )
    assert report.added == 0
    assert report.rejected == [
        {"name": ".png", "reason": "invalid_name"},
        {"name": "sub/.JPG", "reason": "invalid_name"},
    ]
    inside = ingest_files(manifest, [("a.zip", _zip({".png": png, "ok.png": png}))])
    assert inside.added == 1 and inside.rejected == [{"name": ".png", "reason": "invalid_name"}]


def test_every_rejection_reason_is_a_code(manifest, tmp_path):
    """The API gives one style of reason: lower-case words joined by ``_``."""
    report = ingest_files(
        manifest,
        [("../x.png", io.BytesIO(b"x")), ("a.txt", io.BytesIO(b"hello")), ("v.mp4", io.BytesIO(b"v"))],
    )
    assert report.rejected and all(re.fullmatch(r"[a-z]+(_[a-z]+)*", r["reason"]) for r in report.rejected)


def test_a_corrupt_annotation_entry_is_rejected_not_fatal(manifest, tmp_path):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("set/a.jpg", _bytes(tmp_path, "a.jpg", seed=1))
        z.writestr("set/labels.json", b'{"images": []}' * 200)
    raw = bytearray(buf.getvalue())
    name = raw.find(b"labels.json")
    raw[raw.rfind(b"PK\x03\x04", 0, name) + 6] |= 1  # local header: encrypted, so reading it needs a password
    raw[raw.rfind(b"PK\x01\x02", 0, len(raw)) + 8] |= 1  # central directory: the same, for the last entry
    report = ingest_files(manifest, [("s.zip", io.BytesIO(bytes(raw)))])
    assert report.added == 1
    assert report.rejected == [{"name": "set/labels.json", "reason": "corrupt"}]


def _counting_open(path, opened, real, *args, **kwargs):
    opened.append(path.name)
    return real(path, *args, **kwargs)


def test_a_small_image_is_checked_in_memory_and_written_once(manifest, tmp_path, monkeypatch):
    """#3140: a file opened costs milliseconds on Windows: a small one is opened to read and write only."""
    root = tmp_path / "root"
    make_image(root / "set" / "a.jpg", seed=1)
    opened = []
    monkeypatch.setattr(Path, "open", partialmethod(_counting_open, opened, Path.open))
    report = ingest_folder(manifest, root / "set", root)
    record = manifest.all()[0]
    assert report.added == 1 and opened.count("a.jpg") == 1 and opened.count(Path(record.file).name) == 1
    assert not [n for n in opened if n.endswith(".part")]  # no temporary file


def test_a_larger_image_still_goes_through_a_temporary_file(manifest, tmp_path, monkeypatch):
    monkeypatch.setattr("activelabel.images.ingest.IN_MEMORY_BYTES", 100)
    monkeypatch.setattr("activelabel.images.ingest.CHUNK", 64)
    data = _bytes(tmp_path, "big.png", seed=3, fmt="PNG")
    corrupt = data[:200]  # also larger than the allowance, and unreadable
    report = ingest_files(manifest, [("big.png", io.BytesIO(data)), ("bad.png", io.BytesIO(corrupt))])
    assert report.added == 1 and report.rejected == [{"name": "bad.png", "reason": "corrupt"}]
    assert manifest.file_path(manifest.all()[0]).read_bytes() == data
    assert not list((manifest.project_dir / "images").glob(".*"))


def test_a_small_unreadable_image_leaves_no_file(manifest, tmp_path):
    report = ingest_files(manifest, [("bad.jpg", io.BytesIO(b"\xff\xd8 not really a jpeg"))])
    assert report.rejected == [{"name": "bad.jpg", "reason": "corrupt"}]
    assert not list((manifest.project_dir / "images").iterdir())


@pytest.mark.skipif(os.name != "nt", reason="a junction exists only on Windows")
def test_folder_import_does_not_follow_a_junction_out_of_the_root(manifest, tmp_path):
    root = tmp_path / "root"
    outside = tmp_path / "outside"
    root.mkdir()
    outside.mkdir()
    make_image(root / "in.jpg", seed=1)
    make_image(outside / "secret.jpg", seed=2)
    command = ["cmd", "/c", "mklink", "/J", str(root / "link"), str(outside)]
    link = subprocess.run(command, capture_output=True)
    assert link.returncode == 0
    report = ingest_folder(manifest, root, root)
    assert report.added == 1 and {r.name for r in manifest.all()} == {"in.jpg"}
    assert report.rejected == [{"name": "link/secret.jpg", "reason": "unsafe_path"}]


def test_folder_import_names_the_folders_it_could_not_read_and_leaves_out_the_app_data(
    manifest, tmp_path, monkeypatch
):
    root = tmp_path / "root"
    make_image(root / "set" / "a.jpg", seed=1)
    make_image(root / "set" / "locked" / "b.jpg", seed=2)
    make_image(root / "set" / "data" / "projects" / "1" / "c.jpg", seed=3)
    (root / "set" / "data" / "settings.json").write_text("{}")
    real = os.scandir
    monkeypatch.setattr(os, "scandir", partial(_refuse_locked, real))
    report = ingest_folder(manifest, root / "set", root)
    assert report.added == 1 and {r.name for r in manifest.all()} == {"a.jpg"}
    shown = report.as_dict()
    assert shown["unreadable"] == ["locked"] and shown["unreadable_count"] == 1
    assert shown["data_folders"] == ["data"]


def _refuse_locked(real, path, *args, **kwargs):
    """``os.scandir`` that refuses a folder called ``locked``, as one without permission does."""
    if os.path.basename(os.fspath(path)) == "locked":
        raise PermissionError(13, "denied", os.fspath(path))
    return real(path, *args, **kwargs)


def _refuse_locked_file(path, real, *args, **kwargs):
    """``Path.open`` that refuses a file called ``locked.jpg``, as one held by another program does."""
    if path.name == "locked.jpg":
        raise PermissionError(13, "in use", str(path))
    return real(path, *args, **kwargs)


def test_folder_import_refuses_a_file_it_cannot_open_and_goes_on(manifest, tmp_path, monkeypatch):
    """One file without permission or held by another program no longer stops the import (#4377)."""
    root = tmp_path / "root"
    make_image(root / "set" / "a.jpg", seed=1)
    make_image(root / "set" / "locked.jpg", seed=2)
    make_image(root / "set" / "z.jpg", seed=3)
    monkeypatch.setattr(Path, "open", partialmethod(_refuse_locked_file, Path.open))
    report = ingest_folder(manifest, root / "set", root)
    assert report.added == 2 and {r.name for r in manifest.all()} == {"a.jpg", "z.jpg"}
    assert report.rejected == [{"name": "locked.jpg", "reason": "unreadable"}]


def _cancel_while_listing(cancel, original, done=None, total=None, message=None):
    """``Progress.update`` that cancels the job when the listing reports its first count."""
    if message == "Looking for images":
        cancel.set()
    original(done, total, message)


def test_a_cancel_stops_the_listing_of_the_folder_before_any_image_is_read(manifest, tmp_path):
    root = tmp_path / "root"
    make_image(root / "set" / "a.jpg", seed=1)
    cancel = threading.Event()
    job = Job("j", 1, "import_folder")
    progress = Progress(job, cancel)
    progress.update = partial(_cancel_while_listing, cancel, progress.update)  # type: ignore[method-assign]
    with pytest.raises(Cancelled):
        ingest_folder(manifest, root / "set", root, progress)
    assert manifest.all() == [] and job.message == "Looking for images" and job.total == 0
