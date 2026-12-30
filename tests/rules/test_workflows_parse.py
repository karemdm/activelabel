"""Every workflow file is valid YAML: a file that does not parse makes GitHub run no job at all, and the
status of the branch turns red without one failing test."""

from pathlib import Path

import pytest
import yaml

WORKFLOWS = sorted((Path(__file__).resolve().parents[2] / ".github" / "workflows").glob("*.yml"))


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
