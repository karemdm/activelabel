"""Names quoted in the interface texts use curly quotes, as in Continuous Learning (#4039)."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from activelabel import i18n

I18N = Path(i18n.__file__).parent

#: Texts that show code or what a person types: configuration values, keys to press, example queries.
STRAIGHT = {
    "error.augmentation_custom_needs_list",
    "error.augmentation_list_needs_custom",
    "error.fiftyone_not_opened",
    "error.videos_mode",
    "error.config_params_not_mapping",
    "error.fold_invalid",
    "error.mode_invalid",
    "error.models_not_list",
    "error.start_in_params",
    "error.direction_invalid",
    "error.resolution_invalid",
    "shapes.sam_choose",
    "ts.query_hint",
    "pre.prompts_help",
}


@pytest.mark.parametrize("lang", ["pt", "en"])
def test_no_text_has_straight_quotes_except_code_and_typed_examples(lang: str):
    messages = json.loads((I18N / f"{lang}.json").read_text(encoding="utf-8"))
    straight = {key for key, text in messages.items() if '"' in text}
    assert straight <= STRAIGHT, sorted(straight - STRAIGHT)


def test_a_quoted_name_is_closed():
    assert i18n.translate("delete.done", "en", name="A").count("“") == i18n.translate(
        "delete.done", "en", name="A"
    ).count("”")
