"""Texts the interface names with a built string (``ds.w_${code}``), which the literal-key checks cannot see.

``test___init__`` checks every key written literally in the JavaScript; the keys below are picked at run time
(by a code the server sends, a state, a table of the page), so each family is listed here and checked in both
languages. Moved from ``test_frontend_contract`` (#2093).
"""

from __future__ import annotations

import json
import re
from pathlib import Path

from frontend import js_source

from activelabel import i18n
from activelabel.workspace.backups import REASONS

I18N = Path(i18n.__file__).parent
LANGUAGES = ("en", "pt")
PLURAL_FORMS = ("one", "other")

# keys written with a code or a state that the page joins to a prefix
SINGLE = (
    "annotate.connected_as annotate.connected_down ds.delete_used_confirm ds.w_group_drift_duplicates "
    "ds.w_group_drift_generic ds.warn_g_labels error.gap_not_number error.gap_range "
    "error.resume_no_checkpoint import.linked import.not_linked new.classes_hint pre.device_help "
    "problem.no_images_matched tasks.cvat_not_configured tasks.cvat_not_linked tasks.cvat_not_synced "
    "tasks.cvat_unreachable tasks.fo_no_keypoints tasks.job_stage.acceptance tasks.job_stage.annotation "
    "tasks.job_stage.validation threshold.blur_relative threshold.phash_distance tr.mode_grid_help "
    "tr.note.ultralytics tr.setup_amp_off tr.setup_amp_on tr.start_finetune_help tr.start_transfer_help "
    "step.state_done step.state_attention step.state_busy"
).split()
COUNTED = ("error.annotations_changed", "ds.w_unavoidable_some")
SPLIT_WARNING_CODES = ("labels_without_geometry", "multiple_classes", "keypoints_count_mismatch")
OPTIONS = "margin nms_iou max_detections class_agnostic_nms min_size mask_threshold point_threshold".split()


def _messages(lang: str) -> dict[str, str]:
    return json.loads((I18N / f"{lang}.json").read_text(encoding="utf-8"))


def _expected() -> list[str]:
    keys = list(SINGLE)
    keys += [f"{key}_{form}" for key in COUNTED for form in PLURAL_FORMS]
    keys += [
        f"ds.{kind}_{code}_{form}" for kind in "wb" for code in SPLIT_WARNING_CODES for form in PLURAL_FORMS
    ]
    keys += [f"pre.opt.{name}" for name in OPTIONS] + [f"pre.opt_hint.{name}" for name in OPTIONS]
    return keys


def _sync_result_keys() -> list[str]:
    """The counts the sync card lists (``RESULT_KEYS``), as the texts ``sync.res_<key>``."""
    found = re.search(r"const RESULT_KEYS = \[(.*?)\];", js_source(), re.S)
    assert found, "the page no longer lists the keys of the sync result"
    return [f"sync.res_{key}" for key in re.findall(r"'(\w+)'", found.group(1))]


def test_every_text_the_page_builds_from_a_code_exists_in_both_languages():
    for lang in LANGUAGES:
        messages = _messages(lang)
        missing = [key for key in [*_expected(), *_sync_result_keys()] if not messages.get(key)]
        assert missing == [], f"{lang}: texts the page picks by code are missing"


def test_every_reason_a_safety_copy_can_carry_has_its_text_in_both_languages():
    """The list of copies names each copy by ``ann.backup_reason_<reason>``."""
    for lang in LANGUAGES:
        messages = _messages(lang)
        missing = [f"ann.backup_reason_{r}" for r in REASONS if not messages.get(f"ann.backup_reason_{r}")]
        assert missing == [], lang
