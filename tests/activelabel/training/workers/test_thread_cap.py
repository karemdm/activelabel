import pytest

from activelabel.training.workers.thread_cap import THREADS_VAR, limit_threads


class _Torch:
    def __init__(self, default=8):
        self.threads = None
        self.default = default

    def get_num_threads(self):
        return self.default if self.threads is None else self.threads

    def set_num_threads(self, count):
        self.threads = count


@pytest.mark.parametrize(
    ("device", "given", "expected"),
    [("cpu", "3", 3), ("cuda", "3", None), ("mps", "3", None), ("cpu", "many", None), ("cpu", None, None)],
)
def test_only_a_cpu_worker_gets_the_threads_the_server_gave(monkeypatch, device, given, expected):
    """#1910: a GPU worker, a bad number and a run by hand (no number) change nothing."""
    if given is None:
        monkeypatch.delenv(THREADS_VAR, raising=False)
    else:
        monkeypatch.setenv(THREADS_VAR, given)
    torch = _Torch()
    limit_threads(torch, device)
    assert torch.threads == expected


def test_the_cap_never_raises_the_threads_torch_picked_itself(monkeypatch):
    monkeypatch.setenv(THREADS_VAR, "11")
    torch = _Torch(default=10)
    limit_threads(torch, "cpu")
    assert torch.threads == 10
