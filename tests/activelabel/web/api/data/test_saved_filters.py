from api_client import make_client

URL = "/api/projects/1/views"
FILTER = {"annotated": ["no"], "classes": ["a"], "tags": ["night"], "name": "img"}


def project(tmp_path):
    test_client, _ = make_client(tmp_path)
    test_client.post("/api/projects", json={"name": "P", "task": "classification", "classes": ["a"]})
    return test_client


def test_filters_are_saved_listed_renamed_and_deleted(tmp_path):
    test_client = project(tmp_path)
    saved = test_client.post(URL, json={"name": " Night ", "filter": FILTER}).json()
    assert (saved["id"], saved["name"], saved["filter"]["tags"], saved["filter"]["issue"]) == (
        "v001",
        "Night",
        ["night"],
        False,
    )
    assert saved["filter"]["flagged"] is False  # the images flagged for review (#4078)
    assert saved["filter"]["split"] is None  # the part of a dataset version (#4394)
    part = test_client.post(URL, json={"name": "Train", "filter": {"split": "3:train"}}).json()
    assert part["filter"]["split"] == "3:train"
    assert test_client.delete(f"{URL}/{part['id']}").status_code == 200
    assert [v["name"] for v in test_client.get(URL).json()["views"]] == ["Night"]
    assert test_client.patch(f"{URL}/v001", json={"name": "Dusk"}).json()["name"] == "Dusk"
    assert test_client.delete(f"{URL}/v001").json()["name"] == "Dusk"
    assert test_client.get(URL).json() == {"views": []}


def test_a_saved_filter_gets_new_filters_without_a_new_name(tmp_path):
    """The gallery writes a saved filter again without the values that no longer exist (#4586)."""
    test_client = project(tmp_path)
    test_client.post(URL, json={"name": "Night", "filter": {**FILTER, "split": "9:train"}})
    kept = test_client.patch(f"{URL}/v001", json={"filter": {**FILTER, "classes": []}}).json()
    assert (kept["name"], kept["filter"]["classes"], kept["filter"]["split"]) == ("Night", [], None)
    assert test_client.get(URL).json()["views"] == [kept]
    assert test_client.patch(f"{URL}/v001", json={"filter": {"other": 1}}).status_code == 422


def test_refusals_carry_their_codes(tmp_path):
    test_client = project(tmp_path)
    test_client.post(URL, json={"name": "Night", "filter": {}})
    answers = [
        test_client.post(URL, json={"name": "night", "filter": {}}),
        test_client.post(URL, json={"name": " ", "filter": {}}),
        test_client.patch(f"{URL}/v009", json={"name": "x"}),
        test_client.delete(f"{URL}/v009"),
        test_client.post(URL, json={"name": "x", "filter": {"other": 1}}),
        test_client.get("/api/projects/9/views"),
    ]
    assert [a.status_code for a in answers] == [409, 400, 404, 404, 422, 404]
    assert [a.json()["code"] for a in answers[:4]] == [
        "view_name_taken",
        "view_name_empty",
        "view_not_found",
        "view_not_found",
    ]
    assert answers[0].json()["params"]["name"] == "night"


def test_a_long_name_says_its_length_and_the_most_allowed(tmp_path):
    answer = project(tmp_path).post(URL, json={"name": "x" * 61, "filter": {}})
    assert answer.status_code == 400
    assert answer.json()["code"] == "view_name_too_long"
    assert answer.json()["params"] == {"max": 60, "length": 61}


def test_a_filter_of_a_deleted_project_is_a_404_and_does_not_make_its_folder_again(tmp_path):
    """Saving, renaming or deleting a filter of a deleted project answers 404 and writes nothing (#4533)."""
    test_client = project(tmp_path)
    assert test_client.post(URL, json={"name": "Night", "filter": FILTER}).status_code == 200
    assert test_client.request("DELETE", "/api/projects/1", json={"confirm_name": "P"}).status_code == 200
    folder = tmp_path / "ws" / "projects" / "1"
    assert not folder.exists()
    assert test_client.post(URL, json={"name": "Dusk", "filter": FILTER}).status_code == 404
    assert test_client.patch(f"{URL}/v001", json={"name": "Dusk"}).status_code == 404
    assert test_client.delete(f"{URL}/v001").status_code == 404
    assert not folder.exists()
