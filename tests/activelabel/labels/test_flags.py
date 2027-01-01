from activelabel.labels.flags import NOTE_MAX, clean_note, flag, item_flag, load_flags, unflag
from activelabel.labels.marks import check, load_checks, marks_path
from activelabel.labels.model import Label

BOX = [0.1, 0.1, 0.2, 0.2]


def test_a_flag_keeps_its_time_when_its_note_changes_and_goes_with_unflag(tmp_path):
    added = flag(tmp_path, ["a", "a"], "  look\nagain ")
    assert list(added) == ["a"], "a repeated id is one"
    assert added["a"]["note"] == "look again", "one line, trimmed"
    assert flag(tmp_path, ["a"], "look again") == {}, "the same note: nothing changes"
    changed = flag(tmp_path, ["a"], "the class")
    assert changed["a"] == {"note": "the class", "at": added["a"]["at"]}
    assert item_flag(load_flags(tmp_path), "a") == {"flag": changed["a"]}
    assert item_flag(load_flags(tmp_path), "b") == {}
    assert unflag(tmp_path, ["a", "b"]) == ["a"]
    assert not marks_path(tmp_path).exists(), "no mark left: no file"


def test_flags_and_checks_share_the_file_without_losing_each_other(tmp_path):
    images = {"a": [Label("cat", bbox=BOX)]}
    check(tmp_path, ["a"], images)
    flag(tmp_path, ["a"])
    assert "a" in load_checks(tmp_path) and "a" in load_flags(tmp_path)
    unflag(tmp_path, ["a"])
    assert "a" in load_checks(tmp_path), "taking the flag off keeps the check"
    assert len(clean_note("x" * (NOTE_MAX + 50))) == NOTE_MAX
