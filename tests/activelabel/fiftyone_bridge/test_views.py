"""views"""

import fiftyone as fo
import pytest
from fiftyone_cases import build

from activelabel.fiftyone_bridge import push, views
from activelabel.fiftyone_bridge.views import resolve_view
from activelabel.images.manifest import EXCLUDED
from activelabel.workspace.tasks_store import TaskStore

pytestmark = pytest.mark.integration


def test_pull_exclusions(tmp_path, project):
    manifest = build(tmp_path)
    dataset = push.sync_dataset(project, manifest, None)
    dataset.match(fo.ViewField("image_id") == "i1").tag_samples("exclude")
    assert views.pull_exclusions(dataset, manifest) == 1
    assert manifest.get("i1").status == EXCLUDED
    assert manifest.get("i1").excluded_reason == "tagged in FiftyOne"
    assert len(dataset.match_tags("exclude")) == 0
    assert views.pull_exclusions(dataset, manifest) == 0


@pytest.mark.integration
def test_resolve_view_accepts_issue_names(tmp_path):
    name = f"vl-test-views-{tmp_path.name}"
    dataset = fo.Dataset(name)
    try:
        dataset.save_view("curation - quality issues", dataset.view())
        dataset.save_view("curation - near duplicates", dataset.view())
        dataset.save_view("curation - low contrast", dataset.view())
        assert resolve_view(dataset, None) is None
        assert resolve_view(dataset, "curation - near_duplicate") == "curation - near duplicates"
        assert resolve_view(dataset, "low_contrast") == "curation - low contrast"
        assert resolve_view(dataset, "curation - unknown") == "curation - quality issues"
    finally:
        dataset.delete()


def test_task_fields_and_views(tmp_path, project):
    manifest = build(tmp_path, 3)
    store = TaskStore(tmp_path)
    tasks = store.load()  # migration: every image in "Task 1"
    tasks[0].name, tasks[0].job_size = "Mine", 2
    store._write(2, tasks)  # noqa: SLF001
    dataset = push.sync_dataset(project, manifest, None)
    sample = dataset.match(fo.ViewField("image_id") == "i2").first()
    assert (sample.task, sample.task_name, sample.job, sample.position) == (1, "Mine", 2, 3)
    assert sample.video is None and sample.frame_number is None and sample.time is None
    assert views.task_view_name(1) in dataset.list_saved_views()
    assert dataset.load_saved_view("task-1").values("image_id") == ["i0", "i1", "i2"]
    assert views.resolve_view(dataset, "task-1") == "task-1"
    info = next(i for i in dataset.list_saved_views(info=True) if i["name"] == "task-1")
    assert info["description"] == "Task: Mine"
    assert views.task_view(dataset, 1, 2).values("image_id") == ["i2"]
