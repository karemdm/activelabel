"""The ActiveLabel server for the browser tests: the real app with fake workers instead of torch.

Usage (``isolated_server.py --fake-workers`` starts it)::

    python tests/helpers/e2e_cli.py serve --port 8112

Training, embeddings, predictions and Grad-CAM run the small stand-in scripts of ``training_fakes`` with the
current Python, so a browser test walks the whole flow (train, evaluate, pre-annotate) in seconds and no
weights are downloaded.
"""

from __future__ import annotations

import os
import sys
from collections.abc import Callable, Iterable, Mapping
from functools import partial
from pathlib import Path

import requests
from cvat_fake import FakeCvatServer
from import_fakes import FakeKeyring
from training_fakes import FAKE_EMBED, FAKE_EMBED_TEXT, FAKE_GRADCAM, FAKE_PREDICT, FAKE_WORKER, FakeEnv

import activelabel.web.core.state as state_module
from activelabel.annotate import credentials
from activelabel.cli import main
from activelabel.sync.cvat import api as cvat_api
from activelabel.sync.cvat import media as cvat_media
from activelabel.training.runs.runner import TrainingRunner

#: The text worker with rows the size of the fake image rows (8), so a search by text ranks them (#3984).
EMBED_TEXT = FAKE_EMBED_TEXT.replace("(len(texts), 4)", "(len(texts), 8)")

SCRIPTS = {
    "train.py": FAKE_WORKER,
    "embed.py": FAKE_EMBED,
    "embed_text.py": EMBED_TEXT,
    "predict.py": FAKE_PREDICT,
    "gradcam.py": FAKE_GRADCAM,
}


class E2eEnv(FakeEnv):
    """A training environment that already has every package the screens ask for (no install prompt)."""

    def installed(self) -> dict[str, str]:
        """The packages the fake environment claims to have.

        Returns:
            Name (lowercase, as the requirements are) to version.
        """
        names = ("torch", "torchvision", "pillow", "numpy", "timm", "transformers", "scikit-learn")
        return dict.fromkeys(names, "2.0.0")

    def ensure(
        self, packages: Iterable[str], check: Callable[[], None], step: Callable[[str], None]
    ) -> dict[str, str]:
        """Pretend to install the packages: from then on they are not missing (#3984).

        Args:
            packages: The requirements asked for.
            check: Raises to cancel.
            step: Takes the step code.

        Returns:
            What the environment has.
        """
        self.pretended = {*getattr(self, "pretended", set()), *packages}
        return super().ensure(packages, check, step)

    def missing(self, packages: Iterable[str], installed: Mapping[str, str] | None = None) -> list[str]:
        """The packages missing, less those an earlier :meth:`ensure` pretended to install.

        Args:
            packages: The requirements asked for.
            installed: What the environment has.

        Returns:
            The missing ones.
        """
        pretended = getattr(self, "pretended", set())
        return [p for p in super().missing(packages, installed) if p not in pretended]


def install_fake_runner(workspace: Path) -> None:
    """Make the app build its training runner with the fake workers and a fake training environment.

    Args:
        workspace: The workspace of the server (the scripts are written under it).
    """
    folder = workspace / "e2e-fake-workers"
    folder.mkdir(parents=True, exist_ok=True)
    for name, text in SCRIPTS.items():
        (folder / name).write_text(text, encoding="utf-8")
    state_module.TrainingRunner = partial(  # type: ignore[misc]
        TrainingRunner, environment=E2eEnv(workspace), scripts=lambda kind: folder / "train.py", poll=0.05
    )


def install_fake_cvat() -> FakeCvatServer:
    """Make the app talk to a CVAT kept in memory, and keep the secrets in memory too.

    The server of the browser tests is another process, so the fake is installed here, as the unit tests do
    with ``FakeCvatServer.install``. Nothing reaches the network and nothing reaches the person's keyring.

    Returns:
        The fake CVAT, with one project that a test can read through the app (``https://cvat.test``).
    """
    server = FakeCvatServer()
    requests.Session = lambda: server  # type: ignore[assignment,misc]
    cvat_api.wait_between_checks = cvat_media.wait_between_checks = lambda seconds: None
    credentials.keyring = FakeKeyring()
    return server


if __name__ == "__main__":
    install_fake_cvat()
    install_fake_runner(Path(os.environ["ACTIVELABEL_WORKSPACE"]))
    raise SystemExit(main(sys.argv[1:]))
