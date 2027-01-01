"""Renaming a class reaches the files that keep class names besides the ground truth."""

from api_client import make_client

from activelabel.core.storage import write_json
from activelabel.labels.history import image_history, load_history, record_changes
from activelabel.labels.model import AnnotationSet, Label, load_annotations, save_annotations
from activelabel.labels.tasks import Task
from activelabel.preannotate.run import PreannotationStore
from activelabel.training.models.store import ModelStore
from activelabel.training.runs.config import RunConfig
from activelabel.training.runs.store import RunStore
from activelabel.workspace.renames import case_renames, rename_classes, rename_project_classes


def _model(project_dir, number, card):
    folder = ModelStore(project_dir).path(number)
    folder.mkdir(parents=True)
    write_json(folder / "model.json", {"number": number, "created": "t", "run": None, **card})


def test_case_renames_finds_only_changes_of_letter_case():
    assert case_renames(["cat", "dog"], ["Cat", "dog", "bird"]) == {"cat": "Cat"}
    assert case_renames(["cat"], ["kitten"]) == {}
    assert case_renames(["Cat"], ["Cat"]) == {}


def test_nothing_to_rename_touches_nothing(tmp_path):
    assert rename_classes(tmp_path, {}) == {"models": 0, "runs": 0, "preannotations": 0}
    assert not list(tmp_path.iterdir())


def test_a_trained_model_keeps_its_indexes_and_remembers_the_trained_names(tmp_path):
    _model(tmp_path, 1, {"classes": ["gato", "cão"], "model": "resnet18"})
    _model(tmp_path, 2, {"classes": ["cão"], "model": "resnet18"})
    counts = rename_classes(tmp_path, {"gato": "felino"})
    store = ModelStore(tmp_path)
    assert counts["models"] == 1
    first = store.get(1)
    assert first["classes"] == ["felino", "cão"] and first["trained_classes"] == ["gato", "cão"]
    assert "trained_classes" not in store.get(2)  # a model without the class is not touched
    rename_classes(tmp_path, {"felino": "gatinho"})  # a second rename keeps the names it was trained with
    card = store.get(1)
    assert card["classes"] == ["gatinho", "cão"] and card["trained_classes"] == ["gato", "cão"]


def test_a_public_model_mapping_follows_the_new_name(tmp_path):
    _model(
        tmp_path,
        1,
        {"source": "public", "classes": ["gato"], "mapping": {"cat": "gato", "kitten": "gato", "dog": "cão"}},
    )
    rename_classes(tmp_path, {"gato": "felino"})
    card = ModelStore(tmp_path).get(1)
    assert card["mapping"] == {"cat": "felino", "kitten": "felino", "dog": "cão"}
    assert card["classes"] == ["felino"] and "trained_classes" not in card


def test_runs_and_preannotation_runs_follow_the_new_name(tmp_path):
    runs = RunStore(tmp_path)
    number = runs.create(RunConfig(dataset=1, model="resnet18"))["number"]
    other = runs.create(RunConfig(dataset=1, model="resnet18"))["number"]
    runs.update(number, classes=["gato", "cão"])
    pre = PreannotationStore(tmp_path)
    chosen = pre.create(classes=["gato"])["number"]
    everything = pre.create(classes=None)["number"]
    counts = rename_classes(tmp_path, {"gato": "felino"})
    assert counts == {"models": 0, "runs": 1, "preannotations": 1}
    assert runs.get(number)["classes"] == ["felino", "cão"] and not runs.get(other).get("classes")
    assert pre.get(chosen)["classes"] == ["felino"] and pre.get(everything)["classes"] is None


def test_renaming_the_classes_of_a_project_rewrites_labels_list_colors_and_backs_up(tmp_path):
    client, state = make_client(tmp_path)
    made = client.post("/api/projects", json={"name": "P", "task": "detection", "classes": ["gato", "cão"]})
    assert made.status_code == 200, made.text
    state.store.update(1, class_colors={"gato": "#ff0000"})
    folder = state.store.dir(1)
    images = {"a": [Label("gato", bbox=[0, 0, 1, 1]), Label("cão", bbox=[0, 0, 1, 1])]}
    save_annotations(folder, AnnotationSet(Task.DETECTION, ["gato", "cão"], images, {}))
    backup = rename_project_classes(state.store, 1, [{"from": "gato", "to": "felino"}])
    assert backup
    found = load_annotations(folder)
    assert [lb.label for lb in found.images["a"]] == ["felino", "cão"] and found.classes == ["felino", "cão"]
    project = state.store.get(1)
    assert project.classes == ["felino", "cão"] and project.class_colors == {"felino": "#ff0000"}


def test_renaming_the_classes_of_a_project_without_ground_truth_makes_no_backup(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection", "classes": ["gato"]})
    assert rename_project_classes(state.store, 1, [{"from": "gato", "to": "felino"}]) == ""
    assert state.store.get(1).classes == ["felino"]


def test_renaming_a_class_keeps_when_and_how_each_label_was_made(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "classification", "classes": ["gato", "cão"]})
    folder = state.store.dir(1)
    save_annotations(folder, AnnotationSet(Task.CLASSIFICATION, ["gato", "cão"], {"a": [Label("gato")]}, {}))
    record_changes(folder, {"a": ([Label("cão")], [Label("gato", source="corrected")])})
    before = load_history(folder)["a"]
    rename_project_classes(state.store, 1, [{"from": "gato", "to": "felino"}])
    rename_project_classes(state.store, 1, [{"from": "cão", "to": "canino"}])
    entry = load_history(folder)["a"]
    told = image_history(entry, load_annotations(folder).images["a"])
    assert told["stamps"] == list(before["stamps"].values())
    assert [item["class"] for item in entry["history"]] == ["canino"]


def test_4284_a_renamed_class_keeps_its_number_of_the_yolo_source(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection", "classes": ["gato"]})
    state.store.update(1, yolo_names=["cão", "gato"])
    rename_project_classes(state.store, 1, [{"from": "gato", "to": "felino"}])
    assert state.store.get(1).yolo_names == ["cão", "felino"]
