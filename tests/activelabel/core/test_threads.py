import os

from activelabel.core.threads import cpu_threads


def test_a_worker_gets_every_thread_but_one_and_at_least_one():
    assert [cpu_threads(n) for n in (1, 2, 8)] == [1, 1, 7]
    assert cpu_threads(0) == 1


def test_the_default_asks_the_system():
    assert cpu_threads() == max(1, (os.cpu_count() or 1) - 1)
