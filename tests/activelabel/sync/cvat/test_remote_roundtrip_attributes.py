"""Long file names and the attributes of shapes, tags and tracks against the strict fake CVAT."""

import unicodedata
from pathlib import Path

import pytest
from cvat_roundtrip_cases import (  # noqa: F401  (pytest fixtures)
    ATTRIBUTES,
    CAT_BOX,
    DOG_BOX,
    PART_A,
    PART_B,
    PART_C,
    SETTINGS,
    Env,
    H,
    W,
    attributed,
    cat_of,
    detection,
    first_push,
    label_specs,
    local,
    make_env,
    parted,
    plan,
    px,
    rel_box,
    retag,
    rings_px,
    set_attributes,
    set_local,
    shapes,
    sync,
    tracked_dog,
    values_of,
    video,
)

from activelabel.annotations import links
from activelabel.images.manifest import Manifest
from activelabel.labels.model import Label
from activelabel.labels.tasks import Task


# -- long and accented file names ------------------------------------------------------------------------
def test_images_with_long_accented_names_are_sent_and_found_again(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Names go to CVAT as UTF-8 and come back as they were (composed and decomposed accents)."""
    long_name = ("foto_ação_ñ_" + "ü_é_" * 20)[:100] + ".png"
    names = [long_name, unicodedata.normalize("NFD", "cão_ñ.png"), "plain.png"]
    labels = {0: [Label("cat", bbox=[0.1, 0.1, 0.3, 0.3])], 1: [], 2: []}
    env = make_env(tmp_path, monkeypatch, count=3, names=names, labels=labels)
    _, result = sync(env, create=True)
    assert result["tasks_created"] == 1 and result["images_new"] == 3
    assert set(links.get_link(env.dir, "cvat")["items"]) == set(env.ids)
    assert plan(env)["unchanged"] == 3


def test_the_first_push_creates_the_specs_of_each_class_and_writes_every_value(attributed: Env) -> None:
    env = attributed
    cat, dog = label_specs(env, "cat"), label_specs(env, "dog")
    assert list(cat) == ["color", "checked", "size"] and list(dog) == ["checked", "owner"]
    assert (cat["color"]["input_type"], cat["color"]["values"], cat["color"]["default_value"]) == (
        "select",
        ["red", "blue"],
        "red",
    )
    assert (cat["checked"]["input_type"], cat["checked"]["values"]) == ("checkbox", ["false"])
    assert (cat["size"]["input_type"], cat["size"]["values"], cat["size"]["default_value"]) == (
        "number",
        ["-1000000", "1000000", "0.001"],
        "1",
    )
    assert [dog["owner"]["mutable"], dog["owner"]["input_type"]] == [False, "text"]
    assert not env.server.calls("PATCH", "/api/projects")  # the labels were made with their specs
    (cat_shape,) = shapes(env, 0)
    (dog_shape,) = shapes(env, 1)
    assert values_of(env, cat_shape) == {"color": "blue", "checked": "false", "size": "2.5"}
    assert values_of(env, dog_shape) == {"checked": "false", "owner": "ana"}
    p = plan(env)
    assert (p["pull"], p["push"], p["conflicts"]) == (0, 0, [])  # what CVAT holds is what the project has


def test_defaults_filled_in_by_cvat_are_not_a_change(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    env = make_env(
        tmp_path, monkeypatch, labels={0: [rel_box("cat", *CAT_BOX)], 1: [rel_box("dog", *DOG_BOX)]}
    )
    set_attributes(env)
    first_push(env)
    assert values_of(env, shapes(env, 0)[0]) == {"color": "red", "checked": "false", "size": "1"}
    before = [r.body for r in env.server.requests if r.method in ("PUT", "PATCH")]
    p, _ = sync(env)
    assert (p["pull"], p["push"], p["add"], p["conflicts"]) == (0, 0, 0, [])
    assert cat_of(env).attributes is None  # the defaults CVAT filled in are dropped by the project
    assert [r.body for r in env.server.requests if r.method in ("PUT", "PATCH")] == before


def test_a_value_changed_in_cvat_is_a_remote_change(attributed: Env) -> None:
    env, srv = attributed, attributed.server
    (shape,) = shapes(env, 0)
    srv.edit_attribute(env.tid, shape["id"], "color", "red")  # back to the default
    srv.edit_attribute(env.tid, shape["id"], "checked", "true")
    srv.edit_attribute(env.tid, shape["id"], "size", "3")
    p, _ = sync(env)
    assert (p["pull"], p["push"], p["conflicts"]) == (1, 0, [])
    assert cat_of(env).attributes == {"checked": True, "size": 3.0}  # the default colour is not stored
    again = plan(env)
    assert (again["pull"], again["push"], again["conflicts"]) == (0, 0, [])


def test_a_local_value_is_pushed_as_an_update_of_the_same_shape(attributed: Env) -> None:
    env = attributed
    (shape,) = shapes(env, 0)
    set_local(env, 0, [Label("cat", bbox=px(*CAT_BOX), attributes={"color": "red", "checked": True})])
    p, _ = sync(env)
    assert (p["push"], p["pull"]) == (1, 0)
    (patch,) = env.server.calls("PATCH", f"/api/tasks/{env.tid}/annotations")
    assert patch.params["action"] == "update"
    assert [s["id"] for s in patch.body["shapes"]] == [shape["id"]]
    (now,) = shapes(env, 0)
    assert now["id"] == shape["id"] and now["points"] == shape["points"]
    assert values_of(env, now) == {"color": "red", "checked": "true", "size": "1"}
    assert plan(env)["push"] == 0


def test_a_value_changed_on_both_sides_is_a_conflict(attributed: Env) -> None:
    env = attributed
    (shape,) = shapes(env, 0)
    env.server.edit_attribute(env.tid, shape["id"], "color", "red")
    set_local(env, 0, [Label("cat", bbox=px(*CAT_BOX), attributes={"checked": True})])
    assert plan(env)["conflicts"]


def test_a_cvat_project_without_the_specs_gets_each_missing_one_once(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    env = make_env(
        tmp_path, monkeypatch, labels={0: [rel_box("cat", *CAT_BOX)], 1: [rel_box("dog", *DOG_BOX)]}
    )
    first_push(env)
    (old,) = shapes(env, 0)
    set_attributes(env)
    set_local(env, 0, [Label("cat", bbox=px(*CAT_BOX), attributes={"color": "blue"})])
    p, _ = sync(env)
    assert p["push"] == 1
    (patch,) = env.server.calls("PATCH", f"/api/projects/{env.pid}")
    cat = env.label_id("cat")
    assert [(x["id"], x["name"], [a["name"] for a in x["attributes"]]) for x in patch.body["labels"]] == [
        (cat, "cat", ["color", "checked", "size"])  # only the label that is written; dog is not touched
    ]
    assert label_specs(env, "dog") == {}
    (now,) = shapes(env, 0)
    assert now["id"] == old["id"] and values_of(env, now) == {
        "color": "blue",
        "checked": "false",
        "size": "1",
    }
    set_local(env, 1, [Label("dog", bbox=px(*DOG_BOX), attributes={"owner": "ana"})])
    sync(env)
    assert len(env.server.calls("PATCH", f"/api/projects/{env.pid}")) == 2  # dog now; cat has them all
    set_local(env, 0, [Label("cat", bbox=px(*CAT_BOX), attributes={"color": "red"})])
    sync(env)
    assert len(env.server.calls("PATCH", f"/api/projects/{env.pid}")) == 2


def test_an_existing_spec_is_reused_whatever_its_case_and_never_changed(attributed: Env) -> None:
    env, srv = attributed, attributed.server
    spec = srv.add_attribute(env.label_id("dog"), "Size")  # a text attribute someone added to dog
    both = [{**a, "classes": ["cat", "dog"]} if a["name"] == "size" else a for a in ATTRIBUTES]
    set_attributes(env, both)
    set_local(env, 1, [Label("dog", bbox=px(*DOG_BOX), attributes={"size": 4.5})])
    sync(env)
    assert list(label_specs(env, "dog")) == ["checked", "owner", "Size"]  # nothing was added for `size`
    assert not env.server.calls("PATCH", "/api/projects")
    assert label_specs(env, "dog")["Size"]["input_type"] == "text"
    (shape,) = shapes(env, 1)
    assert {"spec_id": spec, "value": "4.5"} in shape["attributes"]


def test_attributes_the_project_does_not_know_are_kept_on_an_edited_shape(attributed: Env) -> None:
    env, srv = attributed, attributed.server
    note = srv.add_attribute(env.label_id("cat"), "note")  # CVAT only
    (shape,) = shapes(env, 0)
    srv.edit_shape(env.tid, shape["id"], attributes=[*shape["attributes"], {"spec_id": note, "value": "ok"}])
    sync(env)  # the note is not read: nothing changes
    set_local(env, 0, [Label("cat", bbox=px(*CAT_BOX), attributes={"color": "red"})])
    sync(env)
    (now,) = shapes(env, 0)
    assert values_of(env, now) == {"color": "red", "checked": "false", "size": "1", "note": "ok"}


def test_a_project_without_attributes_is_synced_as_before(detection: Env) -> None:
    env = detection
    before = {s["id"]: s for s in shapes(env)}
    set_local(env, 0, [rel_box("cat", 25, 22, 85, 62), local(env, 0)[1]])
    p, _ = sync(env)
    assert p["push"] == 1
    assert not env.server.calls("PATCH", "/api/projects")
    assert all(s["attributes"] == [] for s in shapes(env))
    moved = [s for s in shapes(env, 0) if s["points"] == pytest.approx([25, 22, 85, 62])]
    assert len(moved) == 1 and moved[0]["id"] in before


def test_a_value_the_label_has_for_no_attribute_of_its_class_is_not_sent(attributed: Env) -> None:
    env = attributed
    set_local(
        env, 0, [Label("cat", bbox=px(*CAT_BOX), attributes={"owner": "x", "color": "blue", "size": 2.5})]
    )
    p, _ = sync(env)
    assert p["push"] == 1  # the label changed here; CVAT has no attribute `owner` for a cat to write it in
    assert values_of(env, shapes(env, 0)[0]) == {"color": "blue", "checked": "false", "size": "2.5"}


def test_classification_tags_carry_the_values(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    env = make_env(
        tmp_path,
        monkeypatch,
        Task.CLASSIFICATION,
        labels={0: [Label("cat", attributes={"checked": True})], 1: [Label("dog")]},
    )
    set_attributes(env, [{"name": "checked", "type": "bool"}])
    first_push(env)
    tags = {t["frame"]: t for t in env.server.annotations(env.tid)["tags"]}
    assert values_of(env, tags[0]) == {"checked": "true"} and values_of(env, tags[1]) == {"checked": "false"}
    p, _ = sync(env)
    assert (p["pull"], p["push"]) == (0, 0)
    set_local(env, 1, [Label("dog", attributes={"checked": True})])
    sync(env)
    (patch,) = env.server.calls("PATCH", f"/api/tasks/{env.tid}/annotations")
    assert patch.params["action"] == "update" and [t["id"] for t in patch.body["tags"]] == [tags[1]["id"]]
    spec = env.server.spec_id(env.label_id("cat"), "checked")
    first = next(t for t in env.server.anns[env.tid]["tags"] if t["frame"] == 0)
    first["attributes"] = [{"spec_id": spec, "value": "false"}]  # a person unticks it in CVAT
    p2, _ = sync(env)
    assert p2["pull"] == 1 and (local(env, 0)[0].attributes or {}) == {}


def test_added_images_are_written_with_their_values(attributed: Env, tmp_path: Path) -> None:
    env = attributed
    record = next(r for r in Manifest(env.dir).all() if r.id == env.ids[0])
    label = Label("cat", bbox=px(*CAT_BOX), attributes={"color": "blue"})
    keys = env.remote.add(SETTINGS, env.rid, env.project, [(record, tmp_path / "src" / "img0.png", [label])])
    task_id = int(keys[record.id].partition(":")[0])
    (added,) = env.server.annotations(task_id)["shapes"]
    assert values_of(env, added) == {"color": "blue", "checked": "false", "size": "1"}


# -- attributes of tracks -------------------------------------------------------------------------------
def test_immutable_values_go_to_the_track_and_mutable_ones_to_the_keyframes(video: Env) -> None:
    env, srv = video, video.server
    set_attributes(
        env,
        [
            {"name": "color", "type": "choice", "options": ["red", "blue"], "classes": ["cat"]},
            {"name": "plate", "type": "text", "classes": ["cat"], "mutable": False},
        ],
    )
    sync(env)
    retag(env, 1, {"color": "blue", "plate": "A1"})
    p, _ = sync(env)
    assert p["push"] == 1
    (track,) = srv.annotations(env.tid)["tracks"]
    assert values_of(env, track) == {"plate": "A1"}  # immutable: the whole track
    frames = {s["frame"]: s for s in track["shapes"]}
    assert values_of(env, frames[1], track["label_id"]) == {
        "color": "blue"
    }  # mutable: the keyframe of that frame
    assert [s["attributes"] for f, s in frames.items() if f in (0, 3)] == [[], []]
    # the sync takes over what CVAT holds for the other frames of the track: the plate everywhere, blue where
    # frame 1's keyframe holds it
    assert [cat_of(env, i).attributes for i in range(4)] == [
        {"plate": "A1"},
        {"color": "blue", "plate": "A1"},
        {"color": "blue", "plate": "A1"},
        {"plate": "A1"},
    ]
    after = plan(env)
    assert (after["pull"], after["push"]) == (0, 0)


def test_a_mutable_value_changed_in_cvat_on_a_keyframe_is_read_on_the_frames_it_holds(video: Env) -> None:
    env, srv = video, video.server
    set_attributes(env, [{"name": "color", "type": "choice", "options": ["red", "blue"], "classes": ["cat"]}])
    sync(env)
    retag(env, 0, {"color": "blue"})
    sync(
        env
    )  # the specs are made and frame 0 is blue; frames 1 and 2 hold that keyframe: they come back blue
    assert [(cat_of(env, i).attributes or {}).get("color") for i in range(3)] == ["blue"] * 3
    assert cat_of(env, 3).attributes is None
    (track,) = srv.annotations(env.tid)["tracks"]
    srv.edit_track_attribute(env.tid, track["id"], "color", "blue", frame=3)
    p, _ = sync(env)
    assert (p["pull"], p["push"]) == (1, 0)
    assert cat_of(env, 3).attributes == {"color": "blue"}


def test_a_tracked_object_of_two_parts_is_one_object_per_frame(parted: Env) -> None:
    env = parted
    head = min(tr["id"] for tr in env.server.annotations(env.tid)["tracks"])
    for i in range(4):
        (dog,) = local(env, i)
        assert dog.track == head and rings_px(dog) == [pytest.approx(PART_A), pytest.approx(PART_B)]
    assert [local(env, i) for i in (4, 5)] == [[], []]
    p = plan(env)
    assert (p["pull"], p["push"]) == (0, 0)


def test_a_part_edited_here_goes_into_its_own_track(parted: Env) -> None:
    env, srv = parted, parted.server
    (dog,) = local(env, 1)
    moved = [*PART_B[:4], 150.0, 80.0]
    dog.polygons = [dog.polygons[0], [[moved[n] / W, moved[n + 1] / H] for n in range(0, 6, 2)]]
    dog.bbox = px(20, 10, 180, 80)
    set_local(env, 1, [dog])
    p, _ = sync(env)
    assert p["push"] == 1
    ann = srv.annotations(env.tid)
    assert ann["shapes"] == [] and len(ann["tracks"]) == 2
    a, b = sorted(ann["tracks"], key=lambda tr: tr["id"])
    assert [s["frame"] for s in a["shapes"]] == [0, 4]  # the part that did not change: untouched
    assert {s["frame"]: s["points"] for s in b["shapes"]}[1] == pytest.approx(moved)
    (back,) = local(env, 1)
    assert back.track == a["id"] and rings_px(back)[1] == pytest.approx(moved)
    assert plan(env)["push"] == 0


def test_a_part_edited_in_cvat_comes_back_in_the_object(parted: Env) -> None:
    env, srv = parted, parted.server
    b = max(srv.annotations(env.tid)["tracks"], key=lambda tr: tr["id"])
    srv.edit_track(env.tid, b["id"], 2, points=PART_C)
    p, _ = sync(env)
    assert (p["pull"], p["push"]) == (2, 0)  # frames 2 and 3 (held from the keyframe)
    for i in (2, 3):
        (dog,) = local(env, i)
        assert rings_px(dog) == [pytest.approx(PART_A), pytest.approx(PART_C)]
    assert len(local(env, 1)) == 1 and rings_px(local(env, 1)[0])[1] == pytest.approx(PART_B)


def test_a_part_added_or_removed_here_adds_or_hides_a_track_of_the_group(parted: Env) -> None:
    env, srv = parted, parted.server
    (dog,) = local(env, 2)
    dog.polygons = [*(dog.polygons or []), [[PART_C[n] / W, PART_C[n + 1] / H] for n in range(0, 6, 2)]]
    dog.bbox = px(20, 10, 180, 90)
    set_local(env, 2, [dog])
    (one,) = local(env, 3)
    one.polygons, one.bbox = (one.polygons or [])[:1], px(20, 10, 60, 40)
    set_local(env, 3, [one])
    sync(env)
    ann = srv.annotations(env.tid)
    assert ann["shapes"] == [] and {tr["group"] for tr in ann["tracks"]} == {3}
    a, b, c = sorted(ann["tracks"], key=lambda tr: tr["id"])
    assert [(s["frame"], s["outside"]) for s in c["shapes"]] == [(2, False), (3, True)]
    assert {s["frame"]: s["outside"] for s in b["shapes"]}[3] is True
    assert [len(local(env, i)[0].polygons or []) for i in range(4)] == [2, 2, 3, 1]
    assert {local(env, i)[0].track for i in range(4)} == {a["id"]}
    p = plan(env)
    assert (p["pull"], p["push"]) == (0, 0)


def test_a_second_part_of_a_lone_track_starts_a_group(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A tracked polygon that gets a second part here: both tracks share a fresh group (#649)."""
    env = tracked_dog(tmp_path, monkeypatch, [PART_A], 0)
    srv = env.server
    (lone,) = local(env, 1)
    lone.polygons = [*(lone.polygons or []), [[PART_B[n] / W, PART_B[n + 1] / H] for n in range(0, 6, 2)]]
    set_local(env, 1, [lone])
    sync(env)
    first, second = sorted(srv.annotations(env.tid)["tracks"], key=lambda tr: tr["id"])
    assert first["group"] == second["group"] > 0
    assert [(s["frame"], s["outside"]) for s in second["shapes"]] == [(1, False), (2, True)]
    (back,) = local(env, 1)
    assert back.track == first["id"] and len(back.polygons or []) == 2
