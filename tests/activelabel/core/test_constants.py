from activelabel.core import constants


def test_job_states_are_the_words_the_api_uses():
    assert (constants.QUEUED, constants.RUNNING, constants.DONE, constants.FAILED, constants.CANCELLED) == (
        "queued",
        "running",
        "done",
        "failed",
        "cancelled",
    )
    assert constants.FINISHED == (constants.DONE, constants.FAILED, constants.CANCELLED)
    assert constants.UNFINISHED == (constants.QUEUED, constants.RUNNING)
    assert not set(constants.FINISHED) & set(constants.UNFINISHED)
