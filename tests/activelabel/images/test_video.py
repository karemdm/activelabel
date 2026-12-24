import pytest
from make_video import make_video

from activelabel.core.errors import CodedError
from activelabel.core.storage import write_json
from activelabel.images.video import VideoInfo, VideoStore, extract_frames, plan, probe, resolve_selection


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
