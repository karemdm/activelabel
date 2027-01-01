from activelabel.labels.history import (
    changed_entry,
    forget_images,
    forget_rejection,
    image_history,
    label_key,
    live_rejections,
    load_history,
    moved_keys,
    record_changes,
    record_import,
    record_renames,
    renamed_entry,
)
from activelabel.labels.model import Label

BOX = [0.1, 0.1, 0.2, 0.2]


def test_a_new_label_gets_a_stamp_and_an_unchanged_one_keeps_it():
    made = changed_entry({}, [], [Label("cat", bbox=BOX)], "t1")
    assert made == {"stamps": {label_key(Label("cat", bbox=BOX)): {"at": "t1", "by": "human"}}}
    kept = changed_entry(
        made, [Label("cat", bbox=BOX)], [Label("cat", bbox=BOX), Label("dog", bbox=BOX)], "t2"
    )
    assert kept["stamps"][label_key(Label("cat", bbox=BOX))]["at"] == "t1"
    assert kept["stamps"][label_key(Label("dog", bbox=BOX))]["at"] == "t2"


def test_a_label_saved_before_the_history_stays_without_a_stamp():
    assert changed_entry({}, [Label("cat")], [Label("cat")], "t1") == {}


def test_how_comes_from_the_origin_or_from_the_caller():
    accepted = changed_entry({}, [Label("cat", score=0.9)], [Label("cat", source="confirmed")], "t1")
    assert list(accepted["stamps"].values()) == [{"at": "t1", "by": "confirmed", "via": "accept"}]
    synced = changed_entry({}, [], [Label("cat")], "t1", via="import")
    assert list(synced["stamps"].values()) == [{"at": "t1", "by": "human", "via": "import"}]


def test_the_class_an_image_loses_goes_to_its_history():
    first = changed_entry({}, [], [Label("cat")], "t1")
    second = changed_entry(first, [Label("cat")], [Label("dog", source="corrected")], "t2")
    assert second["history"] == [
        {
            "class": "cat",
            "source": "human",
            "replaced_at": "t2",
            "at": "t1",
            "replaced_by": "corrected",
            "replaced_via": "correct",
        }
    ]
    cleared = changed_entry(second, [Label("dog", source="corrected")], [], "t3", via="undo")
    assert cleared["history"][-1] == {
        "class": "dog",
        "source": "corrected",
        "replaced_at": "t3",
        "at": "t2",
        "via": "correct",
        "replaced_by": "human",
        "replaced_via": "undo",
    }
    assert "stamps" not in cleared


def test_shapes_have_no_class_history():
    entry = changed_entry({}, [Label("cat", bbox=BOX)], [Label("dog", bbox=BOX)], "t1")
    assert "history" not in entry


def test_suggestions_gone_without_a_label_of_their_class_are_rejected():
    before = [
        Label("cat", bbox=BOX, score=0.8, model="m2"),
        Label("cat", bbox=BOX, score=0.6, model="m2"),
        Label("dog", bbox=BOX, score=0.5),
    ]
    after = [Label("dog", bbox=BOX, source="confirmed")]
    entry = changed_entry({}, before, after, "t1")
    assert entry["rejected"] == [{"class": "cat", "at": "t1", "count": 2, "model": "m2"}]


def test_live_rejections_join_a_class_and_leave_out_forgotten_and_present_ones():
    entry = {
        "rejected": [
            {"class": "cat", "at": "t1", "count": 1},
            {"class": "dog", "at": "t2"},
            {"class": "cat", "at": "t3", "count": 2},
            {"class": "fox", "at": "t4", "forgotten_at": "t5"},
        ]
    }
    assert live_rejections(entry, [Label("dog")]) == [{"class": "cat", "at": "t3", "count": 3, "model": None}]


def test_the_checked_mark_follows_the_complete_mark():
    checked = changed_entry({}, [], [Label("cat", bbox=BOX)], "t1", checked=True)
    assert checked["checked_at"] == "t1"
    assert (
        changed_entry(checked, [Label("cat", bbox=BOX)], [Label("cat", bbox=BOX)], "t2")["checked_at"] == "t1"
    )
    assert "checked_at" not in changed_entry(
        checked, [Label("cat", bbox=BOX)], [Label("cat", bbox=BOX)], "t2", checked=False
    )
    assert changed_entry({}, [], [], "t1", checked=True) == {"checked_at": "t1"}  # complete with no shapes


def test_record_and_forget_on_disk(tmp_path):
    assert load_history(tmp_path) == {}
    record_changes(tmp_path, {"a": ([Label("cat", score=0.4)], [Label("dog")]), "b": ([], [])})
    stored = load_history(tmp_path)
    assert set(stored) == {"a"} and stored["a"]["rejected"][0]["class"] == "cat"
    assert forget_rejection(tmp_path, "a", "cat") is True
    assert forget_rejection(tmp_path, "a", "cat") is False
    assert "live" not in image_history(load_history(tmp_path)["a"], [Label("dog")])


def test_image_history_lists_a_stamp_per_label_and_nothing_for_an_empty_entry():
    entry = changed_entry({}, [], [Label("cat", bbox=BOX)], "t1")
    told = image_history(entry, [Label("cat", bbox=BOX), Label("dog", bbox=BOX, score=0.5)])
    assert told == {"stamps": [{"at": "t1", "by": "human"}, None]}
    assert image_history(None, []) is None and image_history({}, []) is None


def test_changing_the_class_of_an_image_takes_the_checked_mark_off():
    checked = changed_entry({}, [], [Label("cat")], "t1", checked=True)
    changed = changed_entry(checked, [Label("cat")], [Label("dog")], "t2")
    assert "checked_at" not in changed and changed["history"][0]["class"] == "cat"
    assert changed_entry(checked, [Label("cat")], [Label("dog")], "t2", checked=True)["checked_at"] == "t2"
    assert changed_entry(checked, [Label("cat")], [Label("cat")], "t2")["checked_at"] == "t1"


def test_a_renamed_class_keeps_the_stamps_history_and_rejections_of_its_labels():
    before = [Label("cat", bbox=BOX, source="confirmed"), Label("dog", bbox=BOX)]
    entry = changed_entry({}, [Label("cat", bbox=BOX, score=0.9)], before, "t1")
    entry["history"] = [{"class": "cat", "replaced_at": "t0"}]
    entry["rejected"] = [{"class": "cat", "at": "t0", "count": 1}]
    keys = [label_key(lb) for lb in before]
    after = [Label("kitten", bbox=BOX, source="confirmed"), Label("dog", bbox=BOX)]
    moved = moved_keys(keys, after)
    assert moved == {keys[0]: label_key(after[0])}
    renamed = renamed_entry(entry, moved, {"cat": "kitten"})
    assert image_history(renamed, after)["stamps"] == [
        {"at": "t1", "by": "confirmed", "via": "accept"},
        {"at": "t1", "by": "human"},
    ]
    assert renamed["history"][0]["class"] == "kitten" and renamed["rejected"][0]["class"] == "kitten"


def test_when_a_merge_makes_two_labels_one_the_label_that_kept_its_class_keeps_its_stamp():
    entry = {"stamps": {"k-dog": {"at": "t2", "by": "human"}, "k-cat": {"at": "t1", "by": "confirmed"}}}
    assert renamed_entry(entry, {"k-dog": "k-cat"}, {"dog": "cat"})["stamps"] == {
        "k-cat": {"at": "t1", "by": "confirmed"}
    }
    alone = {"stamps": {"k-dog": {"at": "t2", "by": "human"}}}
    assert renamed_entry(alone, {"k-dog": "k-cat"}, {"dog": "cat"})["stamps"] == {
        "k-cat": {"at": "t2", "by": "human"}
    }


def test_renames_on_disk_touch_nothing_in_a_project_without_history(tmp_path):
    record_renames(tmp_path, {"a": {"x": "y"}}, {"cat": "kitten"})
    assert not (tmp_path / "label_history.json").exists()
    record_changes(tmp_path, {"a": ([], [Label("cat")])})
    record_renames(tmp_path, {"a": {label_key(Label("cat")): label_key(Label("kitten"))}}, {"cat": "kitten"})
    assert image_history(load_history(tmp_path)["a"], [Label("kitten")])["stamps"][0]["by"] == "human"


def test_a_file_import_stamps_the_labels_it_changed_as_imported(tmp_path):
    record_changes(tmp_path, {"kept": ([], [Label("cat", bbox=BOX)])})
    kept_stamp = load_history(tmp_path)["kept"]["stamps"]
    record_import(
        tmp_path,
        {"kept": [Label("cat", bbox=BOX)], "gone": []},
        {"kept": [Label("cat", bbox=BOX)], "new": [Label("dog", bbox=BOX)]},
    )
    stored = load_history(tmp_path)
    assert stored["kept"]["stamps"] == kept_stamp and "gone" not in stored
    assert list(stored["new"]["stamps"].values())[0]["via"] == "import"


def test_a_label_a_tool_rounded_keeps_the_stamp_it_was_carried_from():
    made = changed_entry({}, [], [Label("cat", bbox=BOX)], "t1")
    rounded = Label("cat", bbox=[0.1, 0.1, 0.20000000000000004, 0.2])
    carried = {label_key(rounded): label_key(Label("cat", bbox=BOX))}
    entry = changed_entry(made, [Label("cat", bbox=BOX)], [rounded], "t2", via="import", carried=carried)
    assert entry["stamps"] == {label_key(rounded): {"at": "t1", "by": "human"}}


def test_forget_images_drops_the_entries_of_the_images(tmp_path):
    record_changes(tmp_path, {i: ([], [Label("cat", bbox=BOX)]) for i in ("a", "b")}, "correct")
    assert forget_images(tmp_path, ["a", "ghost"]) is True
    assert list(load_history(tmp_path)) == ["b"]
    assert forget_images(tmp_path, ["a"]) is False
