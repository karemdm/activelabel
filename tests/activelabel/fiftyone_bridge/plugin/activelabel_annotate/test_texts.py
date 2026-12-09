from activelabel.fiftyone_bridge.plugin.activelabel_annotate import texts


def test_the_texts_are_in_one_language(monkeypatch):
    monkeypatch.delenv("ACTIVELABEL_LANG", raising=False)
    assert texts.say("delete") == "Delete labels"  # English, as the app, when the variable is not set
    monkeypatch.setenv("ACTIVELABEL_LANG", "pt")
    assert texts.say("delete") == "Apagar rótulos"
    monkeypatch.setenv("ACTIVELABEL_LANG", "en")
    assert texts.say("delete") == "Delete labels"
    assert set(texts.TEXT["pt"]) == set(texts.TEXT["en"])
