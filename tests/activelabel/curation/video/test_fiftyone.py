import uuid

import fiftyone as fo
import pytest

from activelabel.core.constants import ACTIVE, EXCLUDED
from activelabel.core.storage import write_json
from activelabel.curation.video import fiftyone as vf
from activelabel.images.manifest import ImageRecord
from activelabel.labels.model import Label

pytestmark = pytest.mark.integration
FIELDS = ("ground_truth", "predictions")


def record(n, status=ACTIVE):
    return ImageRecord(
        id=f"i{n}", name=f"clip/frame_{n:06d}.jpg", file="x", width=4, height=4, size_bytes=1, added="",
        status=status, video="v1", frame=n * 10, time=n / 3,
    )  # fmt: skip


def video_project(tmp_path, count=6):
    """A project folder with one stored video and the image dataset of its frames (every 10th frame)."""
    (tmp_path / "videos").mkdir()
    (tmp_path / "videos" / "v1.mp4").write_bytes(b"not decoded")
    info = {"id": "v1", "name": "clip.mp4", "fps": 30.0, "frames": 100, "duration": 3.3, "width": 4,
            "height": 4, "size_bytes": 11, "ext": ".mp4"}  # fmt: skip
    write_json(tmp_path / "videos.json", [info])
    frames = fo.Dataset(f"test-video-{uuid.uuid4().hex[:8]}")
    frames.add_samples(
        [fo.Sample(filepath=str(tmp_path / f"f{n}.jpg"), image_id=f"i{n}") for n in range(count)]
    )
    return frames, [record(n) for n in range(count)]


@pytest.fixture
def cleanup():
    made = []
    yield made
    for dataset in made:
        for name in (dataset.name, vf.video_dataset_name(dataset.name)):
            if fo.dataset_exists(name):
                fo.delete_dataset(name)


def box(cls, score=None):
    return Label(cls, bbox=[0.1, 0.1, 0.2, 0.2], score=score)


def test_publish_builds_a_video_dataset_with_frame_and_clip_views(tmp_path, cleanup):
    frames, records = video_project(tmp_path)
    cleanup.append(frames)
    labels = {
        "i0": [box("car")],
        "i1": [box("car"), box("person", 0.8)],
        "i2": [box("person")],
        "i4": [box("car")],
    }
    for sample in frames.iter_samples(autosave=True):
        items = labels.get(sample["image_id"], [])
        sample["ground_truth"] = fo.Detections(
            detections=[fo.Detection(label=lb.label, bounding_box=lb.bbox) for lb in items]
        )
    video = vf.publish(frames, tmp_path, records, labels, FIELDS)
    assert video is not None and video.name == vf.video_dataset_name(frames.name)
    assert video.media_type == "video" and len(video) == 1
    sample = video.first()
    assert sample.metadata.frame_rate == 30.0 and sample["video_name"] == "clip.mp4"
    assert sorted(sample.frames.keys()) == [1, 11, 21, 31, 41, 51]
    assert sample.frames[11]["image_id"] == "i1" and len(sample.frames[11]["ground_truth"].detections) == 2
    assert set(video.list_saved_views()) >= {vf.FRAMES_VIEW, vf.OBJECTS_VIEW, f"{vf.CLASS_VIEW_PREFIX}car"}
    assert len(video.load_saved_view(vf.FRAMES_VIEW)) == 6
    objects = video.load_saved_view(vf.OBJECTS_VIEW)
    assert objects.values("support") == [[1, 21], [41, 41]]
    cars = video.load_saved_view(f"{vf.CLASS_VIEW_PREFIX}car")
    assert cars.values("support") == [[1, 11], [41, 41]]
    shown = cars.values("frames.ground_truth.detections.label")
    assert {lb for clip in shown for frame in clip for lb in (frame or [])} == {"car"}


def test_publish_again_rebuilds_only_after_a_change(tmp_path, cleanup):
    frames, records = video_project(tmp_path)
    cleanup.append(frames)
    labels = {"i0": [box("car")]}
    first = vf.publish(frames, tmp_path, records, labels, FIELDS)
    stamp = first.first().id
    assert vf.publish(frames, tmp_path, records, labels, FIELDS).first().id == stamp  # nothing changed
    records[0].status = EXCLUDED
    again = vf.publish(frames, tmp_path, records, labels, FIELDS)
    assert again.first().id != stamp
    assert vf.OBJECTS_VIEW not in again.list_saved_views()  # the only frame with objects is excluded
    assert again.first().frames[1]["status"] == EXCLUDED


def test_publish_deletes_the_video_dataset_when_no_video_is_left(tmp_path, cleanup):
    frames, records = video_project(tmp_path)
    cleanup.append(frames)
    assert vf.publish(frames, tmp_path, records, {}, FIELDS) is not None
    (tmp_path / "videos" / "v1.mp4").unlink()
    assert vf.publish(frames, tmp_path, records, {}, FIELDS) is None
    assert not fo.dataset_exists(vf.video_dataset_name(frames.name))
