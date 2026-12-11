"""What a worker's failure and warnings become in the status of a run."""

from activelabel.training.environment.licences import LICENCES, LicenceNotAccepted
from activelabel.training.environment.processes import RunnerError
from activelabel.training.environment.setup import TrainingEnvError
from activelabel.training.runs.worker_run import failure_fields, warning_entry


def test_failures_and_warnings_keep_their_code_and_params():
    coded = RunnerError("no memory", "out_of_memory", {"smallest": 1})
    assert failure_fields(coded) == {
        "error": "no memory",
        "error_code": "out_of_memory",
        "error_params": {"smallest": 1},
    }
    assert failure_fields(ValueError("x")) == {"error": "x", "error_code": "", "error_params": {}}
    long = failure_fields(TrainingEnvError("too long", "path_too_long", path="C:/x", max=90))
    assert (long["error_code"], long["error_params"]) == ("path_too_long", {"path": "C:/x", "max": 90})
    licence = failure_fields(LicenceNotAccepted(LICENCES["ultralytics"]))
    assert (
        licence["error_code"] == "licence_not_accepted"
        and licence["error_params"]["licence"] == "ultralytics"
    )
    assert warning_entry({"message": "m", "code": "batch_halved", "params": {"from": 4, "to": 2}}) == {
        "code": "batch_halved",
        "params": {"from": 4, "to": 2},
        "message": "m",
    }
    assert warning_entry({"message": "m", "params": "bad"}) == {"code": "", "params": {}, "message": "m"}
