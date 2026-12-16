import json

from activelabel.importing import example_project


def test_every_image_of_the_manifest_ships_and_the_set_stays_small():
    spec = example_project.example_manifest()
    files = {item["file"] for item in spec["images"]}
    assert len(files) == 40 and all((example_project.DATA / f).is_file() for f in files)
    assert {item["class"] for item in spec["images"]} == set(spec["classes"])
    assert 0 < sum(item["labelled"] for item in spec["images"]) < len(files)
    assert sum(f.stat().st_size for f in example_project.DATA.iterdir()) < 1_000_000


def test_sources_record_the_licence():
    text = (example_project.DATA / "SOURCES.md").read_text(encoding="utf-8")
    assert "CC BY-SA 4.0" in text and "robots.ox.ac.uk" in text
    json.loads((example_project.DATA / "manifest.json").read_text(encoding="utf-8"))
