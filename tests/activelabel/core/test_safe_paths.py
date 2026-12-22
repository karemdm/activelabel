"""Checks for stored paths and names (#1657)."""

from pathlib import Path

import pytest

from activelabel.core.safe_paths import download_label, inside, is_safe_name, normalise_relative


@pytest.mark.parametrize("text", ["0123abcd", "a.b_c-d", "x.jpg", ".mp4"])
def test_plain_names_are_safe(text: str) -> None:
    assert is_safe_name(text)


@pytest.mark.parametrize("text", ["", ".", "..", "a/b", "a\\b", "c:x", "../x", "a b", None, 3, "x" * 129])
def test_names_that_are_paths_are_not_safe(text: object) -> None:
    assert not is_safe_name(text)


@pytest.mark.parametrize(
    ("text", "plain"),
    [
        ("images/a.jpg", "images/a.jpg"),
        ("images\\a.jpg", "images/a.jpg"),
        ("./images//a.jpg", "images/a.jpg"),
    ],
)
def test_relative_paths_get_their_plain_form(text: str, plain: str) -> None:
    assert normalise_relative(text) == plain


@pytest.mark.parametrize(
    "text",
    [
        "",
        ".",
        "/etc/passwd",
        "\\\\server\\share\\x",
        "C:/x.txt",
        "c:x",
        "images/Q:x.txt",
        "images\\Q:x.txt",
        "labels/a.txt:stream",
        "../x",
        "images/../../x",
        "a\\..\\..\\x",
        5,
    ],
)
def test_paths_that_leave_the_folder_are_refused(text: object) -> None:
    assert normalise_relative(text) is None


def test_inside_joins_a_safe_path_and_refuses_an_unsafe_one(tmp_path: Path) -> None:
    assert inside(tmp_path, "images\\a.jpg") == tmp_path / "images" / "a.jpg"
    assert inside(tmp_path, "../outside.txt") is None
    assert inside(tmp_path, str(tmp_path.parent / "outside.txt")) is None


@pytest.mark.parametrize(
    ("name", "label"),
    [
        ("Inspeção de peças — São João / Ação nº 3", "Inspecao-de-pecas-Sao-Joao-Acao-no-3"),
        ("ÇÃÉÍÕÜ", "CAEIOU"),
        ("My P", "My-P"),
        ("日本", "project"),
    ],
)
def test_download_label_keeps_accented_letters_as_plain_ones(name: str, label: str) -> None:
    assert download_label(name) == label
