"""The track files of a video (MOT, CVAT for video 1.1): frame names, lines, tracks, videos of a version."""

import xml.etree.ElementTree as ET

import pytest

from activelabel.annotations.tracks import CVAT_ID_MAX
from activelabel.core.storage import write_json
from activelabel.exporting.tracks import (
    CVAT_VIDEO,
    MOT,
    TrackFrame,
    TrackVideo,
    _folder_name,
    boxes_of,
    common_extension,
    cvat_video_text,
    frame_file,
    mot_files,
    number,
    small_tracks,
    track_runs,
    track_texts,
    track_videos,
)
from activelabel.images.manifest import ImageRecord
from activelabel.labels.model import Label

CLASSES = ["car", "person"]


def _record(frame: int, video: str = "v1", size: tuple[int, int] = (200, 100)) -> ImageRecord:
    return ImageRecord(
        f"{video}-{frame}",
        f"f{frame}.jpg",
        f"images/{video}-{frame}.jpg",
        *size,
        1,
        "t",
        video=video,
        frame=frame,
    )


def _video(frames: dict[int, list[Label]]) -> TrackVideo:
    items = [TrackFrame(_record(n), labels) for n, labels in sorted(frames.items())]
    return TrackVideo("v1", "clip", "clip.mp4", 200, 100, 25.0, items)


def test_numbers_drop_trailing_zeros():
    assert [number(12.5), number(3.0), number(-0.00001), number(1 / 3)] == ["12.5", "3", "0", "0.3333"]


def test_frames_keep_their_number_in_the_video():
    assert frame_file(MOT, 0, ".jpg") == "img1/000001.jpg"
    assert frame_file(MOT, 120, ".png") == "img1/000121.png"
    assert frame_file(CVAT_VIDEO, 120, ".jpg") == "images/frame_000120.jpg"


def test_only_boxes_of_the_version_are_written():
    labels = [Label("car", bbox=[0, 0, 1, 1]), Label("car"), Label("bus", bbox=[0, 0, 1, 1])]
    assert boxes_of(labels, CLASSES) == labels[:1]


def test_mot_lines_count_frames_from_one_with_the_track_and_the_class():
    video = _video(
        {
            10: [Label("car", bbox=[0.1, 0.2, 0.3, 0.4], track=7), Label("person", bbox=[0, 0, 0.5, 0.5])],
            20: [Label("car", bbox=[0.2, 0.2, 0.3, 0.4], track=7, interpolated=True)],
        }
    )
    files = mot_files(video, CLASSES, ".jpg")
    assert files["gt/gt.txt"].splitlines() == [
        "11,7,20,20,60,40,1,1,1",
        "11,-1,0,0,100,50,1,2,1",
        "21,7,40,20,60,40,1,1,1",  # interpolated: MOT cannot say it, conf 0 is ignored
    ]
    assert files["gt/labels.txt"] == "car\nperson\n"
    info = files["seqinfo.ini"].splitlines()
    assert info[0] == "[Sequence]"
    assert {
        "name=clip.mp4",
        "frameRate=25",
        "seqLength=21",
        "imWidth=200",
        "imHeight=100",
        "imExt=.jpg",
    } <= set(info)


def test_a_track_is_cut_where_its_class_changes_and_a_second_box_on_a_frame_gets_its_own_track():
    video = _video(
        {
            0: [Label("car", bbox=[0, 0, 0.1, 0.1], track=3), Label("car", bbox=[0.5, 0, 0.1, 0.1], track=3)],
            1: [Label("person", bbox=[0, 0, 0.1, 0.1], track=3), Label("car", bbox=[0, 0, 0.1, 0.1])],
        }
    )
    runs, alone = track_runs(video)
    assert [(track, [p for p, _ in run], run[0][1].label) for track, run in runs] == [
        (3, [0], "car"),
        (4, [0], "car"),
        (5, [1], "person"),
    ]
    assert [[p for p, _ in run] for run in alone] == [[1]]


def test_cvat_video_closes_a_track_where_it_leaves_and_keeps_boxes_without_a_track_in_their_frame():
    video = _video(
        {
            10: [Label("car", bbox=[0.1, 0.2, 0.3, 0.4], track=7), Label("person", bbox=[0, 0, 0.5, 0.5])],
            20: [Label("car", bbox=[0.2, 0.2, 0.3, 0.4], track=7, interpolated=True)],
            30: [],
            40: [Label("car", bbox=[0.1, 0.2, 0.3, 0.4], track=7)],
        }
    )
    root = ET.fromstring(cvat_video_text(video, CLASSES, "2027-01-01T00:00:00+00:00").split("\n", 1)[1])
    assert root.findtext("version") == "1.1"
    assert root.findtext("meta/task/mode") == "interpolation"
    assert [n.text for n in root.findall("meta/task/labels/label/name")] == CLASSES
    boxes = [(b.get("frame"), b.get("outside"), b.get("keyframe")) for b in root.find("track").findall("box")]
    # 20 is filled off the box of 10 just before the outside: CVAT would hold 10 there, so it is a keyframe
    assert boxes == [("10", "0", "1"), ("20", "0", "1"), ("30", "1", "1"), ("40", "0", "1")]
    assert root.find("track").get("id") == "7"
    image = root.find("image")
    assert image.get("id") == "10" and image.find("box").get("label") == "person"
    assert image.find("box").get("xbr") == "100"


def test_the_texts_of_a_video_go_in_its_folder():
    video = _video({0: []})
    assert sorted(track_texts(video, MOT, CLASSES, "t")) == [
        "clip/gt/gt.txt",
        "clip/gt/labels.txt",
        "clip/seqinfo.ini",
    ]
    assert list(track_texts(video, CVAT_VIDEO, CLASSES, "t")) == ["clip/annotations.xml"]


def test_the_frames_of_a_version_are_grouped_by_video_in_its_order(tmp_path):
    write_json(
        tmp_path / "videos.json",
        [
            {
                "id": "v2",
                "name": "a.mp4",
                "fps": 30.0,
                "frames": 9,
                "duration": 0.3,
                "width": 640,
                "height": 480,
                "size_bytes": 1,
            }
        ],
    )
    records = [
        _record(20),
        _record(10),
        _record(10),
        _record(5, "v2"),
        ImageRecord("x", "x.jpg", "images/x.jpg", 9, 9, 1, "t"),
    ]
    labels = {"v1-10": [Label("car", bbox=[0, 0, 1, 1]), Label("car")]}
    videos = track_videos(tmp_path, records, labels, CLASSES)
    assert [(v.id, v.folder, v.name, v.fps, (v.width, v.height)) for v in videos] == [
        ("v2", "a", "a.mp4", 30.0, (640, 480)),
        ("v1", "v1", "v1", 0.0, (200, 100)),  # a video gone from the project is named by its id
    ]
    assert [f.number for f in videos[1].frames] == [10, 20]
    assert [len(f.labels) for f in videos[1].frames] == [1, 0]


def test_two_videos_with_the_same_stem_get_two_folders(tmp_path):
    write_json(
        tmp_path / "videos.json",
        [
            {
                "id": f"v{n}",
                "name": "clip.mp4",
                "fps": 1.0,
                "frames": 1,
                "duration": 1.0,
                "width": 2,
                "height": 2,
                "size_bytes": 1,
            }
            for n in (1, 2)
        ],
    )
    videos = track_videos(tmp_path, [_record(0, "v1"), _record(0, "v2")], {}, CLASSES)
    assert [v.folder for v in videos] == ["clip", "clip_v2"]


def test_a_frame_with_no_number_counts_as_frame_0_and_is_written_first(tmp_path):
    loose = ImageRecord("nf", "nf.jpg", "images/nf.jpg", 200, 100, 1, "t", video="v1", frame=None)
    videos = track_videos(tmp_path, [_record(3), loose, _record(1)], {}, CLASSES)
    assert [(f.record.id, f.number) for f in videos[0].frames] == [("nf", 0), ("v1-1", 1), ("v1-3", 3)]


def test_a_frame_with_no_number_beside_frame_0_is_written_once_in_the_order_of_the_frames(tmp_path):
    loose = ImageRecord("a-first", "n.jpg", "images/n.jpg", 200, 100, 1, "t", video="v1", frame=None)
    videos = track_videos(tmp_path, [_record(0), loose], {}, CLASSES)
    assert [f.record.id for f in videos[0].frames] == ["a-first"]


def test_seqinfo_takes_the_extension_most_frames_have():
    records = [_record(n) for n in range(3)]
    records[0] = ImageRecord("v1-0", "f0.png", "images/v1-0.png", 200, 100, 1, "t", video="v1", frame=0)
    video = TrackVideo("v1", "clip", "clip.mp4", 200, 100, 25.0, [TrackFrame(r, []) for r in records])
    assert common_extension(video) == ".jpg"
    assert "imExt=.jpg" in mot_files(video, CLASSES, common_extension(video))["seqinfo.ini"]
    assert common_extension(TrackVideo("v1", "c", "c.mp4", 1, 1, 0.0, [])) == ".jpg"


@pytest.mark.parametrize(
    ("name", "folder"),
    [
        ("CON.mp4", "CON_"),
        ("nul.mp4", "nul_"),
        ("Com1.mp4", "Com1_"),
        ("LPT9.mp4", "LPT9_"),
        ("clip...mp4", "clip__"),
        ("clip .mp4", "clip"),
        ("console.mp4", "console"),
        ("COM0.mp4", "COM0"),
    ],
)
def test_the_folder_of_a_video_avoids_windows_reserved_names_and_trailing_dots(name, folder):
    assert _folder_name(name, "abcdef123456", set()) == folder


def test_4498_tracks_made_in_the_annotator_get_small_ids_after_the_cvat_tracks_of_the_video(tmp_path):
    local, other = CVAT_ID_MAX + 1, CVAT_ID_MAX + 7
    box = [0.1, 0.1, 0.2, 0.2]
    frames = {
        0: [Label("car", bbox=box, track=other), Label("car", bbox=box, track=4)],
        1: [Label("car", bbox=box, track=local), Label("car", bbox=box, track=other), Label("car", bbox=box)],
    }
    video = _video(frames)
    small = small_tracks(video.frames)
    assert [[lb.track for lb in f.labels] for f in small] == [[5, 4], [6, 5, None]]
    only_cvat = _video({0: [Label("car", bbox=box, track=4)]}).frames
    assert small_tracks(only_cvat) is only_cvat
    assert [
        lb.track for lb in small_tracks(_video({0: [Label("car", bbox=box, track=local)]}).frames)[0].labels
    ] == [1]
    labels = {f"v1-{n}": items for n, items in frames.items()}
    (written,) = track_videos(tmp_path, [_record(0), _record(1)], labels, CLASSES)
    gt = mot_files(written, CLASSES, ".jpg")["gt/gt.txt"]
    assert [line.split(",")[1] for line in gt.split()] == ["5", "4", "6", "5", "-1"]
    root = ET.fromstring(cvat_video_text(written, CLASSES, "2027-01-02"))
    assert sorted(int(t.get("id")) for t in root.iter("track")) == [4, 5, 6]


def _boxes(video: TrackVideo) -> list[list[tuple[str, str, str]]]:
    root = ET.fromstring(cvat_video_text(video, CLASSES, "t").split("\n", 1)[1])
    return [
        [(b.get("frame"), b.get("outside"), b.get("keyframe")) for b in track.findall("box")]
        for track in root.findall("track")
    ]


def _car(x: float, track: int, interpolated: bool | None = None) -> list[Label]:
    return [Label("car", bbox=[x, 0.2, 0.1, 0.1], track=track, interpolated=interpolated)]


def test_4608_a_track_whose_keyframes_the_version_left_out_starts_and_ends_with_a_keyframe():
    frames = {f: _car(0.01 * f, 3, interpolated=True) for f in range(51, 55)}
    items = [TrackFrame(_record(n), labels) for n, labels in sorted(frames.items())]
    video = TrackVideo("v1", "clip", "clip.mp4", 200, 100, 25.0, items, tuple(range(100)))
    assert _boxes(video) == [
        [("51", "0", "1"), ("52", "0", "0"), ("53", "0", "0"), ("54", "0", "1"), ("55", "1", "1")]
    ]


def test_4608_the_outside_goes_on_the_next_frame_of_the_video_not_the_next_frame_written():
    frames = {f: _car(0.1, 1) for f in range(0, 8)} | {21: [], 22: _car(0.5, 1)}
    items = [TrackFrame(_record(n), labels) for n, labels in sorted(frames.items())]
    video = TrackVideo("v1", "clip", "clip.mp4", 200, 100, 25.0, items, tuple(range(30)))
    (boxes,) = _boxes(video)
    assert boxes[7:] == [("7", "0", "1"), ("8", "1", "1"), ("22", "0", "1"), ("23", "1", "1")]


def test_4608_a_filled_box_cvat_holds_before_the_outside_stays_no_keyframe():
    video = _video({0: _car(0.1, 1), 1: _car(0.1, 1, interpolated=True), 2: []})
    assert _boxes(video) == [[("0", "0", "1"), ("1", "0", "0"), ("2", "1", "1")]]


def test_4608_the_videos_of_a_version_know_the_frames_it_left_out(tmp_path):
    records = [_record(0), _record(5)]
    (video,) = track_videos(tmp_path, records, {}, CLASSES, [*records, _record(3), _record(9, "v2")])
    assert video.numbers == (0, 3, 5) and video.next_frames() == {0: 3, 3: 5}
