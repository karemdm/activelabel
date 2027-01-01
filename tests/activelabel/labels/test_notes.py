from activelabel.labels.notes import (
    TEXT_MAX,
    add_note,
    forget_images,
    image_notes,
    note_text,
    notes_path,
    open_notes,
    resolve_note,
)


def test_a_note_is_open_until_resolved_and_can_be_opened_again(tmp_path):
    first = add_note(tmp_path, "a", "  check\nthe class ")
    assert first["text"] == "check the class" and first["resolved"] is None and first["author"] == "you"
    second = add_note(tmp_path, "b", "blurry")
    assert second["id"] == first["id"] + 1
    assert add_note(tmp_path, "a", "   ") is None, "an empty text writes nothing"
    assert [n["id"] for n in image_notes(tmp_path, "a")] == [first["id"]]
    assert [n["image"] for n in open_notes(tmp_path, ["a", "b"])] == ["a", "b"]
    assert open_notes(tmp_path, ["a"]) == [first], "only the images that count"
    done = resolve_note(tmp_path, first["id"], True)
    assert done["resolved"] is not None
    assert open_notes(tmp_path, ["a", "b"]) == [second]
    assert resolve_note(tmp_path, first["id"], False)["resolved"] is None
    assert resolve_note(tmp_path, 99, True) is None
    assert notes_path(tmp_path).exists()
    assert len(note_text("x" * (TEXT_MAX + 9))) == TEXT_MAX


def test_forget_images_drops_their_notes_and_never_gives_an_id_again(tmp_path):
    add_note(tmp_path, "a", "one")
    kept = add_note(tmp_path, "b", "two")
    assert forget_images(tmp_path, ["a"]) is True
    assert (image_notes(tmp_path, "a"), image_notes(tmp_path, "b")) == ([], [kept])
    assert forget_images(tmp_path, ["a"]) is False
    assert add_note(tmp_path, "a", "three")["id"] == 3
