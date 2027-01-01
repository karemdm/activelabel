"""Texts with a number that can be 1 have a singular and a plural form, in both languages (#4038)."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from activelabel import i18n

I18N = Path(i18n.__file__).parent

#: Keys whose number can be 1: each has ``_one`` and ``_other`` (the screens call ``tn``, the server passes
#: ``count``).
COUNTED = (
    "projects.row_summary",
    "error.export_images_missing",
    "error.annotations_changed",
    "error.bulk_conflicts",
    "error.run_labels_unusable",
    "error.segmentation_mode_has_instance_models",
    "error.sync_task_has_new_images",
    "error.keypoint_skeleton_invalid",
    "error.kfold_too_few_groups",
    "error.split_too_few_groups",
    "dist.box_sizes_note",
    "tr.setup_tiles_n",
    "tr.setup_tiles_photos",
    "tr.est_epochs",
    "vclip.stat_frames",
    "vclip.stat_active",
    "vclip.stat_excluded",
    "vclip.stat_clips",
    "vclip.stat_dups",
    "vclip.cell_excluded",
    "al.empty_count",
)


@pytest.mark.parametrize("lang", ["pt", "en"])
def test_each_counted_text_has_a_singular_and_a_plural_form(lang: str):
    messages = json.loads((I18N / f"{lang}.json").read_text(encoding="utf-8"))
    for key in COUNTED:
        assert f"{key}_one" in messages and f"{key}_other" in messages, (lang, key)


def test_the_singular_of_a_counted_text_reads_as_one_thing():
    assert i18n.translate("error.export_images_missing", "pt", count=1).startswith("1 imagem ")
    kfold = i18n.translate("error.kfold_too_few_groups", "pt", count=1, groups=1, folds=3)
    assert kfold.startswith("Só há 1 grupo ")
    assert i18n.translate("dist.box_sizes_note_one", "pt", n=1).startswith("1 caixa,")
