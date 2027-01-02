import pytest

from activelabel.images.manifest import ImageRecord, Manifest
from activelabel.labels.model import Label, load_annotations
from activelabel.labels.tasks import Task
from activelabel.preannotate import chunks, marks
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


SIG = marks.signature(1, {}, None, None)


class Died(BaseException):
    """The process dies at this step (not an error the run could catch)."""


def die(*_args, **_kwargs):
    raise Died


def marked_writer(project_dir, summaries=None, **kwargs):
    return ChunkWriter(
        project_dir,
        lambda: PROJECT,
        "unlabeled",
        chunk=2,
        seconds=3600,
        mark=SIG,
        run=7,
        summaries=summaries,
        **kwargs,
    )


def test_4523_a_chunk_keeps_the_summaries_then_the_marks_with_the_counts(project_dir):
    kept = {}
    writer = marked_writer(project_dir, kept.update)
    writer.add("i0", guess(), {"p1": 0.9})
    writer.add("i1", [], {"p1": 0.2})
    assert kept == {"i0": {"p1": 0.9}, "i1": {"p1": 0.2}} and writer.pending_summaries == {}
    images = load_annotations(project_dir).images
    assert marks.remaining(project_dir, ["i0", "i1"], SIG, images) == []
    assert marks.run_counts(project_dir, 7) == writer.counts and writer.counts["images"] == 1


@pytest.mark.parametrize("step", ["summaries", "marks"])
def test_4523_a_death_before_the_marks_leaves_the_images_to_predict_again(project_dir, monkeypatch, step):
    """Dying before the marks: the images are predicted again on the next attempt, with their summaries."""
    kept = {}
    if step == "marks":
        monkeypatch.setattr(chunks.marks, "record", die)
    writer = marked_writer(project_dir, die if step == "summaries" else kept.update, earlier={"images": 4})
    writer.add("i0", [], {"p1": 0.5})
    with pytest.raises(Died):
        writer.add("i1", [], {"p1": 0.5})
    assert marks.remaining(project_dir, ["i0", "i1"], SIG, {}) == ["i0", "i1"]
    assert marks.run_counts(project_dir, 7) is None  # the next attempt starts from the run's own counts


def test_4523_a_death_after_the_marks_keeps_counts_that_match_the_images_skipped(project_dir):
    writer = marked_writer(project_dir, earlier={"images": 4, "empty": 1})
    writer.add("i0", guess())
    writer.add("i1", [])  # written and marked; the run's record is never updated
    images = load_annotations(project_dir).images
    assert marks.remaining(project_dir, ["i0", "i1", "i2"], SIG, images) == ["i2"]
    counts = marks.run_counts(project_dir, 7)
    assert (counts["images"], counts["empty"]) == (5, 2)


def test_4523_an_image_whose_labels_were_all_filtered_out_is_not_predicted_again(project_dir):
    writer = marked_writer(project_dir, keep=["a"])
    writer.add("i0", guess("b"))  # a class not chosen: nothing written
    writer.add("i1", guess("zebra"))  # a class the project does not have
    images = load_annotations(project_dir).images
    assert "i0" not in images and "i1" not in images
    assert marks.remaining(project_dir, ["i0", "i1"], SIG, images) == []


def full_disk(_summaries):
    raise OSError("disk full")


def test_4523_summaries_that_cannot_be_kept_do_not_stop_the_chunk(project_dir, caplog):
    writer = marked_writer(project_dir, full_disk)
    writer.add("i0", [], {"p1": 0.5})
    writer.add("i1", [], {"p1": 0.5})
    assert marks.remaining(project_dir, ["i0", "i1"], SIG, {}) == []
    assert "were not kept" in caplog.text


def test_4554_a_death_between_the_labels_and_the_marks_keeps_the_chunk_once_settled(project_dir, monkeypatch):
    """Unlabeled scope: the written images leave the scope, so only the settled chunk keeps their count."""
    kept = {}
    monkeypatch.setattr(chunks.marks, "record", die)
    writer = marked_writer(project_dir, kept.update, earlier={"images": 4})
    writer.add("i0", guess(), {"p1": 0.9})
    with pytest.raises(Died):
        writer.add("i1", [], {"p1": 0.1})
    monkeypatch.undo()
    images = load_annotations(project_dir).images
    assert list(images) == ["i0"] and kept == {"i0": {"p1": 0.9}, "i1": {"p1": 0.1}}
    assert marks.run_counts(project_dir, 7) is None and marks.pending_chunk(project_dir, 7) is not None
    assert marks.settle(project_dir, 7, lambda: images)
    assert marks.remaining(project_dir, ["i0", "i1", "i2"], SIG, images) == ["i2"]
    counts = marks.run_counts(project_dir, 7)
    assert (counts["images"], counts["empty"]) == (5, 1) and marks.pending_chunk(project_dir, 7) is None


def test_4554_a_death_before_the_labels_are_saved_predicts_the_chunk_again(project_dir, monkeypatch):
    monkeypatch.setattr("activelabel.preannotate.run.save_annotations", die)
    writer = marked_writer(project_dir, earlier={"images": 4})
    writer.add("i0", guess())
    with pytest.raises(Died):
        writer.add("i1", [])
    monkeypatch.undo()
    assert load_annotations(project_dir) is None and marks.pending_chunk(project_dir, 7) is not None
    assert not marks.settle(project_dir, 7, lambda: {})
    assert marks.remaining(project_dir, ["i0", "i1"], SIG, {}) == ["i0", "i1"]
    assert marks.run_counts(project_dir, 7) is None and marks.pending_chunk(project_dir, 7) is None


def test_4554_a_chunk_marked_whole_leaves_no_pending_chunk(project_dir):
    writer = marked_writer(project_dir)
    writer.add("i0", guess())
    writer.add("i1", [])
    assert marks.pending_chunk(project_dir, 7) is None and marks.run_counts(project_dir, 7) == writer.counts
