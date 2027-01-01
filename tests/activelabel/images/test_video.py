import cv2
import numpy as np
import pytest
from make_video import make_still_video, make_video

from activelabel.core.errors import CodedError
from activelabel.core.storage import write_json
from activelabel.images import video as video_module
from activelabel.images.video import (
    VideoInfo,
    VideoStore,
    check_extraction,
    extract_frames,
    frame_jpeg,
    plan,
    probe,
    resolve_selection,
)


def _info(frames=60, fps=30.0):
    return VideoInfo("x", "v.mp4", fps, frames, frames / fps, 64, 48, 1)


def test_plan_counts():
    assert plan(0, 59, 1) == {"frames": 60, "step": 1, "first": 0, "last": 59}
    assert plan(0, 59, 7) == {"frames": 9, "step": 7, "first": 0, "last": 56}
    assert plan(10, 10, 5) == {"frames": 1, "step": 5, "first": 10, "last": 10}


def test_selection_every_seconds_and_validation():
    assert resolve_selection(_info(), 0, None, 1, 0.5) == (0, 59, 15)
    assert resolve_selection(_info(), 0, None, 1, 0.001)[2] == 1
    for bad in [(-1, None, 1), (5, 4, 1), (0, 60, 1), (0, None, 0)]:
        with pytest.raises(ValueError):
            resolve_selection(_info(), *bad)
    with pytest.raises(ValueError):
        resolve_selection(_info(), 0, None, 1, 0)


def test_probe_synthetic_video(tmp_path):
    fps, frames, width, height = probe(make_video(tmp_path / "a.mp4"))
    assert (round(fps), frames, width, height) == (30, 60, 64, 48)


def test_probe_rejects_garbage(tmp_path):
    bad = tmp_path / "bad.mp4"
    bad.write_bytes(b"not a video")
    with pytest.raises(ValueError):
        probe(bad)


@pytest.mark.parametrize(("video_id", "ext"), [("../../victim", ".mp4"), ("v", "/../../victim.mp4")])
def test_a_stored_video_that_names_a_file_elsewhere_is_never_reached(tmp_path, video_id, ext):
    """A videos.json from an old import of a package (#1657): neither served nor removed."""
    project_dir = tmp_path / "p" / "q"
    victim = tmp_path / "victim.mp4"
    victim.write_bytes(b"x")
    write_json(
        project_dir / "videos.json",
        [{**VideoInfo(video_id, "v.mp4", 1, 1, 1, 1, 1, 1).as_dict(), "ext": ext}],
    )
    store = VideoStore(project_dir)
    info = store.list()[0]
    with pytest.raises(CodedError) as caught:
        store.file(info)
    assert caught.value.code == "video_path_unsafe"
    store.delete(video_id)
    assert victim.exists() and store.list() == []


def test_seconds_between_frames_must_be_reasonable():
    info = VideoInfo("x", "v.mp4", 30.0, 300, 10.0, 64, 48, 1)
    for bad in (1e308, float("inf"), float("nan"), 0, -1):
        with pytest.raises(ValueError):
            resolve_selection(info, every_seconds=bad)
    assert resolve_selection(info, every_seconds=1) == (0, 299, 30)


def test_frames_are_saved_on_a_path_with_accents(tmp_path):
    video = make_video(tmp_path / "clip.mp4", frames=6)
    target = tmp_path / "pasta ção açaí"
    target.mkdir()
    frames = extract_frames(video, 0, 5, 2, target)
    assert [i for i, _ in frames] == [0, 2, 4] and all(p.stat().st_size > 0 for _, p in frames)


def test_frames_nearly_equal_to_the_last_one_written_are_skipped_when_asked(tmp_path):
    video = make_still_video(tmp_path / "still.avi")
    target = tmp_path / "out"
    target.mkdir()
    skipped: list[int] = []
    frames = extract_frames(video, 0, 19, 5, target, skipped=skipped)
    assert [i for i, _ in frames] == [0, 10] and skipped == [5, 15]
    assert sorted(p.name for p in target.iterdir()) == ["00000000.jpg", "00000010.jpg"]
    every = extract_frames(video, 0, 19, 5, tmp_path)  # without the list every frame is written
    assert [i for i, _ in every] == [0, 5, 10, 15]


def test_a_read_that_starts_again_keeps_what_was_skipped(tmp_path, monkeypatch):
    still = np.zeros((48, 64, 3), np.uint8)
    moved = np.full((48, 64, 3), 200, np.uint8)
    replay = [(0, still), (5, still), (0, still), (5, still), (10, still), (15, moved)]
    monkeypatch.setattr(video_module, "read_frames", lambda *args: iter(replay))
    skipped: list[int] = []
    frames = extract_frames(tmp_path / "v.mp4", 0, 15, 5, tmp_path, skipped=skipped)
    assert [i for i, _ in frames] == [0, 15] and skipped == [5, 10]


def _stored(tmp_path, video_id="v1"):
    """A store with one real video under ``video_id``; ``(store, info, upload copy)``."""
    store = VideoStore(tmp_path / "p")
    store.folder.mkdir(parents=True, exist_ok=True)
    source = make_video(tmp_path / "a.mp4")
    tmp = store.folder / "upload.tmp"
    tmp.write_bytes(source.read_bytes())
    info = store.add("a.mp4", ".mp4", tmp, video_id, source.stat().st_size)
    return store, info, source


def test_add_moves_the_upload_into_place_and_lists_it(tmp_path):
    store, info, _ = _stored(tmp_path)
    assert (info.id, info.name, info.frames, info.width, info.height) == ("v1", "a.mp4", 60, 64, 48)
    assert store.file(info).is_file() and not (store.folder / "upload.tmp").exists()
    assert [i.id for i in store.list()] == ["v1"]


def test_the_same_content_again_returns_the_stored_video_and_drops_the_upload(tmp_path):
    store, info, source = _stored(tmp_path)
    again = store.folder / "again.tmp"
    again.write_bytes(source.read_bytes())
    assert store.add("b.mp4", ".mp4", again, "v1", 1) == info
    assert not again.exists() and len(store.list()) == 1


def test_an_upload_that_is_not_a_video_is_removed_and_not_listed(tmp_path):
    store = VideoStore(tmp_path / "p")
    store.folder.mkdir(parents=True)
    tmp = store.folder / "upload.tmp"
    tmp.write_bytes(b"not a video")
    with pytest.raises(ValueError):
        store.add("bad.mp4", ".mp4", tmp, "bad1", 11)
    assert not (store.folder / "bad1.mp4").exists() and store.list() == []


def test_delete_removes_the_file_and_the_record_and_an_unknown_id_changes_nothing(tmp_path):
    store, info, _ = _stored(tmp_path)
    store.delete("other")
    assert len(store.list()) == 1
    store.delete("v1")
    assert store.list() == [] and not store.file(info).exists()


def test_a_video_is_dropped_only_when_no_task_uses_it(tmp_path):
    store, info, _ = _stored(tmp_path)
    task = type("T", (), {"source": {"video": "v1"}})()
    assert store.drop_if_unused("v1", [task]) is False and len(store.list()) == 1
    assert store.drop_if_unused("v1", [type("T", (), {"source": None})()]) is True
    assert store.list() == []


def test_check_extraction_refuses_too_many_frames_and_too_little_disk(tmp_path, monkeypatch):
    info = _info()
    check_extraction(info, 10, tmp_path / "frames")
    assert (tmp_path / "frames").is_dir()
    with pytest.raises(CodedError) as many:
        check_extraction(info, video_module.MAX_TASK_FRAMES + 1, tmp_path)
    assert many.value.code == "video_too_many_frames"
    monkeypatch.setattr(video_module.shutil, "disk_usage", lambda p: type("U", (), {"free": 1})())
    with pytest.raises(CodedError) as disk:
        check_extraction(info, 10, tmp_path)
    assert disk.value.code == "video_not_enough_disk"


def test_frame_jpeg_gives_a_jpeg_shrunk_to_the_width(tmp_path):
    video = make_video(tmp_path / "a.mp4")
    big = frame_jpeg(video, 5, width=1000)
    small = frame_jpeg(video, 5, width=32)
    assert big[:2] == small[:2] == b"\xff\xd8"
    assert cv2.imdecode(np.frombuffer(small, np.uint8), cv2.IMREAD_COLOR).shape[:2] == (24, 32)
    assert cv2.imdecode(np.frombuffer(big, np.uint8), cv2.IMREAD_COLOR).shape[:2] == (48, 64)


def test_frame_jpeg_of_a_frame_that_does_not_exist_is_a_readable_error(tmp_path):
    with pytest.raises(CodedError) as caught:
        frame_jpeg(make_video(tmp_path / "a.mp4"), 500)
    assert caught.value.code == "frame_unreadable"


def test_frame_jpeg_that_cannot_be_encoded_is_a_readable_error(tmp_path, monkeypatch):
    monkeypatch.setattr(video_module.cv2, "imencode", lambda *a: (False, None))
    with pytest.raises(CodedError, match="encoded"):
        frame_jpeg(make_video(tmp_path / "a.mp4"), 1)
