"""The check job of an own model (#728): the sample of images, and the job with a fake runner."""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from api_client import make_client, upload
from sample_images import make_image

from activelabel.core.constants import EXCLUDED
from activelabel.core.errors import CodedError
from activelabel.images.manifest import Manifest
from activelabel.jobs.jobs import Cancelled, RecordedFailure
from activelabel.training.environment.processes import RunnerError
from activelabel.training.models import own_checks, own_models
from activelabel.training.models.store import ModelNotFound, ModelStore

JOB = "job-1"


class FakeProgress:
    """The progress handle of a job: cancelled when ``cancelled`` is set."""

    def __init__(self) -> None:
        self.cancelled = False

    def check(self) -> None:
        if self.cancelled:
            raise Cancelled


class FakeRunner:
    """The part of the training runner the check uses: a queue of one job and a worker that plays events."""

    def __init__(self, events: list[dict[str, Any]] | None = None, error: Exception | None = None) -> None:
        self.events = events or []
        self.error = error
        self.refuse: Exception | None = None
        self.functions: dict[str, Any] = {}
        self.cancelled: list[tuple[int, str, str]] = []
        self.predicted: list[tuple[Any, ...]] = []
        self.checking: list[bool] = []

    def predictor(self, project_id: int, number: int, checking: bool = False) -> SimpleNamespace:
        self.checking.append(checking)
        if self.refuse is not None:
            raise self.refuse
        return SimpleNamespace(kind="classification")

    def predict(self, *args: Any, **kwargs: Any) -> None:
        self.predicted.append(args)
        on_event = args[6]
        for event in self.events:
            on_event(event)
        if self.error is not None:
            raise self.error

    def enqueue_tool(
        self, project_id: int, kind: str, function: Any, params: Any = None, **kwargs: Any
    ) -> str:
        self.functions[JOB] = function
        return JOB

    def tool_job(self, job_id: str) -> Any:
        return object() if job_id in self.functions else None

    def cancel_tool(self, project_id: int, job_id: str, name: str) -> None:
        self.cancelled.append((project_id, job_id, name))

    def run_queued_job(self, progress: FakeProgress | None = None) -> None:
        try:  # as the job manager does: the check already wrote its end, the job only ends
            self.functions[JOB](progress or FakeProgress())
        except (Cancelled, RecordedFailure):
            pass


class TellingRunner(FakeRunner):
    """A runner whose worker tells the set-up step it is doing, and records what the card showed then."""

    def __init__(self, project_dir: Path, number: int, events: list[dict[str, Any]]) -> None:
        super().__init__(events)
        self.project_dir = project_dir
        self.number = number
        self.seen: list[str] = []

    def predict(self, *args: Any, **kwargs: Any) -> None:
        args[8]("train_env_install:torch")
        self.seen.append(check_of(self.project_dir, self.number)["message"])
        super().predict(*args, **kwargs)


def inspected(**found: Any) -> dict[str, Any]:
    return {"event": "inspected", "found": found, "needs": []}


def prediction(*labels: str) -> dict[str, Any]:
    return {"event": "prediction", "id": "i", "labels": [{"label": name} for name in labels]}


@pytest.fixture
def project(tmp_path: Path) -> tuple[Any, Path]:
    """A project of 10 images and its folder."""
    client, state = make_client(tmp_path)
    created = state.store.create("P", "", "classification", ["a", "b"])
    paths = [make_image(tmp_path / "src" / f"{k}.png", seed=k, fmt="PNG") for k in range(10)]
    assert upload(client, created.id, paths).status_code == 200
    return state.project(created.id), state.store.dir(created.id)


@pytest.fixture
def number(project: tuple[Any, Path]) -> int:
    """An own ONNX model of the project."""
    card = own_models.new_card({"format": "onnx", "file": "model.onnx"}, {})
    return ModelStore(project[1]).add_own(card, None)["number"]


def check_of(project_dir: Path, number: int) -> dict[str, Any]:
    return ModelStore(project_dir).get(number)["check"]


# --- the sample ---


def test_sample_is_spread_over_the_project(project: tuple[Any, Path]) -> None:
    _, project_dir = project
    ids = list(Manifest(project_dir).load())
    assert [item["id"] for item in own_checks.sample(project_dir)] == [ids[0], ids[2], ids[5], ids[7]]


def test_sample_gives_every_image_when_there_are_few(project: tuple[Any, Path]) -> None:
    _, project_dir = project
    assert len(own_checks.sample(project_dir, 20)) == 10
    assert len(own_checks.sample(project_dir, 1)) == 1


def test_sample_gives_absolute_paths_that_exist(project: tuple[Any, Path]) -> None:
    _, project_dir = project
    for item in own_checks.sample(project_dir):
        assert Path(item["path"]).is_absolute() and Path(item["path"]).exists()


def test_sample_skips_excluded_images_and_missing_files(project: tuple[Any, Path]) -> None:
    _, project_dir = project
    manifest = Manifest(project_dir)
    records = list(manifest.load().values())
    manifest.set_status([records[0].id], EXCLUDED)
    manifest.file_path(records[1]).unlink()
    ids = {item["id"] for item in own_checks.sample(project_dir, 20)}
    assert ids == {r.id for r in records[2:]}


# --- the job ---


def test_start_queues_the_check_and_keeps_the_job(project: tuple[Any, Path], number: int) -> None:
    pro, project_dir = project
    runner = FakeRunner()
    card = own_checks.start(runner, pro, project_dir, number)
    assert card["check"]["status"] == "queued" and card["check"]["job"] == JOB
    assert card["check"]["created"] and card["check"]["error"] == ""
    assert runner.checking == [True]  # the settings may be incomplete: that is what the check is for


def test_start_refuses_a_model_that_is_not_an_own_one(project: tuple[Any, Path]) -> None:
    pro, project_dir = project
    other = ModelStore(project_dir).add_own({"source": "trained", "model": "resnet18"}, None)["number"]
    with pytest.raises(CodedError) as caught:
        own_checks.start(FakeRunner(), pro, project_dir, other)
    assert caught.value.code == "own_model_not_own"


def test_start_refuses_an_unknown_model(project: tuple[Any, Path]) -> None:
    pro, project_dir = project
    with pytest.raises(ModelNotFound):
        own_checks.start(FakeRunner(), pro, project_dir, 9)


def test_start_refuses_a_project_without_images(tmp_path: Path) -> None:
    client, state = make_client(tmp_path)
    created = state.store.create("Empty", "", "classification", ["a"])
    project_dir = state.store.dir(created.id)
    number = ModelStore(project_dir).add_own(own_models.new_card({"format": "onnx", "file": "m"}, {}), None)[
        "number"
    ]
    runner = FakeRunner()
    with pytest.raises(CodedError) as caught:
        own_checks.start(runner, state.project(created.id), project_dir, number)
    assert caught.value.code == "own_check_no_images"
    assert check_of(project_dir, number) == {"status": "pending"} and runner.functions == {}


def test_start_refuses_a_second_check_while_one_runs(project: tuple[Any, Path], number: int) -> None:
    pro, project_dir = project
    runner = FakeRunner()
    own_checks.start(runner, pro, project_dir, number)
    with pytest.raises(CodedError) as caught:
        own_checks.start(runner, pro, project_dir, number)
    assert caught.value.code == "own_check_running"


def test_start_passes_on_what_the_runner_refuses(project: tuple[Any, Path], number: int) -> None:
    pro, project_dir = project
    runner = FakeRunner()
    runner.refuse = RunnerError("the project is now detection")
    with pytest.raises(RunnerError, match="the project is now"):
        own_checks.start(runner, pro, project_dir, number)
    assert check_of(project_dir, number) == {"status": "pending"}


def test_a_check_that_worked(project: tuple[Any, Path], number: int) -> None:
    pro, project_dir = project
    runner = FakeRunner(
        [
            inspected(task_kind="classification", categories=["cat", "dog"]),
            prediction("cat"),
            prediction("cat", "dog"),
            prediction(),
        ]
    )
    own_checks.start(runner, pro, project_dir, number)
    runner.run_queued_job()
    card = ModelStore(project_dir).get(number)
    check = card["check"]
    assert check["status"] == "done" and check["finished"] and check["error"] == "" and check["message"] == ""
    assert (check["images"], check["with_objects"], check["objects"], check["unreadable"]) == (3, 2, 3, 0)
    assert check["found"] == {"cat": 2, "dog": 1} and check["needs"] == []
    assert (
        card["detected"]["categories"] == ["cat", "dog"] and card["detected"]["task_kind"] == "classification"
    )
    assert check["digest"] == own_models.run_digest(own_models.effective(card))


def test_a_done_check_lets_the_model_pre_annotate_once_mapped_and_licensed(
    project: tuple[Any, Path], number: int
) -> None:
    pro, project_dir = project
    runner = FakeRunner([inspected(task_kind="classification", categories=["cat"]), prediction("cat")])
    own_checks.start(runner, pro, project_dir, number)
    assert own_models.blocker(ModelStore(project_dir).get(number)) == "settings"
    runner.run_queued_job()
    store = ModelStore(project_dir)
    assert own_models.blocker(store.get(number)) == "mapping"
    store.update(number, mapping={"cat": "a"}, classes=["a"])
    assert own_models.blocker(store.get(number)) == "licence"
    store.update(number, licence="MIT")
    assert own_models.blocker(store.get(number)) == ""


def test_the_worker_gets_a_sample_the_environment_messages_and_its_own_lane(
    project: tuple[Any, Path], number: int
) -> None:
    pro, project_dir = project
    runner = FakeRunner([inspected(categories=["cat"])])
    own_checks.start(runner, pro, project_dir, number)
    runner.run_queued_job()
    args = runner.predicted[0]
    assert args[0] == pro.id and [i["id"] for i in args[2]] == [
        i["id"] for i in own_checks.sample(project_dir)
    ]
    assert args[4] == "auto" and args[7] == ModelStore(project_dir).path(number) / "check.log"


def test_the_environment_message_is_shown_while_it_runs_and_cleared_at_the_end(
    project: tuple[Any, Path], number: int
) -> None:
    pro, project_dir = project
    runner = TellingRunner(project_dir, number, [inspected(categories=["cat"])])
    own_checks.start(runner, pro, project_dir, number)
    runner.run_queued_job()
    assert runner.seen == ["train_env_install:torch"] and check_of(project_dir, number)["message"] == ""


def test_unreadable_images_are_counted(project: tuple[Any, Path], number: int) -> None:
    pro, project_dir = project
    runner = FakeRunner([inspected(categories=["cat"]), {"event": "skipped", "id": "x"}, prediction("cat")])
    own_checks.start(runner, pro, project_dir, number)
    runner.run_queued_job()
    check = check_of(project_dir, number)
    assert (check["unreadable"], check["images"]) == (1, 1)


def test_a_check_that_needs_more_settings_keeps_what_the_files_said(
    project: tuple[Any, Path], number: int
) -> None:
    pro, project_dir = project
    event = {"event": "inspected", "found": {"task_kind": "detection"}, "needs": ["categories"]}
    runner = FakeRunner([event])
    own_checks.start(runner, pro, project_dir, number)
    runner.run_queued_job()
    card = ModelStore(project_dir).get(number)
    assert card["check"]["status"] == "needs" and card["check"]["needs"] == ["categories"]
    assert "digest" not in card["check"] and card["detected"]["task_kind"] == "detection"
    assert own_models.blocker(card) == "settings"


def test_a_failed_check_says_why_and_keeps_what_the_files_said(
    project: tuple[Any, Path], number: int
) -> None:
    pro, project_dir = project
    runner = FakeRunner([inspected(categories=["cat"])], error=RunnerError("the weights do not fit"))
    own_checks.start(runner, pro, project_dir, number)
    runner.run_queued_job()
    card = ModelStore(project_dir).get(number)
    assert card["check"]["status"] == "failed" and "the weights do not fit" in card["check"]["error"]
    assert card["check"]["finished"] and card["check"]["message"] == ""
    assert card["detected"]["categories"] == ["cat"]
    assert card["check"]["error_code"] == "" and card["check"]["error_params"] == {}


def test_a_failed_check_keeps_the_code_of_its_failure(project: tuple[Any, Path], number: int) -> None:
    pro, project_dir = project
    error = RunnerError("This model gives oriented boxes (OBB).", "own_model_obb_project")
    runner = FakeRunner([inspected(task_kind="obb")], error=error)
    own_checks.start(runner, pro, project_dir, number)
    runner.run_queued_job()
    check = check_of(project_dir, number)
    assert (check["status"], check["error_code"], check["error_params"]) == (
        "failed",
        "own_model_obb_project",
        {},
    )
    own_checks.start(FakeRunner([]), pro, project_dir, number)
    assert check_of(project_dir, number)["error_code"] == ""  # a new check forgets the old failure


def test_a_check_cancelled_while_it_runs(project: tuple[Any, Path], number: int) -> None:
    pro, project_dir = project
    runner = FakeRunner(error=Cancelled())
    own_checks.start(runner, pro, project_dir, number)
    runner.run_queued_job()
    assert check_of(project_dir, number)["status"] == "cancelled"


def test_a_check_cancelled_after_the_worker_ended(project: tuple[Any, Path], number: int) -> None:
    pro, project_dir = project
    runner = FakeRunner([inspected(categories=["cat"]), prediction("cat")])
    progress = FakeProgress()
    progress.cancelled = True
    own_checks.start(runner, pro, project_dir, number)
    runner.run_queued_job(progress)
    assert check_of(project_dir, number)["status"] == "cancelled"


def test_cancelling_a_queued_check_stops_it_for_good(project: tuple[Any, Path], number: int) -> None:
    pro, project_dir = project
    runner = FakeRunner([inspected(categories=["cat"])])
    own_checks.start(runner, pro, project_dir, number)
    check = own_checks.cancel(runner, pro.id, project_dir, number)
    assert check["status"] == "cancelled" and check["finished"]
    assert runner.cancelled == [(pro.id, JOB, own_checks.WORKER)]
    runner.run_queued_job()  # the queue still calls it: it does nothing
    assert check_of(project_dir, number)["status"] == "cancelled" and runner.predicted == []


def test_cancelling_a_running_check_leaves_the_end_to_the_job(project: tuple[Any, Path], number: int) -> None:
    pro, project_dir = project
    runner = FakeRunner()
    own_checks.start(runner, pro, project_dir, number)
    ModelStore(project_dir).set_check(number, status="running")
    assert own_checks.cancel(runner, pro.id, project_dir, number)["status"] == "running"
    assert runner.cancelled == [(pro.id, JOB, own_checks.WORKER)]


def test_cancelling_a_check_that_is_not_active_does_nothing(project: tuple[Any, Path], number: int) -> None:
    pro, project_dir = project
    runner = FakeRunner()
    assert own_checks.cancel(runner, pro.id, project_dir, number) == {"status": "pending"}
    assert runner.cancelled == []


def test_a_check_left_queued_by_a_previous_start_is_interrupted(
    project: tuple[Any, Path], number: int
) -> None:
    pro, project_dir = project
    ModelStore(project_dir).set_check(number, status="running", job="gone")
    runner = FakeRunner()  # it does not know the job
    check = own_checks.state_of(runner, project_dir, number)
    assert (check["status"], check["error"], check["finished"] != "") == ("failed", "interrupted", True)
    assert check_of(project_dir, number)["status"] == "failed"  # kept


def test_a_known_job_is_not_interrupted(project: tuple[Any, Path], number: int) -> None:
    pro, project_dir = project
    runner = FakeRunner()
    own_checks.start(runner, pro, project_dir, number)
    assert own_checks.state_of(runner, project_dir, number)["status"] == "queued"


def test_a_check_can_start_again_after_an_interrupted_one(project: tuple[Any, Path], number: int) -> None:
    pro, project_dir = project
    ModelStore(project_dir).set_check(number, status="queued", job="gone")
    assert own_checks.start(FakeRunner(), pro, project_dir, number)["check"]["status"] == "queued"
