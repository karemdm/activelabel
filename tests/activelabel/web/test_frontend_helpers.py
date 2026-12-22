"""The helpers the front-end tests read the style files with."""

from __future__ import annotations

from frontend import css_rules, css_value

SAMPLE = """
/* .gone { color: red; } */
.job, .row > .name { overflow-wrap: anywhere;  min-width: 0 }
.job { color: var(--text); }
@media (max-width: 480px) {
  .job { padding: 4px
    8px; }
}
@font-face { font-family: x; }
"""


def test_a_rule_is_read_by_selector_property_and_media():
    assert css_value(SAMPLE, ".job", "overflow-wrap") == "anywhere"
    assert css_value(SAMPLE, ".row > .name", "min-width") == "0"
    assert css_value(SAMPLE, ".job", "padding") is None
    assert css_value(SAMPLE, ".job", "padding", "(max-width: 480px)") == "4px 8px"


def test_comments_and_at_rules_are_not_rules():
    selectors = [selector for _, selector, _ in css_rules(SAMPLE)]
    assert ".gone" not in selectors and selectors.count(".job") == 3
    assert css_value(SAMPLE, ".gone", "color") is None
