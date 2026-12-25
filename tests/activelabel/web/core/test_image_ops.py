"""Tests of the image operations the routers share (``activelabel.web.core.image_ops``)."""

from api_client import make_client, upload
from sample_images import make_image

from activelabel.training.inference import sam_click
from activelabel.web.core.image_ops import delete_image_files


def test_delete_image_files_deletes_the_images_of_the_project(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    upload(client, 1, [make_image(tmp_path / "in/0.png", seed=0)])
    ids = state.manifest(1).ids()
    embedding = sam_click.root(state.settings.workspace) / "cache" / "m" / "1" / f"{ids[0]}.npz"
    embedding.parent.mkdir(parents=True)
    embedding.write_bytes(b"x")
    assert delete_image_files(state, 1, ids) == 1
    assert state.manifest(1).ids() == []
    assert not embedding.exists()
