"""The saved plans of a project: their files, read, discarded and pruned."""

import os

from activelabel.core.storage import write_json
from activelabel.sync import plan_files
from activelabel.sync.constants import KEEP_PLANS


def test_a_malformed_id_names_no_file(tmp_path):
    assert plan_files.plan_file(tmp_path, "../../x") is None
    assert plan_files.load_plan(tmp_path, "../../x") is None
    assert plan_files.discard_plan(tmp_path, "../../x") is False
    assert plan_files.plan_file(tmp_path, "abcdef12") == tmp_path / "sync" / "abcdef12.json"


def test_a_saved_plan_is_read_and_discarded_once(tmp_path):
    write_json(plan_files.plans_dir(tmp_path) / "abcdef12.json", {"plan_id": "abcdef12"})
    assert plan_files.load_plan(tmp_path, "abcdef12") == {"plan_id": "abcdef12"}
    assert plan_files.discard_plan(tmp_path, "abcdef12") is True
    assert plan_files.discard_plan(tmp_path, "abcdef12") is False
    assert plan_files.load_plan(tmp_path, "abcdef12") is None


def test_only_the_newest_plans_are_kept(tmp_path):
    folder = plan_files.plans_dir(tmp_path)
    for n in range(KEEP_PLANS + 2):
        path = folder / f"{n:08x}.json"
        write_json(path, {})
        os.utime(path, (n, n))
    plan_files._prune(tmp_path)
    kept = sorted(p.name for p in folder.glob("*.json"))
    assert kept == [f"{n:08x}.json" for n in range(2, KEEP_PLANS + 2)]
