import pytest

from activelabel.core.errors import CodedError
from activelabel.workspace import task_images


def test_a_job_without_its_task_and_an_unknown_task_are_refused(tmp_path):
    with pytest.raises(CodedError) as no_task:
        task_images.in_task(tmp_path, [], None, 1)
    assert no_task.value.code == "task_required"
    with pytest.raises(CodedError) as unknown:
        task_images.in_task(tmp_path, [], 9, None)
    assert unknown.value.code == "task_not_found"
    with pytest.raises(CodedError) as ids:
        task_images.task_image_ids(tmp_path, 9)
    assert ids.value.code == "task_not_found"
