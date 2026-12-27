"""The seeking read gives exactly the frames of the sequential read, in every container tried."""

import hashlib
import struct

import cv2
import numpy as np
import pytest

from activelabel.images import video_seek
from activelabel.images.video import extract_frames

FRAMES = 150
CODECS = [
    (".mp4", "mp4v"),
    (".avi", "MJPG"),
    (".avi", "XVID"),
    (".webm", "VP80"),
    (".mkv", "mp4v"),
    (".mov", "mp4v"),
]
RANGES = [(0, 149, 1), (60, 149, 7), (100, 149, 10), (30, 140, 40), (75, 75, 1), (26, 149, 30)]
BOXES = {b"moov", b"trak", b"mdia", b"minf", b"stbl"}  # the boxes that hold the sample times of an mp4


def write_video(path, codec):
    """Write ``FRAMES`` 96x64 frames, each with its own color and number; None when the codec is missing."""
    writer = cv2.VideoWriter(str(path), cv2.VideoWriter_fourcc(*codec), 25, (96, 64))
    if not writer.isOpened():
        return None
    for k in range(FRAMES):
        image = np.full((64, 96, 3), ((k * 7) % 256, (k * 13) % 256, (k * 3) % 256), np.uint8)
        cv2.putText(image, str(k), (4, 44), cv2.FONT_HERSHEY_SIMPLEX, 1, (255, 255, 255), 2)
        writer.write(image)
    writer.release()
    return path


def find_stts(data, start, end, parents):
    """Offset and size of the ``stts`` box, filling ``parents`` with the offsets of the boxes around it."""
    while start < end:
        size, kind = struct.unpack(">I4s", data[start : start + 8])
        if kind == b"stts":
            return start, size
        if kind in BOXES:
            parents.append(start)
            found = find_stts(data, start + 8, start + size, parents)
            if found:
                return found
            parents.pop()
        start += size
    return None


def retime_mp4(source, target, entries):
    """Copy an mp4 (index after the data) giving its frames new durations: ``[(count, ticks), ...]``."""
    data = bytearray(source.read_bytes())
    parents = []
    offset, size = find_stts(data, 0, len(data), parents)
    body = struct.pack(">II", 0, len(entries)) + b"".join(struct.pack(">II", c, d) for c, d in entries)
    box = struct.pack(">I4s", 8 + len(body), b"stts") + body
    for parent in parents:
        old = struct.unpack(">I", data[parent : parent + 4])[0]
        struct.pack_into(">I", data, parent, old + len(box) - size)
    data[offset : offset + size] = box
    target.write_bytes(bytes(data))
    return target


def hashes(frames):
    return [(index, hashlib.sha1(image.tobytes()).hexdigest()) for index, image in frames]


class SeekCounter:
    """Stands in for ``_seek`` and counts the seeks; ``fail_at`` makes that seek unreliable."""

    def __init__(self, fail_at=None):
        self.calls = 0
        self.fail_at = fail_at
        self.seek = video_seek._seek

    def __call__(self, cap, times, target):
        self.calls += 1
        if self.calls == self.fail_at:
            raise video_seek.SeekUnreliable("test")
        return self.seek(cap, times, target)


def variable_rate_video(folder):
    """An mp4 whose first 50 frames last 4x longer than the other 100 (25 fps writes 512 ticks each)."""
    source = write_video(folder / "cfr.mp4", "mp4v")
    if source is None:
        pytest.skip("OpenCV cannot write mp4v here")
    return retime_mp4(source, folder / "vfr.mp4", [(50, 1024), (100, 256)])


@pytest.mark.parametrize(("suffix", "codec"), CODECS)
def test_seeking_gives_the_same_frames_as_reading_in_sequence(tmp_path, monkeypatch, suffix, codec):
    video = write_video(tmp_path / f"clip{suffix}", codec)
    if video is None:
        pytest.skip(f"OpenCV cannot write {codec} in {suffix} here")
    counter = SeekCounter()
    monkeypatch.setattr(video_seek, "_seek", counter)
    for start, stop, step in RANGES:
        expected = hashes(video_seek.read_sequential(video, start, stop, step))
        assert [i for i, _ in expected] == list(range(start, stop + 1, step))
        assert hashes(video_seek.read_frames(video, start, stop, step)) == expected, (start, stop, step)
    assert counter.calls >= 3  # the ranges far from the start were read by seeking


def test_a_variable_frame_rate_video_is_named_by_timestamp(tmp_path, monkeypatch):
    video = variable_rate_video(tmp_path)
    times = video_seek.read_frame_times(video, FRAMES - 1)
    cap = cv2.VideoCapture(str(video))
    cap.set(cv2.CAP_PROP_POS_FRAMES, 120)  # OpenCV counts frames by time: it lands elsewhere
    cap.grab()
    assert times.index[cap.get(cv2.CAP_PROP_POS_MSEC)] != 120
    cap.release()
    counter = SeekCounter()
    monkeypatch.setattr(video_seek, "_seek", counter)
    for start, stop, step in RANGES:
        expected = hashes(video_seek.read_sequential(video, start, stop, step))
        assert hashes(video_seek.read_frames(video, start, stop, step)) == expected, (start, stop, step)
    assert counter.calls >= 3


def test_repeated_timestamps_fall_back_to_reading_in_sequence(tmp_path):
    source = write_video(tmp_path / "cfr.mp4", "mp4v")
    if source is None:
        pytest.skip("OpenCV cannot write mp4v here")
    # frames 50 and 51 share a time
    video = retime_mp4(source, tmp_path / "dup.mp4", [(50, 512), (1, 0), (99, 517)])
    with pytest.raises(video_seek.SeekUnreliable):
        video_seek.read_frame_times(video, FRAMES - 1)
    expected = hashes(video_seek.read_sequential(video, 80, 149, 10))
    assert len(expected) == 7 and hashes(video_seek.read_frames(video, 80, 149, 10)) == expected


def test_a_seek_that_turns_unreliable_starts_again_in_sequence(tmp_path, monkeypatch):
    video = write_video(tmp_path / "clip.avi", "MJPG")
    monkeypatch.setattr(video_seek, "_seek", SeekCounter(fail_at=2))
    given = hashes(video_seek.read_frames(video, 30, 149, 50))
    expected = hashes(video_seek.read_sequential(video, 30, 149, 50))
    assert given == expected[:2] + expected  # 30 read on, 80 by seeking, then all again in sequence
    monkeypatch.setattr(video_seek, "_seek", SeekCounter(fail_at=2))
    target = tmp_path / "frames"
    target.mkdir()
    frames = extract_frames(video, 30, 149, 50, target)
    assert [i for i, _ in frames] == [30, 80, 130] and sorted(p.name for p in target.iterdir()) == [
        "00000030.jpg",
        "00000080.jpg",
        "00000130.jpg",
    ]


def test_a_file_shorter_than_the_range_gives_what_it_has(tmp_path):
    video = write_video(tmp_path / "clip.avi", "MJPG")
    given = [i for i, _ in video_seek.read_frames(video, 100, 199, 10)]
    expected = [i for i, _ in video_seek.read_sequential(video, 100, 199, 10)]
    assert given == expected == [100, 110, 120, 130, 140]


def test_a_near_range_is_read_in_sequence_without_reading_the_packets(tmp_path, monkeypatch):
    video = write_video(tmp_path / "clip.avi", "MJPG")
    monkeypatch.setattr(video_seek, "read_frame_times", None)  # calling it would fail the test
    assert [i for i, _ in video_seek.read_frames(video, 5, 40, 5)] == list(range(5, 41, 5))


def test_the_seek_cost_counts_from_the_keyframe_the_seek_lands_on():
    times = video_seek.FrameTimes([40.0 * i for i in range(300)], [0, 100, 200])
    assert times.seek_cost(250) == 50  # keyframe 200
    assert times.seek_cost(210) == 110  # the seek looks for a keyframe a few frames back: keyframe 100
    assert times.seek_cost(10) == 10
