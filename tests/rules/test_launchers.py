"""The launcher of the README (``./activelabel.sh``) must run after a clone on Linux and macOS.

Git keeps the execute bit of a file (mode 100755). A script committed from Windows without it gives
"Permission denied" on the first ``./activelabel.sh serve`` of a new user.
"""

import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]


NO_GIT = shutil.which("git") is None or not (ROOT / ".git").exists()


@pytest.mark.skipif(NO_GIT, reason="needs a git checkout")
def test_the_shell_launcher_is_executable_in_git():
    listing = subprocess.run(
        ["git", "ls-files", "-s", "activelabel.sh"], cwd=ROOT, capture_output=True, text=True, check=True
    ).stdout
    assert listing.startswith("100755 "), "run: git update-index --chmod=+x activelabel.sh"
