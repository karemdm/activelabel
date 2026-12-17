"""Tests of the installed-features report (``activelabel.web.core.features_report``)."""

from api_client import make_client

from activelabel.web.core.features_report import ENVIRONMENT_KINDS, features_report


def test_the_report_names_fiftyone_and_the_training_environment(tmp_path):
    _, state = make_client(tmp_path)
    report = features_report(state)
    assert set(report) == {"fiftyone", "training_environment"}
    assert report["training_environment"]["exists"] is False
    assert ENVIRONMENT_KINDS
