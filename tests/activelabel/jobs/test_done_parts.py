from activelabel.jobs import done_parts


def test_the_kept_rows_are_those_of_the_signature(tmp_path):
    done_parts.save(tmp_path, "s1", {"0": [{"file": "a"}]}, ["1"])
    done_parts.save(tmp_path, "s1", {"2": [{"file": "c"}, {"file": "c"}]}, [])
    done_parts.save(tmp_path, "s2", {"3": [{"file": "d"}]}, [])
    rows, unreadable = done_parts.kept(tmp_path, "s1")
    assert sorted(rows) == ["0", "2"] and len(rows["2"]) == 2 and unreadable == {"1"}
    assert done_parts.count(tmp_path, "s1") == 3
    assert done_parts.kept(tmp_path / "none", "s1") == ({}, set())


def test_nothing_to_keep_writes_no_part(tmp_path):
    done_parts.save(tmp_path / "done", "s", {}, [])
    assert not (tmp_path / "done").exists()


def test_a_damaged_part_is_skipped(tmp_path, caplog):
    done_parts.save(tmp_path, "s", {"0": []}, [])
    (tmp_path / "part-x.json").write_text("{cut", encoding="utf-8")
    assert list(done_parts.kept(tmp_path, "s")[0]) == ["0"]
    assert "damaged part" in caplog.text


def test_the_signature_changes_with_the_model_and_the_settings():
    assert done_parts.signature(1, {"confidence": 0.5}) == done_parts.signature(1, {"confidence": 0.5})
    assert done_parts.signature(1, {"confidence": 0.5}) != done_parts.signature(2, {"confidence": 0.5})
    assert done_parts.signature(1, {"confidence": 0.5}) != done_parts.signature(1, {"confidence": 0.6})
    assert done_parts.signature(1, {"b": 1, "a": 2}) == done_parts.signature(1, {"a": 2, "b": 1})
