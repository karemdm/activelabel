"""remote_import"""

import logging

from make_video import make_video

from activelabel.images.video import VideoStore
from activelabel.sync import remote_import
from activelabel.workspace.tasks_store import ImageTask


def test_video_of_a_task_without_its_video_falls_back_to_images(tmp_path):
    plain = ImageTask(1, "Images", "2026-01-01T00:00:00+00:00")
    gone = ImageTask(2, "Clip", "2026-01-01T00:00:00+00:00", source={"video": "0" * 16, "stop": 9, "step": 1})
    assert remote_import.video_of(tmp_path, plain) is None
    assert remote_import.video_of(tmp_path, gone) is None


def test_video_is_sent_under_its_original_name(tmp_path):
    store = VideoStore(tmp_path)
    store.folder.mkdir(parents=True, exist_ok=True)
    tmp = make_video(store.folder / "upload.mp4", frames=30)
    info = store.add("abbey_road.mp4", ".mp4", tmp, "a" * 16, tmp.stat().st_size)
    task = ImageTask(
        1, "Clip", "2026-01-01T00:00:00", source={"video": info.id, "start": 0, "stop": 29, "step": 3}
    )
    path, selection = remote_import.video_of(tmp_path, task)
    assert path.name == f"{'a' * 16}.mp4" and selection["name"] == "abbey_road.mp4" and selection["step"] == 3


def test_a_damaged_video_store_is_logged_and_the_frames_are_sent_as_images(tmp_path, caplog):
    (tmp_path / "videos.json").write_text("{not json", encoding="utf-8")
    task = ImageTask(3, "Clip", "2026-01-01T00:00:00", source={"video": "a" * 16, "stop": 9, "step": 1})
    with caplog.at_level("WARNING", logger="activelabel.sync.constants"):
        assert remote_import.video_of(tmp_path, task) is None
    assert "Video store" in caplog.text and "damaged" in caplog.text


def test_a_video_that_is_gone_is_not_a_warning(tmp_path, caplog):
    task = ImageTask(4, "Clip", "2026-01-01T00:00:00", source={"video": "b" * 16, "stop": 9, "step": 1})
    with caplog.at_level("WARNING", logger="activelabel.sync.constants"):
        assert remote_import.video_of(tmp_path, task) is None
    assert not [r for r in caplog.records if r.levelno >= logging.WARNING]
