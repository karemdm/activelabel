import pytest
from threadpoolctl import threadpool_limits


@pytest.fixture(autouse=True)
def one_math_thread():
    """Run the numeric libraries on one thread in these tests.

    The maps they compute have a handful of points: t-SNE on 9 points took 30 to 70 s on a machine with many
    cores and other jobs running (the threads wait for each other) and 0.6 s on one thread. Same result.
    """
    with threadpool_limits(limits=1):
        yield
