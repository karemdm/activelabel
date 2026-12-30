"""The lines a command prints on standard error: one prefix, the settings language, JSON if asked."""

from __future__ import annotations

import json

from activelabel.batch import terminal


def test_a_warning_has_the_one_prefix_and_says_the_next_action(capsys):
    terminal.warn("cli.warn_unencrypted")
    err = capsys.readouterr().err
    assert err.startswith("activelabel: warning: ")
    assert "--ssl-certfile cert.pem --ssl-keyfile key.pem" in err


def test_a_notice_and_an_error_have_the_prefix_without_the_word_warning(capsys):
    terminal.note("cli.saved", target="a.zip")
    terminal.emit("error", "x", "it failed", {}, False)
    assert capsys.readouterr().err == "activelabel: saved a.zip\nactivelabel: it failed\n"


def test_the_texts_follow_the_language_of_the_settings(monkeypatch, capsys):
    monkeypatch.setenv("ACTIVELABEL_LANG", "pt")
    terminal.note("cli.starting", url="http://127.0.0.1:8090")
    assert capsys.readouterr().err == "activelabel: iniciando em http://127.0.0.1:8090\n"


def test_with_json_every_line_of_standard_error_is_one_json_object(capsys):
    terminal.warn("cli.warn_token_http", True, host="10.0.0.5")
    terminal.note("cli.saved", True, target="a.zip")
    terminal.emit("error", "batch_token_file", "cannot read", {"reason": "denied"}, True)
    lines = capsys.readouterr().err.splitlines()
    kinds = [next(iter(json.loads(line))) for line in lines]
    assert kinds == ["warning", "notice", "error"]
    warning = json.loads(lines[0])["warning"]
    assert warning["code"] == "cli.warn_token_http" and warning["params"] == {"host": "10.0.0.5"}
    assert "10.0.0.5" in warning["detail"] and "https://" in warning["detail"]
