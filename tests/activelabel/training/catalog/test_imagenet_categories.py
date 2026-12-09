from activelabel.training.catalog.imagenet_categories import IMAGENET_CATEGORIES


def test_the_1000_imagenet_categories_are_named_once_each_in_output_order():
    """#728: a mapping is keyed by name, so no two outputs may share one."""
    assert len(IMAGENET_CATEGORIES) == 1000 and len(set(IMAGENET_CATEGORIES)) == 1000
    assert IMAGENET_CATEGORIES[0] == "tench" and IMAGENET_CATEGORIES[1] == "goldfish"
    assert IMAGENET_CATEGORIES[-1] == "toilet tissue"
    assert all(name == name.strip() and name for name in IMAGENET_CATEGORIES)
