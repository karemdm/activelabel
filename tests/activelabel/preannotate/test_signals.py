from activelabel.preannotate import signals

IMAGES = {"a": {"p1": 0.6, "p2": 0.3, "entropy": 0.7}, "b": {"p1": 0.9, "p2": 0.05, "entropy": 0.2}}


def test_the_file_is_next_to_the_log_of_the_run(tmp_path):
    assert signals.path(tmp_path, 3) == tmp_path / "preannotations" / "p3.signals.json"


def test_save_then_load_gives_the_same_summaries(tmp_path):
    signals.save(tmp_path, 2, "classification", 0.5, IMAGES)
    assert signals.load(tmp_path, 2) == {"kind": "classification", "threshold": 0.5, "images": IMAGES}


def test_each_run_has_its_own_file(tmp_path):
    signals.save(tmp_path, 1, "classification", 0.5, IMAGES)
    signals.save(tmp_path, 2, "detection", 0.3, {"a": {"scores": [0.9]}})
    assert signals.load(tmp_path, 1)["kind"] == "classification"
    assert signals.load(tmp_path, 2) == {
        "kind": "detection",
        "threshold": 0.3,
        "images": {"a": {"scores": [0.9]}},
    }


def test_a_model_without_threshold_keeps_none(tmp_path):
    signals.save(tmp_path, 1, "semantic", None, {"a": {"confidence": 0.8}})
    assert signals.load(tmp_path, 1)["threshold"] is None


def test_nothing_is_written_without_images(tmp_path):
    signals.save(tmp_path, 1, "classification", 0.5, {})
    assert not signals.path(tmp_path, 1).exists()
    assert not (tmp_path / "preannotations").exists()


def test_load_is_none_when_the_run_kept_nothing(tmp_path):
    assert signals.load(tmp_path, 1) is None


def test_load_is_none_when_the_file_has_no_images(tmp_path):
    target = signals.path(tmp_path, 1)
    target.parent.mkdir(parents=True)
    target.write_text('{"kind": "classification"}', encoding="utf-8")
    assert signals.load(tmp_path, 1) is None
    target.write_text('{"kind": "classification", "images": []}', encoding="utf-8")
    assert signals.load(tmp_path, 1) is None
    target.write_text("[1, 2]", encoding="utf-8")
    assert signals.load(tmp_path, 1) is None


def test_load_is_none_when_the_file_is_corrupt(tmp_path):
    target = signals.path(tmp_path, 1)
    target.parent.mkdir(parents=True)
    target.write_text("{not json", encoding="utf-8")
    assert signals.load(tmp_path, 1) is None


def test_a_continued_run_adds_its_summaries_to_those_kept_before(tmp_path):
    """#3560: the attempt that goes on keeps the summaries of the images the stopped one reached."""
    signals.save(tmp_path, 4, "classification", 0.5, {"a": IMAGES["a"]})
    signals.save(tmp_path, 4, "classification", 0.5, {"b": IMAGES["b"]})
    assert signals.load(tmp_path, 4)["images"] == IMAGES
