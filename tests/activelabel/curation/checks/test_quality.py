import pytest
from curation_images import Stop, build
from PIL import Image
from sample_images import make_image

import activelabel.curation.checks.quality as quality
from activelabel.core.storage import now
from activelabel.curation.checks.quality import (
    _measure_record,
    _save_pending,
    hamming,
    measure_file,
    measure_images,
    to_measure,
)
from activelabel.images.manifest import ImageRecord
from activelabel.jobs.jobs import Cancelled


def test_cancel_keeps_measured(tmp_path, monkeypatch):
    monkeypatch.setattr(quality, "BATCH", 2)
    manifest = build(tmp_path)
    with pytest.raises(Cancelled):
        measure_images(manifest, Stop(2))
    done = [r for r in manifest.all() if r.metrics]
    assert 0 < len(done) < 7


def test_corrupt_file_is_skipped(tmp_path):
    manifest = build(tmp_path)
    (tmp_path / "images" / "tiny.png").write_bytes(b"not an image")
    assert measure_images(manifest) == 6
    assert manifest.get("tiny").metrics == {}


def test_oversized_image_is_skipped_not_fatal(tmp_path, monkeypatch):
    manifest = build(tmp_path)
    monkeypatch.setattr(Image, "MAX_IMAGE_PIXELS", 1000)  # "tiny" (32x24) passes, the others are bombs
    assert measure_images(manifest) == 1
    assert manifest.get("tiny").metrics and not manifest.get("ok1").metrics


def test_manifest_is_written_once_per_save_interval(tmp_path, monkeypatch):
    manifest = build(tmp_path)
    saves = []
    original = manifest.update
    monkeypatch.setattr(manifest, "update", lambda changes: (saves.append(len(changes)), original(changes)))
    monkeypatch.setattr(quality, "BATCH", 2)
    monkeypatch.setattr(quality, "SAVE_EVERY", 4)
    assert measure_images(manifest) == 7
    assert saves == [4, 3]


def test_hamming_counts_the_differing_bits():
    assert hamming("0000000000000000", "0000000000000000") == 0
    assert hamming("0000000000000000", "ffffffffffffffff") == 64
    assert hamming("000000000000000f", "0000000000000001") == 3


def test_measure_file_gives_metrics_and_a_hash(tmp_path):
    path = tmp_path / "a.png"
    make_image(path, seed=1)
    metrics, phash = measure_file(path)
    assert set(metrics) >= {"brightness", "contrast", "sharpness"} and len(phash) == 16


def test_measure_record_returns_none_for_an_unreadable_file(tmp_path):
    manifest = build(tmp_path)
    (tmp_path / "images" / "ok1.png").write_bytes(b"not an image")
    assert _measure_record(manifest, manifest.get("ok1")) == ("ok1", None)
    image_id, values = _measure_record(manifest, manifest.get("ok2"))
    assert image_id == "ok2" and set(values) == {"metrics", "phash", "measured"}


def test_save_pending_writes_and_empties(tmp_path):
    manifest = build(tmp_path)
    pending = {"ok1": {"metrics": {"brightness": 1.0}, "phash": "0" * 16}}
    _save_pending(manifest, pending)
    assert pending == {} and manifest.get("ok1").metrics == {"brightness": 1.0}
    _save_pending(manifest, pending)  # nothing waiting: nothing written


def test_a_measuring_of_every_image_cut_short_goes_on_with_the_images_left(tmp_path, monkeypatch):
    """#3437: Reanalisar queued again after a stop measures only the images it had not measured since."""
    monkeypatch.setattr(quality, "BATCH", 2)
    manifest = build(tmp_path)
    assert measure_images(manifest) == 7 and all(r.measured for r in manifest.all())
    manifest.update({r.id: {"measured": "2000-01-01T00:00:00+00:00"} for r in manifest.all()})  # long ago
    since = now()
    with pytest.raises(Cancelled):
        measure_images(manifest, Stop(2), recompute=True, since=since)
    again = [r for r in manifest.all() if r.measured >= since]
    assert 0 < len(again) < 7
    assert measure_images(manifest, recompute=True, since=since) == 7 - len(again)
    assert measure_images(manifest, recompute=True) == 7  # asked anew: every image


def test_to_measure_without_recompute_takes_the_images_not_measured():
    records = [
        ImageRecord("a", "a", "a", 1, 1, 1, "", metrics={"brightness": 1.0}, phash="f", measured="x"),
        ImageRecord("b", "b", "b", 1, 1, 1, "", metrics={"brightness": 1.0}),
        ImageRecord("c", "c", "c", 1, 1, 1, ""),
    ]
    assert [r.id for r in to_measure(records)] == ["b", "c"]
    assert [r.id for r in to_measure(records, recompute=True, since="w")] == ["b", "c"]  # "x" >= "w"


def test_the_measures_are_written_at_least_every_few_seconds(tmp_path, monkeypatch):
    manifest = build(tmp_path)
    saves = []
    original = manifest.update
    monkeypatch.setattr(manifest, "update", lambda changes: (saves.append(len(changes)), original(changes)))
    monkeypatch.setattr(quality, "BATCH", 2)
    monkeypatch.setattr(quality, "SAVE_SECONDS", 0.0)
    assert measure_images(manifest) == 7
    assert saves == [2, 2, 2, 1]
