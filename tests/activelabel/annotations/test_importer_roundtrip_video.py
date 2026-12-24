"""Video formats: frame numbers of CVAT video, MOT, YOLO and COCO land on the right images."""

import json
from pathlib import Path

from importer_rig import H, W, box, make_video_rig, same_images

from activelabel.labels.model import Label

# -- video formats: frame numbers ---------------------------------------------------------------------
TRACKS = (
    '<track id="1" label="car">'
    '<box frame="{f0}" outside="0" occluded="0" keyframe="1" xtl="0" ytl="0" xbr="16" ybr="12"/>'
    '<box frame="{f1}" outside="0" occluded="0" keyframe="1" xtl="16" ytl="12" xbr="32" ybr="24"/>'
    '<box frame="{f2}" outside="1" occluded="0" keyframe="1" xtl="16" ytl="12" xbr="32" ybr="24"/></track>'
    '<track id="2" label="person">'
    '<box frame="{f1}" outside="0" occluded="0" keyframe="1" xtl="32" ytl="24" xbr="48" ybr="36"/>'
    '<box frame="{f2}" outside="0" occluded="0" keyframe="1" xtl="33" ytl="25" xbr="49" ybr="37"/></track>'
)
META = (
    "<meta><task><start_frame>10</start_frame><stop_frame>50</stop_frame><frame_filter>step=10"
    "</frame_filter><labels><label><name>car</name></label><label><name>person</name></label></labels>"
    "</task></meta>"
)
CAR1, CAR2 = box("car", 0, 0, 16, 12, 1), box("car", 16, 12, 16, 12, 1)
PERSON1, PERSON2 = box("person", 32, 24, 16, 12, 2), box("person", 33, 25, 16, 12, 2)


def cvat_video(meta: str, frames: tuple[int, int, int]) -> list[tuple[str, str]]:
    """A CVAT for video file with the tracks above at three frame numbers.

    Args:
        meta: the ``<meta>`` element.
        frames: the three frame numbers written in the file.

    Returns:
        ``[(file name, text)]``.
    """
    body = TRACKS.format(f0=frames[0], f1=frames[1], f2=frames[2])
    return [("video.xml", f"<annotations><version>1.1</version>{meta}{body}</annotations>")]


def test_cvat_video_task_numbered_frames_land_on_the_right_images(tmp_path):
    rig = make_video_rig(tmp_path)
    rig.load(cvat_video(META, (0, 1, 2)))  # task frames 0, 1, 2 = video frames 10, 20, 30
    same_images(
        rig.frames(),
        {10: [CAR1], 20: [CAR2, PERSON1], 30: [PERSON2], 40: [], 50: []},
        "cvat video task numbers",
    )


def test_cvat_video_video_numbered_frames_give_the_same_result_as_task_numbered(tmp_path):
    """CVAT's own export numbers by video frame (10, 20, 30) with the same meta."""
    rig = make_video_rig(tmp_path)
    rig.load(cvat_video(META, (10, 20, 30)))
    same_images(
        rig.frames(),
        {10: [CAR1], 20: [CAR2, PERSON1], 30: [PERSON2], 40: [], 50: []},
        "cvat video video numbers",
    )


def test_cvat_video_without_meta_frame_numbers_are_video_frames(tmp_path):
    rig = make_video_rig(tmp_path)
    report = rig.check(cvat_video("", (10, 20, 25)))  # 25 is not a frame of the task
    assert any(p["code"] == "frames_not_in_task" for p in report["problems"])
    rig.load(cvat_video("", (10, 20, 25)))
    same_images(rig.frames(), {10: [CAR1], 20: [CAR2, PERSON1], 30: None, 40: None, 50: None}, "cvat no meta")


def test_cvat_video_original_size_in_the_meta_scales_the_coordinates(tmp_path):
    rig = make_video_rig(tmp_path)
    meta = "<meta><task><original_size><width>128</width><height>96</height></original_size></task></meta>"
    xml = (
        f'<annotations>{meta}<track id="5" label="car"><box frame="10" outside="0" occluded="0" '
        'keyframe="1" xtl="32" ytl="24" xbr="96" ybr="72"/></track></annotations>'
    )
    rig.load([("v.xml", xml)])
    same_images(
        rig.frames(), {10: [box("car", 16, 12, 32, 24, 5)], 20: None, 30: None, 40: None, 50: None}, "size"
    )


MOT_V1 = (
    "11,1,6,5,20,10,1,1,1\n"  # frame 11 (1-based) = video frame 10
    "21,1,8,6,20,10,1,1,1\n"
    "21,2,30,20,16,12,1,2,1\n"
    "31,2,31,21,16,12,1,2,1\n"
)
MOT_LABELS = ("labels.txt", "car\nperson\n")


def test_mot_frames_are_one_based_and_land_on_the_right_images(tmp_path):
    rig = make_video_rig(tmp_path)
    rig.load([MOT_LABELS, ("gt.txt", MOT_V1)])
    same_images(
        rig.frames(),
        {
            10: [box("car", 6, 5, 20, 10, 1)],
            20: [box("car", 8, 6, 20, 10, 1), box("person", 30, 20, 16, 12, 2)],
            30: [box("person", 31, 21, 16, 12, 2)],
            40: None,
            50: None,
        },
        "mot v1",
    )


def test_mot_zero_based_file_does_not_land_on_neighbour_frames(tmp_path):
    """A file whose first frame is 0 (not MOT) must not be shifted silently onto other frames."""
    rig = make_video_rig(tmp_path)
    report = rig.check([MOT_LABELS, ("gt.txt", "0,1,6,5,20,10,1,1,1\n10,1,8,6,20,10,1,1,1\n")])
    codes = {p["code"] for p in report["problems"]}
    assert "invalid_annotation" in codes  # frame 0 cannot be read
    assert "frames_not_in_task" in codes  # frame 10 is video frame 9, not a task frame


def test_mot_edit_then_replace_scopes_to_the_task_and_merge_keeps_labelled_frames(tmp_path):
    rig = make_video_rig(tmp_path, tasks=2)
    other = [("frame_20.txt", "0 0.5 0.5 0.25 0.25\n"), ("classes.txt", "car\n")]
    rig.load(other, task=2)
    rig.load([MOT_LABELS, ("gt.txt", MOT_V1)], task=1)
    mot_v2 = (
        "11,1,7,5,20,10,1,1,1\n"  # moved
        "21,2,30,20,16,12,1,2,1\n"  # the car of frame 20 deleted
        "31,2,33,21,16,12,1,2,1\n"  # moved
        "41,3,0,0,10,10,1,1,1\n"  # added at video frame 40
    )
    rig.load([MOT_LABELS, ("gt.txt", mot_v2)], task=1, mode="replace")
    want = {
        10: [box("car", 7, 5, 20, 10, 1)],
        20: [box("person", 30, 20, 16, 12, 2)],
        30: [box("person", 33, 21, 16, 12, 2)],
        40: [box("car", 0, 0, 10, 10, 3)],
        50: None,
    }
    same_images(rig.frames(1), want, "mot v2 replace")
    assert len(rig.frames(2)[20]) == 1 and rig.frames(2)[20][0].label == "car"  # the other task is untouched
    # merge of v1 again: every frame with labels is kept, nothing duplicated
    summary = rig.load([MOT_LABELS, ("gt.txt", MOT_V1)], task=1, mode="merge")
    assert summary["images_added"] == 0
    same_images(rig.frames(1), want, "mot merge")


def test_yolo_per_frame_files_use_the_trailing_number_as_video_frame(tmp_path):
    rig = make_video_rig(tmp_path)
    rig.load(
        [
            ("classes.txt", "car\nperson\n"),
            ("frame_000010.txt", "0 0.25 0.25 0.5 0.5\n"),
            ("video_20.txt", "1 0.5 0.5 0.25 0.25\n"),
            ("clip_000035.txt", "0 0.5 0.5 0.25 0.25\n"),  # not a task frame
        ],
        task=1,
    )
    same_images(
        rig.frames(),
        {
            10: [Label("car", bbox=[0.0, 0.0, 0.5, 0.5])],
            20: [Label("person", bbox=[0.375, 0.375, 0.25, 0.25])],
            30: None,
            40: None,
            50: None,
        },
        "yolo frames",
    )


def test_coco_frames_use_frame_id_or_the_number_in_the_file_name(tmp_path):
    rig = make_video_rig(tmp_path)
    data = {
        "images": [
            {"id": 1, "file_name": "x.jpg", "frame_id": 10, "width": W, "height": H},
            {"id": 2, "file_name": "clip_0030.jpg", "width": W, "height": H},
        ],
        "annotations": [
            {"id": 1, "image_id": 1, "category_id": 3, "bbox": [6.4, 4.8, 32, 24], "track_id": 7},
            {"id": 2, "image_id": 2, "category_id": 3, "bbox": [0, 0, 16, 12]},
        ],
        "categories": [{"id": 3, "name": "car"}],
    }
    rig.load([("v.json", json.dumps(data))], task=1)
    same_images(
        rig.frames(),
        {10: [box("car", 6.4, 4.8, 32, 24, 7)], 20: None, 30: [box("car", 0, 0, 16, 12)], 40: None, 50: None},
        "coco frames",
    )


def test_only_the_version_export_writes_annotation_files():
    """Round trips are import, edit, re-import: only the dataset version export writes COCO, YOLO or VOC."""
    root = Path(__file__).resolve().parents[3] / "src" / "activelabel"
    markers = ("write_coco", "to_coco", "export_coco", "write_yolo", "export_yolo", "write_voc", "export_voc")
    hits = [
        str(p)
        for p in root.rglob("*.py")
        if "exporting" not in p.parts and any(m in p.read_text(encoding="utf-8") for m in markers)
    ]
    assert hits == []
