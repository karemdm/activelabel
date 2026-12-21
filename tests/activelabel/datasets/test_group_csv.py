"""The CSV of the groups the person defines (#976)."""

import pytest

from activelabel.core.errors import CodedError
from activelabel.datasets.group_csv import keep_upload, parse_group_csv, uploaded


def test_csv_text_takes_either_separator_a_header_and_a_bom():
    assert parse_group_csv("﻿image;group\n./a/x.jpg;p1\nb\\y.jpg;p2\n\n;p3\nz.jpg;\n") == {
        "./a/x.jpg": "p1",
        r"b\y.jpg": "p2",
    }
    assert parse_group_csv("x.jpg,1\nx.jpg,2\n") == {"x.jpg": "2"}  # the last group of a name wins
    with pytest.raises(CodedError) as caught:
        parse_group_csv("imagem,grupo\n")
    assert caught.value.code == "group_csv_empty"


def test_csv_too_long_is_refused(monkeypatch):
    monkeypatch.setattr("activelabel.datasets.group_csv.MAX_CSV_ROWS", 2)
    with pytest.raises(CodedError) as caught:
        parse_group_csv("a,1\nb,2\nc,3\n")
    assert caught.value.code == "group_csv_too_big"


def test_uploads_are_kept_by_token_and_the_oldest_is_dropped(monkeypatch):
    monkeypatch.setattr("activelabel.datasets.group_csv.MAX_UPLOADS", 2)
    first = keep_upload({"a": "1"})
    second = keep_upload({"b": "2"})
    assert uploaded(first) == {"a": "1"}
    keep_upload({"c": "3"})
    assert uploaded(second) == {"b": "2"}
    with pytest.raises(CodedError) as caught:
        uploaded(first)
    assert caught.value.code == "group_csv_expired"
