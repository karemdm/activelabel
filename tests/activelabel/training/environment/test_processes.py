import io
import json
import os
import sys
import threading

import pytest

from activelabel.jobs.jobs import Job, Progress
from activelabel.training.catalog.registry import get_model
from activelabel.training.environment.processes import (
    RunnerError,
    device_env,
    download_env,
    native_crash,
    short_tmp,
    stopped_error,
    thread_env,
    tool_line,
    worker_key,
    worker_script,
)
from activelabel.training.runs.runner import TrainingRunner
from activelabel.training.workers.parent_watch import PARENT_VAR
from activelabel.training.workers.thread_cap import THREADS_VAR


def test_worker_key_and_script_pick_the_yolo_worker_for_its_family():
    assert worker_key(get_model("yolov8n")) == "ultralytics" == worker_key(get_model("yolo11s-pose"))
    assert worker_key(get_model("resnet18")) == "classification"
    assert worker_key(get_model("maskrcnn_resnet50_fpn")) == "instance"
    assert (
        worker_script("ultralytics").name == "yolo.py" and worker_script("semantic").name == "segmentation.py"
    )
    with pytest.raises(RunnerError, match="is not supported"):
        worker_script("nothing")


def test_download_env(tmp_path):
    env = download_env(tmp_path)
    assert all(env[k].startswith(str(tmp_path)) for k in ("TORCH_HOME", "HF_HOME", "TMPDIR", "TEMP", "TMP"))


def test_download_env_keeps_hugging_face_notices_out_of_the_log(tmp_path):
    env = download_env(tmp_path)
    assert env["HF_HUB_DISABLE_SYMLINKS_WARNING"] == "1" and env["HF_HUB_VERBOSITY"] == "error"


def test_download_env_uses_the_plain_hugging_face_downloader_so_the_size_grows(tmp_path):
    assert download_env(tmp_path)["HF_HUB_DISABLE_XET"] == "1"


def test_download_env_keeps_the_parts_of_cut_downloads_outside_the_job_folder(tmp_path):
    """#3437: the job folder goes away with the job; the parts stay in ``<workspace>/training/downloads``."""
    job = tmp_path / "training" / "tmp" / "r1"
    assert download_env(job)["ACTIVELABEL_DOWNLOADS"] == str(tmp_path / "training" / "downloads")


def test_download_env_sends_ultralytics_settings_inside(tmp_path):
    assert download_env(tmp_path)["YOLO_CONFIG_DIR"] == str(tmp_path / "yolo-config")


def test_tool_line_logs_text_keeps_the_tail_and_records_results_and_errors():
    state = {"results": None, "error": "", "tail": []}
    events = []
    log = io.StringIO()
    for text in ["a", "", "b", "c", "d"]:
        tool_line(state, events.append, text, log)
    tool_line(state, events.append, json.dumps({"event": "prediction", "id": 1}), log)
    tool_line(state, events.append, json.dumps({"event": "done", "results": {"size": 3}}), log)
    tool_line(
        state, None, json.dumps({"event": "error", "message": "bad", "code": "x", "params": {"n": 1}}), log
    )
    assert state["tail"] == ["b", "c", "d"]
    assert state["results"] == {"size": 3}
    assert (state["error"], state["error_code"], state["error_params"]) == ("bad", "x", {"n": 1})
    assert [e["event"] for e in events] == ["prediction", "done"]
    assert "prediction" not in log.getvalue() and '"done"' in log.getvalue()


def test_run_process_gives_every_line_and_returns_the_exit_code(tmp_path):
    runner = TrainingRunner(tmp_path, lambda project_id: tmp_path)
    procs = {}
    seen = []
    code = runner._run_process(
        [sys.executable, "-c", "print('one'); print('two'); raise SystemExit(3)"],
        tmp_path,
        tmp_path / "log.txt",
        Progress(Job("j", 1, "training"), threading.Event()),
        procs,
        "k",
        lambda text, log: seen.append(text),
    )
    assert code == 3
    assert seen == ["one", "two"]
    assert "k" in procs  # the caller removes it


def test_run_process_logs_clean_lines_and_the_last_bar_of_each_epoch(tmp_path):
    """#2640: no terminal codes, the event apart from the bar, one bar line per epoch."""
    runner = TrainingRunner(tmp_path, lambda project_id: tmp_path)
    script = (
        "import sys\n"
        'sys.stdout.write(\'\\x1b[34m 50%|##| 1/2 1it/s\\r100%|##| 2/2 1it/s\\x1b[K{"event": "epoch"}\\n\')\n'
        "print('after')\n"
    )
    seen = []
    log_file = tmp_path / "log.txt"
    runner._run_process(
        [sys.executable, "-c", script],
        tmp_path,
        log_file,
        Progress(Job("j", 1, "training"), threading.Event()),
        {},
        "k",
        lambda text, log: (seen.append(text), log.write(text + "\n")),
    )
    assert seen == ["50%|##| 1/2 1it/s", "100%|##| 2/2 1it/s", '{"event": "epoch"}', "after"]
    assert log_file.read_text(encoding="utf-8") == '100%|##| 2/2 1it/s\n{"event": "epoch"}\nafter\n'


def test_the_temporary_folder_of_a_run_has_a_short_name(tmp_path):
    """#991: the eight random letters of mkdtemp and ``hf/hub`` pushed downloads past 260 characters."""
    first, second = short_tmp(tmp_path / "tmp", "r12"), short_tmp(tmp_path / "tmp", "r12")
    assert (first.name, second.name) == ("r12", "r12-1") and first.is_dir() and second.is_dir()
    env = download_env(first)
    assert env["HF_HUB_CACHE"] == env["HF_HOME"] == str(first / "h")
    assert env["TORCH_HOME"] == str(first / "t")


def test_run_process_names_this_server_to_the_worker(tmp_path):
    """#1931: the worker gets the server's process id, so it can stop when the server is gone."""
    runner = TrainingRunner(tmp_path, lambda project_id: tmp_path)
    seen = []
    runner._run_process(
        [sys.executable, "-c", f"import os; print(os.environ['{PARENT_VAR}'])"],
        tmp_path,
        tmp_path / "log.txt",
        Progress(Job("j", 1, "training"), threading.Event()),
        {},
        "k",
        lambda text, log: seen.append(text),
    )
    assert seen == [str(os.getpid())]


def test_thread_env_caps_every_numeric_library_and_never_goes_below_one():
    env = thread_env(3)
    assert set(env.values()) == {"3"}
    assert {"OMP_NUM_THREADS", "MKL_NUM_THREADS", "OPENBLAS_NUM_THREADS", THREADS_VAR} <= set(env)
    assert set(thread_env(0).values()) == {"1"}
    assert int(thread_env()["OMP_NUM_THREADS"]) == max(1, (os.cpu_count() or 1) - 1)


def test_run_process_caps_the_threads_of_the_worker(tmp_path):
    """#1910: the worker starts with the thread caps in its environment, before it imports torch."""
    runner = TrainingRunner(tmp_path, lambda project_id: tmp_path)
    seen = []
    code = "import os; print(os.environ['OMP_NUM_THREADS'], os.environ['MKL_NUM_THREADS'], os.environ['%s'])"
    runner._run_process(
        [sys.executable, "-c", code % THREADS_VAR],
        tmp_path,
        tmp_path / "log.txt",
        Progress(Job("j", 1, "training"), threading.Event()),
        {},
        "k",
        lambda text, log: seen.append(text),
    )
    count = str(max(1, (os.cpu_count() or 1) - 1))
    assert seen == [f"{count} {count} {count}"]


def test_a_native_crash_gets_a_translated_code_and_an_ordinary_exit_keeps_its_number():
    assert native_crash(3221225477) == "0xC0000005" and native_crash(0xC00000FD) == "0xC00000FD"
    assert native_crash(-11) == "SIGSEGV" and native_crash(-200) == "signal 200"
    assert native_crash(1) is None and native_crash(0) is None
    crashed = stopped_error("export", 3221225477, " Last output: x")
    assert (crashed.code, crashed.params) == ("process_crashed", {"code": "0xC0000005"})
    assert str(crashed).startswith("The export process crashed (0xC0000005)") and str(crashed).endswith("x")
    plain = stopped_error("training", 2)
    assert (str(plain), plain.code, plain.params) == (
        "The training process stopped with code 2.",
        "process_stopped",
        {"code": 2},
    )


def test_only_a_worker_on_the_cpu_has_the_gpus_hidden():
    assert device_env("cpu") == {"CUDA_VISIBLE_DEVICES": "-1"}
    assert device_env("auto") == device_env("cuda:0") == device_env("mps") == device_env("") == {}
