import numpy as np

from activelabel.curation.similarity import parts
from activelabel.curation.text_search import backbones
from activelabel.images import similarity_index as similarity
from activelabel.training.environment import weights_cache

CLIP, SIGLIP = "clip_vit_b32", "siglip_base"


def keep_rows(project_dir, model, ids):
    """Rows a search with ``model`` made for ``ids`` (as the worker keeps them)."""
    folder = parts.folder(project_dir, model, parts.SEARCH_FOLDER)
    folder.mkdir(parents=True)
    np.savez(folder / "part-a.npz", ids=np.array(ids), vectors=np.ones((len(ids), 4), dtype=np.float32))


def save_map(project_dir, ids, backbone):
    store = similarity.SimilarityStore(project_dir)
    store.save_vectors(ids, np.ones((len(ids), 4), dtype=np.float32), backbone)
    store.update(status="done", backbone=backbone)


def test_only_the_image_text_models_can_search():
    assert backbones.text_models() == [CLIP, SIGLIP]


def test_the_images_a_model_read_are_the_maps_and_the_searchs_own_among_the_active(tmp_path):
    save_map(tmp_path, ["a", "b"], CLIP)
    keep_rows(tmp_path, CLIP, ["b", "c", "gone"])
    keep_rows(tmp_path, SIGLIP, ["a"])
    assert backbones.embedded(tmp_path, CLIP, {"a", "b", "c", "d"}) == 3
    assert backbones.embedded(tmp_path, SIGLIP, {"a", "b", "c", "d"}) == 1


def test_the_model_offered_first_read_the_most_images_unless_one_was_chosen(tmp_path):
    workspace = tmp_path / "ws"
    keep_rows(tmp_path, SIGLIP, ["a", "b"])
    shown = backbones.search_options(tmp_path, workspace, {"a", "b", "c"}, "")
    assert shown["default"] == SIGLIP and shown["map"] == ""
    assert [o["embedded"] for o in shown["options"]] == [0, 2]
    assert all(o["images"] == 3 for o in shown["options"])
    assert backbones.search_options(tmp_path, workspace, {"a"}, CLIP)["default"] == CLIP
    assert backbones.search_options(tmp_path, workspace, set(), "")["default"] == CLIP  # a tie: the first


def test_a_model_whose_weights_are_cached_downloads_nothing(tmp_path):
    workspace = tmp_path / "ws"
    cache = weights_cache.cache_dir(workspace)
    cache.mkdir(parents=True)
    (cache / "model.safetensors").write_bytes(b"w")
    weights_cache.remember_model(workspace, CLIP)
    options = {o["model"]: o for o in backbones.search_options(tmp_path, workspace, set(), "")["options"]}
    assert options[CLIP]["download_mb"] == 0 and options[SIGLIP]["download_mb"] > 0
