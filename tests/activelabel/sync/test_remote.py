from activelabel.images.manifest import ImageRecord
from activelabel.labels.model import Label
from activelabel.sync.remote import RemoteInfo, RemoteItem, RemoteJob, match_by_name


def test_remote_records_have_sensible_defaults():
    assert RemoteInfo("1", "P", "http://x/1").images == 0
    item = RemoteItem("7:0", "a.png", 10, 10)
    assert item.labels == [] and item.key.partition(":")[0] == "7"
    item.labels.append(Label("cat"))
    assert RemoteItem("7:1", "b.png", 10, 10).labels == []  # no list shared between items
    job = RemoteJob("701", 1, 0, 9)
    assert (job.state, job.stage, job.assignee) == ("", "", "")


def record(image_id, name):
    return ImageRecord(image_id, name, f"images/{image_id}.png", 64, 48, 1, "t")


def test_match_by_name_exact_then_base_name():
    records = [record("a", "x/one.png"), record("b", "two.png"), record("c", "three.png")]
    items = [
        RemoteItem("1", "x/one.png", 1, 1),
        RemoteItem("2", "sub/TWO.png", 1, 1),
        RemoteItem("3", "other.png", 1, 1),
    ]
    pairs = match_by_name(records, items)
    assert {i: it.key for i, it in pairs.items()} == {"a": "1", "b": "2"}


def test_match_by_name_ambiguous_base_name_is_left_out():
    records = [record("a", "x/one.png"), record("b", "y/one.png")]
    assert match_by_name(records, [RemoteItem("1", "z/one.png", 1, 1)]) == {}


def test_match_by_name_accepts_the_stored_file_name():
    record = ImageRecord("6875cde5e28f5618", "000002.jpg", "images/6875cde5e28f5618.jpg", 10, 10, 1, "t")
    item = RemoteItem("1:0", "6875cde5e28f5618.jpg", 10, 10)
    assert match_by_name([record], [item]) == {"6875cde5e28f5618": item}


def test_match_by_name_duplicate_names_are_not_collapsed():
    twin_a, twin_b, other = record("a", "same.png"), record("b", "same.png"), record("c", "other.png")
    items = [RemoteItem("1", "same.png", 1, 1), RemoteItem("2", "other.png", 1, 1)]
    assert {i: it.key for i, it in match_by_name([twin_a, twin_b, other], items).items()} == {"c": "2"}
    # two items with one name and one image: nobody is paired by guessing
    twins = [RemoteItem("1", "same.png", 1, 1), RemoteItem("2", "same.png", 1, 1)]
    assert match_by_name([record("a", "same.png")], twins) == {}
    # a name that is unique on both sides is still paired
    assert {i: it.key for i, it in match_by_name([record("a", "same.png")], twins[:1]).items()} == {"a": "1"}
