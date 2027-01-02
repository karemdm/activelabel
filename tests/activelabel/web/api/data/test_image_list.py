"""Tests of the image list endpoint (``activelabel.web.api.data.image_list``)."""

from functools import partial

import numpy as np
import pytest
from api_client import make_client, upload
from sample_images import make_image

from activelabel.curation.uniqueness import scores as uniqueness
from activelabel.images import similarity_index as similarity
from activelabel.images.curation_record import save_duplicate_of
from activelabel.labels.model import AnnotationSet, Label, save_annotations
from activelabel.labels.tasks import Task
from activelabel.web.core.api_common import OFFSET_MAX


def setup_project(tmp_path, task="detection"):
    client, state = make_client(tmp_path)
    extra = {"classes": ["person"], "keypoint_names": ["nose"]} if task == "keypoints" else {}
    client.post("/api/projects", json={"name": "P", "task": task, **extra})
    paths = [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(2)]
    assert upload(client, 1, paths).json()["added"] == 2
    return client, state


def _ids_in_order(client, url, query):
    """The ids of the images the list gives for ``query``, in order."""
    return [i["id"] for i in client.get(f"{url}?{query}").json()["items"]]


def test_images_sort_and_filter_by_uniqueness(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "classification", "classes": ["a"]})
    paths = [make_image(tmp_path / "src" / f"{k}.png", seed=k, fmt="PNG") for k in range(4)]
    assert upload(client, 1, paths).status_code == 200
    ids = [r.id for r in state.manifest(1).active()]
    url = "/api/projects/1/images"
    assert "uniqueness" not in client.get(url).json()["items"][0]
    scores = {ids[0]: 0.9, ids[1]: 0.1, ids[2]: 0.5}  # the fourth image has no score
    uniqueness.UniquenessStore(state.store.dir(1)).update(status="done", scores=scores)

    order = partial(_ids_in_order, client, url)
    assert order("sort=uniqueness_desc") == [ids[0], ids[2], ids[1], ids[3]]
    assert order("sort=uniqueness_asc") == [ids[1], ids[2], ids[0], ids[3]]
    below = client.get(f"{url}?unique_below=0.6&sort=uniqueness_asc").json()
    assert below["total"] == 2 and [i["id"] for i in below["items"]] == [ids[1], ids[2]]
    assert below["items"][0]["uniqueness"] == 0.1
    assert client.get(f"{url}?sort=nope").status_code == 422
    assert client.get(f"{url}?unique_below=2").status_code == 422


def test_images_filter_by_group_of_the_map(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "classification", "classes": ["a"]})
    paths = [make_image(tmp_path / "src" / f"{k}.png", seed=k, fmt="PNG") for k in range(4)]
    assert upload(client, 1, paths).status_code == 200
    ids = [r.id for r in state.manifest(1).active()]
    url = "/api/projects/1/images"
    assert client.get(f"{url}?group=-1").json()["total"] == 0  # no map yet
    points = {"ids": ids[:3], "xy": [[0, 0]] * 3, "group": [0, -1, -1]}
    similarity.SimilarityStore(state.store.dir(1)).update(points=points)
    assert [i["id"] for i in client.get(f"{url}?group=-1").json()["items"]] == ids[1:3]
    assert [i["id"] for i in client.get(f"{url}?group=0").json()["items"]] == [ids[0]]
    assert client.get(f"{url}?group=-2").status_code == 422


def test_the_scope_facet_counts_what_the_gallery_shows_for_each_scope(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "classification", "classes": ["a"]})
    paths = [make_image(tmp_path / "src" / f"{k}.png", seed=k, fmt="PNG") for k in range(5)]
    assert upload(client, 1, paths).status_code == 200
    ids = [r.id for r in state.manifest(1).active()]
    points = {"ids": ids, "xy": [[0, 0]] * 5, "group": [0, 0, 1, -1, -1]}
    similarity.SimilarityStore(state.store.dir(1)).update(points=points)
    url = "/api/projects/1/images"
    assert client.post(f"{url}/exclude", json={"ids": [ids[0], ids[3]], "reason": ""}).status_code == 200
    scope = client.get(url, params={"facets": 1}).json()["facets"]["scope"]
    assert scope == {
        "all": 3,
        "cluster:0": 1,
        "cluster:1": 1,
        "none": 1,
    }  # the excluded images are not counted
    for key, count in scope.items():
        group = {"all": None, "none": -1}.get(key, key.removeprefix("cluster:"))
        params = {} if group is None else {"group": group}
        assert client.get(url, params=params).json()["total"] == count  # what the gallery shows for it
    one = client.get(url, params={"facets": 1, "group": 0}).json()
    assert (
        one["total"] == 1 and one["facets"]["scope"] == scope
    )  # the scope in use does not narrow its own list


def test_the_scope_facet_follows_the_other_filters_and_is_empty_without_a_map(tmp_path):
    client, (a, b, c, d) = _filtered_project(tmp_path)
    url = "/api/projects/1/images"
    assert client.get(url, params={"facets": 1}).json()["facets"]["scope"] == {}
    points = {"ids": [a, b, c, d], "xy": [[0, 0]] * 4, "group": [0, 0, 1, 1]}
    similarity.SimilarityStore(client.app.state.activelabel.store.dir(1)).update(points=points)
    found = client.get(url, params={"facets": 1, "classes": "cat"}).json()["facets"]["scope"]
    assert found == {"all": 2, "cluster:0": 2, "cluster:1": 0, "none": 0}


def test_the_images_most_similar_to_one_come_nearest_first(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection", "classes": ["cat"]})
    paths = [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(4)]
    upload(client, 1, paths)
    ids = [item["id"] for item in client.get("/api/projects/1/images").json()["items"]]
    no_map = client.get(f"/api/projects/1/images?similar_to={ids[0]}")
    assert no_map.status_code == 409 and no_map.json()["code"] == "similarity_map_needed"
    vectors = np.array([[1.0, 0.0], [0.0, 1.0], [0.95, 0.05], [0.6, 0.6]])
    similarity.SimilarityStore(state.store.dir(1)).save_vectors(ids, vectors, "test")
    page = client.get(f"/api/projects/1/images?similar_to={ids[0]}&similar_count=2").json()
    assert [i["id"] for i in page["items"]] == [ids[0], ids[2], ids[3]]  # the image itself, then the nearest
    assert page["total"] == 3 and page["items"][0]["distance"] == 0.0 and page["items"][1]["distance"] > 0
    client.post("/api/projects/1/images/exclude", json={"ids": [ids[2]], "reason": "x"})
    active = client.get(f"/api/projects/1/images?similar_to={ids[0]}&similar_count=2").json()
    assert ids[2] not in [i["id"] for i in active["items"]]  # the status filter still applies
    gone = client.get("/api/projects/1/images?similar_to=nothere")
    assert gone.status_code == 404 and gone.json()["code"] == "image_not_on_map"


def test_each_listed_image_names_its_task(tmp_path):
    client, _ = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "classification"})
    first = [make_image(tmp_path / "a" / f"{k}.png", seed=k, fmt="PNG") for k in range(2)]
    second = [make_image(tmp_path / "b" / f"{k}.png", seed=k + 10, fmt="PNG") for k in range(1)]
    assert upload(client, 1, first).status_code == 200
    assert upload(client, 1, second).status_code == 200
    items = client.get("/api/projects/1/images").json()["items"]
    tasks = {t["id"]: t["name"] for t in client.get("/api/projects/1/tasks").json()["tasks"]}
    assert len(items) == 3 and len(tasks) == 2
    assert all(i["task"] == {"id": i["task"]["id"], "name": tasks[i["task"]["id"]]} for i in items)
    assert {i["task"]["id"] for i in items} == set(tasks)


def test_issue_any_lists_every_flagged_image_whatever_the_count(tmp_path):
    client, state = setup_project(tmp_path)
    first = state.manifest(1).all()[0]
    state.manifest(1).update({first.id: {"issues": ["blurry", "dark"]}})
    page = client.get("/api/projects/1/images", params={"issue": "any"}).json()
    assert [item["id"] for item in page["items"]] == [first.id]
    assert page["total"] == 1


def test_flagged_keeps_the_images_flagged_for_review_and_the_facets_count_them(tmp_path):
    """#4078: the filter of the gallery for the images flagged in the annotator, and its count."""
    client, state = setup_project(tmp_path)
    first = state.manifest(1).all()[0]
    facets = client.get("/api/projects/1/images", params={"facets": True}).json()["facets"]
    assert facets["flagged"] == {"any": 0}
    client.post("/api/projects/1/flags/add", json={"ids": [first.id], "note": "edge"})
    page = client.get("/api/projects/1/images", params={"flagged": True, "facets": True}).json()
    assert [item["id"] for item in page["items"]] == [first.id]
    assert page["total"] == 1 and page["facets"]["flagged"] == {"any": 1}
    unfiltered = client.get("/api/projects/1/images", params={"facets": True}).json()
    assert unfiltered["facets"]["flagged"] == {"any": 1}
    client.post("/api/projects/1/flags/remove", json={"ids": [first.id]})
    assert client.get("/api/projects/1/images", params={"flagged": True}).json()["total"] == 0


def test_the_exact_duplicate_filter_keeps_the_copies_of_the_kept_image(tmp_path):
    """#1735: the "Exact duplicates" tile has its own filter, a part of the near duplicates."""
    client, state = setup_project(tmp_path)
    first, second = (r.id for r in state.manifest(1).all())
    state.manifest(1).update(
        {first: {"phash": "0" * 16}, second: {"phash": "0" * 16, "issues": ["near_duplicate"]}}
    )
    save_duplicate_of(state.store.dir(1), {second: first})
    page = client.get("/api/projects/1/images", params={"issue": "exact_duplicate"}).json()
    assert [item["id"] for item in page["items"]] == [second]
    state.manifest(1).update({second: {"phash": "f" * 16}})
    assert client.get("/api/projects/1/images", params={"issue": "exact_duplicate"}).json()["total"] == 0
    overview = client.get("/api/projects/1/curation").json()
    assert overview["counts"]["exact_duplicates"] == 0 and "issue_ids" not in overview


def test_several_issues_keep_the_images_with_any_of_them(tmp_path):
    """#865: the dark-or-bright tile asks for two flags at once."""
    client, state = setup_project(tmp_path)
    first, second = (r.id for r in state.manifest(1).all())
    state.manifest(1).update({first: {"issues": ["dark"]}, second: {"issues": ["bright"]}})
    both = client.get("/api/projects/1/images", params={"issue": "dark,bright"}).json()
    assert sorted(item["id"] for item in both["items"]) == sorted([first, second])
    assert client.get("/api/projects/1/images", params={"issue": "dark,blurry"}).json()["total"] == 1


def test_ids_only_answers_every_id_of_the_filter_at_once(tmp_path):
    """#855: "Select all" of a filter asks the ids once, with no page and no item details."""
    client, state = setup_project(tmp_path)
    first, second = (r.id for r in state.manifest(1).all())
    state.manifest(1).update({second: {"issues": ["dark"]}})
    every = client.get("/api/projects/1/images", params={"ids_only": True, "limit": 1, "sort": "name"}).json()
    assert every == {"total": 2, "ids": [r.id for r in sorted(state.manifest(1).all(), key=lambda r: r.name)]}
    dark = client.get("/api/projects/1/images", params={"ids_only": True, "issue": "dark"}).json()
    assert dark == {"total": 1, "ids": [second]}
    client.post("/api/projects/1/images/exclude", json={"ids": [first], "reason": "blurry"})
    excluded = client.get("/api/projects/1/images", params={"ids_only": True, "status": "excluded"}).json()
    assert excluded["ids"] == [first]


def test_a_classification_image_item_names_its_classes(tmp_path):
    client, state = setup_project(tmp_path, task="classification")
    first, second = (r.id for r in state.manifest(1).all())
    labels = {first: [Label("cat"), Label("dog")], second: []}
    save_annotations(state.store.dir(1), AnnotationSet(Task.CLASSIFICATION, ["cat", "dog"], labels, {}))
    items = {i["id"]: i for i in client.get("/api/projects/1/images").json()["items"]}
    assert items[first]["classes"] == ["cat", "dog"]
    assert items[second]["classes"] == []


def test_a_classification_item_counts_only_confirmed_classes_not_predictions(tmp_path):
    client, state = setup_project(tmp_path, task="classification")
    first, second = (r.id for r in state.manifest(1).all())
    labels = {
        first: [Label("cat", score=0.9, model="m1")],
        second: [Label("dog", score=0.8, model="m1"), Label("cat")],
    }
    save_annotations(state.store.dir(1), AnnotationSet(Task.CLASSIFICATION, ["cat", "dog"], labels, {}))
    items = {i["id"]: i for i in client.get("/api/projects/1/images").json()["items"]}
    assert items[first]["classes"] == []  # only a model's guess
    assert items[second]["classes"] == ["cat"]


@pytest.mark.parametrize(
    ("task", "shape"),
    [
        (Task.DETECTION, {"bbox": [0.1, 0.1, 0.2, 0.2]}),
        (Task.SEGMENTATION, {"polygons": [[[0.1, 0.1], [0.4, 0.1], [0.4, 0.4]]]}),
        (Task.KEYPOINTS, {"bbox": [0.1, 0.1, 0.2, 0.2], "keypoints": [[0.2, 0.2, 2]]}),
    ],
)
def test_an_object_image_item_names_the_classes_of_its_confirmed_labels(tmp_path, task, shape):
    """#1622: the annotator reads ``classes`` to tell annotated images, so every object type gives it."""
    client, state = setup_project(tmp_path, task=task.value)
    first, second = (r.id for r in state.manifest(1).all())
    labels = {first: [Label("cat", **shape), Label("dog", score=0.7, model="m1", **shape)], second: []}
    save_annotations(state.store.dir(1), AnnotationSet(task, ["cat", "dog"], labels, {}))
    items = {i["id"]: i for i in client.get("/api/projects/1/images").json()["items"]}
    assert items[first]["classes"] == ["cat"]  # the model's guess waits for review
    assert items[second]["classes"] == []


def _filtered_project(tmp_path):
    """Four detection images: a cat (tiny), a cat and a dog (large), a dog (large), nothing."""
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection", "classes": ["cat", "dog", "bird"]})
    paths = [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(4)]
    assert upload(client, 1, paths).json()["added"] == 4
    a, b, c, d = (r.id for r in state.manifest(1).all())
    labels = {
        a: [Label("cat", bbox=[0, 0, 0.05, 0.05])],
        b: [Label("cat", bbox=[0, 0, 0.6, 0.6]), Label("dog", bbox=[0, 0, 0.7, 0.7])],
        c: [Label("dog", bbox=[0, 0, 0.8, 0.8])],
    }
    save_annotations(state.store.dir(1), AnnotationSet(Task.DETECTION, ["cat", "dog", "bird"], labels, {}))
    return client, (a, b, c, d)


def _ids(client, **params):
    return {i["id"] for i in client.get("/api/projects/1/images", params=params).json()["items"]}


def test_the_image_list_filters_by_annotation_class_objects_and_size(tmp_path):
    client, (a, b, c, d) = _filtered_project(tmp_path)
    assert _ids(client, annotated="yes") == {a, b, c} and _ids(client, annotated="no") == {d}
    assert _ids(client, classes="dog") == {b, c}
    assert _ids(client, classes="cat,dog") == {a, b, c}  # OR inside a group
    assert _ids(client, objects_min=2) == {b}
    assert _ids(client, objects_max=0) == set()  # d is not annotated (#1680)
    assert _ids(client, objects_min=1, objects_max=1) == {a, c}
    assert _ids(client, size="tiny") == {a} and _ids(client, size="tiny,large") == {a, b, c}
    assert _ids(client, classes="cat", size="large") == {b}  # AND between groups
    assert _ids(client) == {a, b, c, d}  # no new parameter: as before
    answer = client.get("/api/projects/1/images", params={"classes": "cat"}).json()
    assert answer["total"] == 2 and "facets" not in answer


def test_the_facets_match_a_direct_count(tmp_path):
    client, _ = _filtered_project(tmp_path)
    url = "/api/projects/1/images"
    found = client.get(url, params={"classes": "cat", "facets": 1}).json()["facets"]
    assert found["classes"] == {"cat": 2, "dog": 2, "bird": 0}
    for name, count in found["classes"].items():
        assert client.get(url, params={"classes": name}).json()["total"] == count
    for key, count in found["size"].items():  # among the images with a cat
        assert client.get(url, params={"classes": "cat", "size": key}).json()["total"] == count
    assert found["annotated"] == {"yes": 2, "progress": 0, "no": 0, "pre": 0}


def test_the_issue_facet_counts_the_flagged_images_among_those_the_label_filters_keep(tmp_path):
    client, (a, b, c, d) = _filtered_project(tmp_path)
    url = "/api/projects/1/images"
    assert client.get(url, params={"facets": 1}).json()["facets"]["issue"] == {"any": 0}  # no Curation yet
    client.app.state.activelabel.manifest(1).update({a: {"issues": ["blurry"]}, d: {"issues": ["dark"]}})
    assert client.get(url, params={"facets": 1}).json()["facets"]["issue"] == {"any": 2}
    assert client.get(url, params={"facets": 1, "issue": "any"}).json()["facets"]["issue"] == {"any": 2}
    assert client.get(url, params={"facets": 1, "annotated": "no"}).json()["facets"]["issue"] == {"any": 1}
    assert client.get(url, params={"facets": 1, "classes": "bird"}).json()["facets"]["issue"] == {"any": 0}


def _order(client, sort, field="id"):
    return [i[field] for i in client.get("/api/projects/1/images", params={"sort": sort}).json()["items"]]


def test_the_image_list_sorts_by_name_added_and_objects(tmp_path):
    client, (a, b, c, d) = _filtered_project(tmp_path)
    by_objects = _order(client, "objects")
    assert by_objects[0] == b and by_objects[-1] == d
    names = _order(client, "name", "name")
    assert names == sorted(names, key=str.casefold)
    assert set(_order(client, "added")) == {a, b, c, d}


def test_a_bad_image_filter_is_a_coded_400(tmp_path):
    client, _ = _filtered_project(tmp_path)
    for params, code in (
        ({"annotated": "maybe"}, "image_filter_annotated"),
        ({"size": "huge"}, "image_filter_size"),
        ({"objects_min": 3, "objects_max": 1}, "image_filter_range"),
    ):
        answer = client.get("/api/projects/1/images", params=params)
        assert answer.status_code == 400 and answer.json()["code"] == code


def test_the_image_list_filters_by_part_of_the_file_name(tmp_path):
    client, (a, b, c, d) = _filtered_project(tmp_path)
    assert _ids(client, name="1.PNG") == {b}  # case does not matter
    assert _ids(client, name=" 2 ") == {c}
    assert _ids(client, name=".png") == {a, b, c, d} and _ids(client, name="") == {a, b, c, d}
    assert _ids(client, name="nothing like this") == set()
    assert _ids(client, name=".png", classes="dog", size="large") == {b, c}  # with the other filters
    answer = client.get("/api/projects/1/images", params={"name": ".png", "limit": 2, "offset": 2}).json()
    assert answer["total"] == 4 and len(answer["items"]) == 2


def test_images_accept_every_sort_the_gallery_offers_and_newest_first_reverses_oldest_first(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "classification", "classes": ["a"]})
    paths = [make_image(tmp_path / "src" / f"{k}.png", seed=k, fmt="PNG") for k in range(3)]
    assert upload(client, 1, paths).status_code == 200
    url = "/api/projects/1/images"
    for sort in ("", "added", "added_desc", "name", "objects"):
        assert client.get(f"{url}?sort={sort}").status_code == 200, sort
    oldest = _ids_in_order(client, url, "sort=added")
    assert _ids_in_order(client, url, "sort=added_desc") == oldest[::-1]


def test_an_offset_above_the_bound_is_refused_with_422_and_the_bound_itself_is_not(tmp_path):
    client, _ = make_client(tmp_path)
    url = "/api/projects/1/images"
    assert client.get(url, params={"offset": OFFSET_MAX + 1}).status_code == 422
    assert client.get(url, params={"offset": 99999999999}).status_code == 422
    assert client.get(url, params={"offset": OFFSET_MAX}).status_code != 422


def test_an_empty_list_of_ids_gives_no_image(tmp_path):
    """``ids=`` is an empty list: no image, and Select all finds none (#4530)."""
    client, _ = setup_project(tmp_path)
    url = "/api/projects/1/images"
    assert client.get(url).json()["total"] == 2
    assert client.get(f"{url}?ids=").json() == {"total": 0, "items": []}
    assert client.get(f"{url}?ids=&ids_only=true").json() == {"total": 0, "ids": []}


def test_a_list_of_ids_in_the_body_of_a_post_keeps_those_images_in_their_order(tmp_path):
    """POST /images/list takes the ids in its body, the rest of the filter in the query string (#4533)."""
    client, state = setup_project(tmp_path)
    first, second = [r.id for r in state.manifest(1).active()]
    url = "/api/projects/1/images/list"
    listed = client.post(url, json={"ids": [second, first, "gone"]}).json()
    assert listed["total"] == 2 and [i["id"] for i in listed["items"]] == [second, first]
    assert client.post(f"{url}?ids_only=true", json={"ids": [first]}).json() == {"total": 1, "ids": [first]}
    assert client.post(url, json={"ids": []}).json() == {"total": 0, "items": []}
    assert client.post(f"{url}?status=excluded", json={"ids": [first]}).json()["total"] == 0
    assert client.post(f"{url}?nope=1", json={"ids": [first]}).status_code == 422  # unknown filter, as in GET
    assert client.post(url, json={}).status_code == 422
