"""Tests of ``workers/coded_failure.py``."""

from activelabel.training.workers.coded_failure import CodedFailure


def test_a_failure_keeps_its_message_code_and_params():
    failure = CodedFailure("no disk", "disk_full", path="/x")
    assert str(failure) == "no disk"
    assert failure.code == "disk_full"
    assert failure.params == {"path": "/x"}


def test_a_failure_without_a_code_takes_the_class_default():
    assert CodedFailure("boom").code == "training_failed"
