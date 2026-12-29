"""Tests for the clean log text of a process (#2640)."""

from __future__ import annotations

import io

from activelabel.training.environment.log_text import BarLog, split_line

BAR = "\x1b[34m\x1b[1m    1/1  0.5G  1.2  3.4  100%|##########| 16/16 1.2it/s 13.3s\x1b[0m\x1b[K"
EVENT = '{"event": "epoch", "epoch": 1}'


def test_split_line_drops_terminal_codes():
    assert split_line("\x1b[34mhello\x1b[0m\x1b[K") == ["hello"]


def test_split_line_keeps_only_the_last_redraw_of_a_bar():
    assert split_line("  50%|#####     | 8/16\r100%|##########| 16/16") == ["100%|##########| 16/16"]


def test_split_line_puts_a_glued_event_on_its_own():
    assert split_line(BAR + EVENT) == [
        "1/1  0.5G  1.2  3.4  100%|##########| 16/16 1.2it/s 13.3s",
        EVENT,
    ]


def test_split_line_leaves_a_plain_event_and_drops_blank_lines():
    assert split_line(EVENT) == [EVENT]
    assert split_line("\x1b[K") == []


def test_bar_log_keeps_the_last_bar_before_a_text_and_at_the_end():
    out = io.StringIO()
    log = BarLog(out)
    for text in (
        "10%| 1/10 1it/s\n",
        "50%| 5/10 1it/s\n",
        "100%| 10/10 1it/s\n",
        EVENT + "\n",
        "20%| 2/10 1it/s\n",
    ):
        log.write(text)
    log.flush()
    assert out.getvalue() == "100%| 10/10 1it/s\n" + EVENT + "\n"
    log.finish()
    assert out.getvalue().endswith(EVENT + "\n20%| 2/10 1it/s\n")


def test_bar_log_keeps_the_last_percentage_of_a_download():
    """torch.hub redraws its download progress as a bare percentage: one log line per step before."""
    out = io.StringIO()
    log = BarLog(out)
    for text in ('Downloading: "https://host/resnet18.pth"\n', "0.3%\n", "50.0%\n", "100.0%\n", EVENT + "\n"):
        log.write(text)
    assert out.getvalue() == 'Downloading: "https://host/resnet18.pth"\n100.0%\n' + EVENT + "\n"
    log.write("accuracy 95%\n")  # a sentence with a percentage is not a bar
    assert out.getvalue().endswith("accuracy 95%\n")
