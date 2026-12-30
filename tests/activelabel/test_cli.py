import os
import subprocess
import sys
from pathlib import Path

import pytest

from activelabel import cli

LIGHT = "from activelabel.cli import main\n"


def _loaded(code: str) -> list[str]:
    """Run ``code`` on this checkout in a fresh interpreter; return the modules of ``HEAVY`` it loaded."""
    probe = "import sys\n" + code + "print('LOADED', *(m for m in HEAVY if m in sys.modules))"
    env = {**os.environ, "PYTHONPATH": str(Path(cli.__file__).resolve().parents[1])}  # this checkout's code
    done = subprocess.run(
        [sys.executable, "-c", probe], env=env, capture_output=True, text=True, timeout=300, check=False
    )
    assert done.returncode == 0, done.stderr
    return done.stdout.strip().splitlines()[-1].split()[1:]  # the help of a command is printed before


def test_a_command_is_required(capsys):
    with pytest.raises(SystemExit) as stop:
        cli.main([])
    assert stop.value.code == 2


def test_the_version_is_told(capsys):
    with pytest.raises(SystemExit) as stop:
        cli.main(["--version"])
    assert stop.value.code == 0
    assert capsys.readouterr().out.startswith("activelabel ")


def test_starting_the_server_does_not_import_fiftyone_or_scikit_learn():
    """FiftyOne (~30 s) and scikit-learn load on first use: importing the command and the app stays light."""
    code = "HEAVY = ('fiftyone', 'sklearn', 'scipy', 'pandas')\nimport activelabel.serve\n"
    assert _loaded(code) == []


def test_the_batch_commands_do_not_load_the_server_nor_the_image_libraries():
    """#3750: ``activelabel export --help`` is an HTTP client: no app, no OpenCV, no PyTorch."""
    code = (
        "HEAVY = ('fastapi', 'starlette', 'uvicorn', 'cv2', 'torch', 'numpy', 'activelabel.web.core.app')\n"
        + LIGHT
        + "try:\n    main(['export', '--help'])\nexcept SystemExit:\n    pass\n"
    )
    assert _loaded(code) == []


def test_the_batch_client_does_not_import_the_web_layer():
    code = "HEAVY = ('fastapi', 'cv2', 'activelabel.web.core.access')\nimport activelabel.batch.commands\n"
    assert _loaded(code) == []
