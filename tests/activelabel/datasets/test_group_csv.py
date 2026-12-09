"""The CSV of the groups the person defines (#976)."""

import pytest

from activelabel.core.errors import CodedError
from activelabel.datasets.group_csv import parse_group_csv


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
