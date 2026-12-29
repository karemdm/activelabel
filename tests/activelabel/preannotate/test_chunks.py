import pytest

from activelabel.images.manifest import ImageRecord, Manifest
from activelabel.labels.model import Label, load_annotations
from activelabel.labels.tasks import Task
from activelabel.preannotate import marks
from activelabel.preannotate.chunks import CHUNK_SECONDS, ChunkWriter
from activelabel.workspace.projects import Project

PROJECT = Project(1, "P", "", Task.CLASSIFICATION, ["a", "b"])


@pytest.fixture
def project_dir(tmp_path):
    """A project of 5 active images without labels."""
    ids = [f"i{n}" for n in range(5)]
    Manifest(tmp_path).add(
        [ImageRecord(i, f"{i}.png", f"images/{i}.png", 8, 8, 1, "2026-01-01") for i in ids]
    )
    return tmp_path


def guess(name="a"):
    return [Label(name, score=0.9, model="m1")]


def test_the_predictions_are_written_in_chunks_and_the_counts_add_up(project_dir):
    writer = ChunkWriter(project_dir, lambda: PROJECT, "unlabeled", chunk=2, seconds=3600)
    assert not writer.add("i0", guess()) and load_annotations(project_dir) is None  # waits for a chunk
    assert writer.add("i1", guess("b"))  # full: written
    assert sorted(load_annotations(project_dir).images) == ["i0", "i1"]
    writer.add("i2", [])
    writer.flush(last=True)
    assert writer.writes == 2 and writer.pending == {}
    totals = writer.totals()
    assert (totals["images"], totals["objects"], totals["empty"], totals["at_limit"]) == (2, 2, 1, 0)
    assert totals["max_detections"] is None


def test_an_old_chunk_is_written_before_it_is_full(project_dir):
    writer = ChunkWriter(project_dir, lambda: PROJECT, "unlabeled", chunk=100, seconds=0)
    assert writer.add("i0", guess())
    assert list(load_annotations(project_dir).images) == ["i0"]


def test_the_limit_and_the_chosen_classes_reach_every_chunk(project_dir):
    writer = ChunkWriter(project_dir, lambda: PROJECT, "unlabeled", keep=["a"], limit=1, chunk=1)
    writer.add("i0", guess("b"))
    writer.add("i1", guess("a"))
    totals = writer.totals()
    assert (totals["dropped_unchosen"], totals["images"], totals["at_limit"]) == (1, 1, 2)
    assert totals["max_detections"] == 1


def test_a_failed_write_drops_the_chunk_and_keeps_what_was_written(project_dir):
    projects = iter([PROJECT])  # the second write finds no project: as when it changed meanwhile
    writer = ChunkWriter(project_dir, projects.__next__, "unlabeled", chunk=1)
    writer.add("i0", guess())
    with pytest.raises(StopIteration):
        writer.add("i1", guess())
    assert writer.pending == {} and writer.totals()["images"] == 1
    assert list(load_annotations(project_dir).images) == ["i0"]


def test_nothing_written_gives_no_totals_until_the_last_flush(project_dir):
    writer = ChunkWriter(project_dir, lambda: PROJECT, "unlabeled")
    writer.flush()
    assert writer.totals() == {} and writer.writes == 0
    writer.flush(last=True)
    assert writer.totals()["images"] == 0 and writer.writes == 1


def test_a_marked_writer_remembers_the_images_it_predicted(project_dir):
    sig = marks.signature(1, {}, None, None)
    writer = ChunkWriter(project_dir, lambda: PROJECT, "unlabeled", chunk=2, seconds=3600, mark=sig)
    writer.add("i0", guess())
    writer.add("i1", [])
    annotations = load_annotations(project_dir)
    assert marks.remaining(project_dir, ["i0", "i1", "i2"], sig, annotations.images) == ["i2"]


def test_a_continued_run_adds_its_counts_to_the_earlier_ones(project_dir):
    """#3560: the writer of a continued run starts from what the earlier attempts wrote."""
    writer = ChunkWriter(
        project_dir, lambda: PROJECT, "unlabeled", chunk=1, earlier={"images": 3, "empty": 1}
    )
    writer.add("i0", guess())
    assert (writer.totals()["images"], writer.totals()["empty"]) == (4, 1)


def test_a_crash_loses_at_most_a_few_seconds_of_predictions():
    """#3560: a slow model on a CPU writes its predictions often, not every two minutes."""
    assert CHUNK_SECONDS <= 15
