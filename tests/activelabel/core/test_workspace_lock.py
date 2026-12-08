import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

import activelabel
from activelabel.core.workspace_lock import LOCK_FILE, WorkspaceInUse, acquire, holder

SOURCE = str(Path(activelabel.__file__).resolve().parents[1])
#: Locks the workspace in argv[1], prints its process id and keeps the lock until its input closes.
HOLD = (
    "import os, sys; from pathlib import Path; from activelabel.core import workspace_lock as w; "
    "lock = w.acquire(Path(sys.argv[1]), 'http://127.0.0.1:9123'); print(os.getpid(), flush=True); "
    "sys.stdin.read(); lock.release()"
)
#: Takes the lock and ends without freeing it, as a crash would.
CRASH = (
    "import os, sys; from pathlib import Path; from activelabel.core import workspace_lock as w; "
    "w.acquire(Path(sys.argv[1]), 'http://127.0.0.1:9124'); os._exit(3)"
)


def _python(code: str, workspace: Path, **popen) -> subprocess.Popen:
    env = dict(os.environ, PYTHONPATH=SOURCE)
    return subprocess.Popen([sys.executable, "-c", code, str(workspace)], env=env, text=True, **popen)


def test_acquire_creates_the_workspace_and_writes_who_holds_it(tmp_path):
    workspace = tmp_path / "ws"
    with acquire(workspace, "http://127.0.0.1:9100"):
        assert holder(workspace) == {"pid": os.getpid(), "url": "http://127.0.0.1:9100"}


def test_a_second_lock_on_the_same_workspace_is_refused_with_who_holds_it(tmp_path):
    with acquire(tmp_path, "http://127.0.0.1:9100"):
        with pytest.raises(WorkspaceInUse) as refused:
            acquire(tmp_path, "http://127.0.0.1:9101")
    assert refused.value.code == "workspace_in_use"
    assert refused.value.params == {
        "workspace": str(tmp_path),
        "pid": os.getpid(),
        "url": "http://127.0.0.1:9100",
    }
    assert "http://127.0.0.1:9100" in str(refused.value)


def test_another_workspace_is_free(tmp_path):
    with acquire(tmp_path / "a", "http://127.0.0.1:9100"):
        with acquire(tmp_path / "b", "http://127.0.0.1:9101") as b:
            assert b.workspace == tmp_path / "b"


def test_release_frees_the_workspace_and_twice_does_nothing(tmp_path):
    lock = acquire(tmp_path, "http://127.0.0.1:9100")
    lock.release()
    lock.release()
    with acquire(tmp_path, "http://127.0.0.1:9101"):
        assert holder(tmp_path)["url"] == "http://127.0.0.1:9101"


def test_a_lock_file_left_by_a_dead_server_does_not_block(tmp_path):
    left = {"pid": 999999, "url": "http://127.0.0.1:9000"}
    (tmp_path / LOCK_FILE).write_text(json.dumps(left), encoding="utf-8")
    with acquire(tmp_path, "http://127.0.0.1:9100"):
        assert holder(tmp_path) == {"pid": os.getpid(), "url": "http://127.0.0.1:9100"}


def test_the_lock_of_another_live_process_is_refused_and_freed_when_it_ends(tmp_path):
    child = _python(HOLD, tmp_path, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    try:
        assert child.stdout is not None
        pid = int(child.stdout.readline())  # not child.pid: a virtual environment's launcher may sit between
        with pytest.raises(WorkspaceInUse) as refused:
            acquire(tmp_path, "http://127.0.0.1:9100")
        assert refused.value.params["pid"] == pid != os.getpid()
        assert refused.value.params["url"] == "http://127.0.0.1:9123"
    finally:
        assert child.stdin is not None
        child.stdin.close()
        child.wait(timeout=60)
    with acquire(tmp_path, "http://127.0.0.1:9100"):
        pass


def test_a_crashed_server_leaves_the_workspace_free(tmp_path):
    assert _python(CRASH, tmp_path).wait(timeout=60) == 3
    assert holder(tmp_path)["url"] == "http://127.0.0.1:9124"  # the file stays, the lock does not
    with acquire(tmp_path, "http://127.0.0.1:9100"):
        pass


def test_child_processes_do_not_inherit_the_lock(tmp_path):
    lock = acquire(tmp_path, "http://127.0.0.1:9100")
    try:
        assert lock._fd is not None and not os.get_inheritable(lock._fd)
    finally:
        lock.release()


def test_holder_of_a_missing_or_broken_file_is_empty(tmp_path):
    assert holder(tmp_path) == {}
    (tmp_path / LOCK_FILE).write_text("not json", encoding="utf-8")
    assert holder(tmp_path) == {}
    (tmp_path / LOCK_FILE).write_text("[1, 2]", encoding="utf-8")
    assert holder(tmp_path) == {}


def test_the_error_without_a_readable_holder_says_unknown(tmp_path):
    error = WorkspaceInUse(tmp_path, {})
    assert (error.params["pid"], error.params["url"]) == ("?", "?")
