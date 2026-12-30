"""Every workflow file is valid YAML: a file that does not parse makes GitHub run no job at all, and the
status of the branch turns red without one failing test."""

import re
from pathlib import Path

import pytest
import yaml

GITHUB = Path(__file__).resolve().parents[2] / ".github"
WORKFLOWS = sorted((GITHUB / "workflows").glob("*.yml"))
ACTIONS = sorted((GITHUB / "actions").glob("*/action.yml"))


def test_the_workflows_are_found() -> None:
    """The folder is where the rule looks: an empty list would make the rule below pass for nothing."""
    assert WORKFLOWS


@pytest.mark.parametrize("path", WORKFLOWS, ids=lambda p: p.name)
def test_a_workflow_parses_and_declares_jobs(path: Path) -> None:
    """The file loads as YAML and holds a jobs table, each job with a timeout or a reusable workflow."""
    document = yaml.safe_load(path.read_text(encoding="utf-8"))
    jobs = document["jobs"]
    assert jobs, path.name
    for name, job in jobs.items():
        assert "timeout-minutes" in job or "uses" in job, f"{path.name}: job {name} has no timeout"


def test_the_scheduled_report_waits_for_every_other_job() -> None:
    """A job missing from the needs of the report can fail without an issue being opened."""
    path = next(p for p in WORKFLOWS if p.name == "scheduled-tests.yml")
    jobs = yaml.safe_load(path.read_text(encoding="utf-8"))["jobs"]
    assert set(jobs["report"]["needs"]) == set(jobs) - {"report"}


@pytest.mark.parametrize("path", [p for p in WORKFLOWS if p.name != "ci.yml"], ids=lambda p: p.name)
def test_a_scheduled_workflow_opens_issues_only_through_the_report_action(path: Path) -> None:
    """The issue of a scheduled run is opened, updated and closed by one action, not per file.

    The red-main report of ci.yml is per commit and lists the failing jobs, so it keeps its own step.
    """
    assert "gh issue create" not in path.read_text(encoding="utf-8"), path.name


@pytest.mark.parametrize("path", WORKFLOWS, ids=lambda p: p.name)
def test_a_step_timeout_is_shorter_than_the_one_of_its_job(path: Path) -> None:
    """An equal timeout never fires first: the job is cancelled and the steps that run on failure skip."""
    jobs = yaml.safe_load(path.read_text(encoding="utf-8"))["jobs"]
    for name, job in jobs.items():
        for step in job.get("steps", []):
            if "timeout-minutes" in step and "timeout-minutes" in job:
                assert step["timeout-minutes"] < job["timeout-minutes"], (
                    f"{path.name}: {name}: {step.get('name')}"
                )


def test_the_unit_tests_dump_the_stacks_of_a_hung_test() -> None:
    """A test that hangs shows where in the log, because pytest-timeout is not a dependency."""
    text = (Path(__file__).resolve().parents[2] / "pyproject.toml").read_text(encoding="utf-8")
    assert "faulthandler_timeout" in text


@pytest.mark.parametrize("path", WORKFLOWS + ACTIONS, ids=lambda p: p.parent.name + "/" + p.name)
def test_a_third_party_action_is_pinned_to_a_commit(path: Path) -> None:
    """Every action from GitHub is fixed by its commit with the version in a comment: a tag can be moved."""
    for line in path.read_text(encoding="utf-8").splitlines():
        match = re.search(r"uses: (?P<action>[^./\s][^@\s]*)@(?P<ref>\S+)", line)
        if match:
            assert re.fullmatch(r"[0-9a-f]{40}", match["ref"]), f"{path.name}: {line.strip()}"
            assert re.search(r"# v\d+\.\d+\.\d+", line), f"{path.name}: no version comment: {line.strip()}"
