import pytest

from activelabel.core.errors import CodedError, ConflictError, NotFoundError, RecordNotFound


def test_a_coded_error_keeps_its_code_message_and_params():
    error = CodedError("project_name_taken", "A project named 'Cats' already exists.", name="Cats")
    assert error.code == "project_name_taken"
    assert str(error) == "A project named 'Cats' already exists."
    assert error.params == {"name": "Cats"}


def test_params_are_optional():
    assert CodedError("x", "y").params == {}


def test_it_is_a_value_error_so_general_handlers_keep_working():
    with pytest.raises(ValueError, match="bad input"):
        raise CodedError("bad", "bad input")


@pytest.mark.parametrize("kind", [NotFoundError, ConflictError])
def test_the_kinds_are_coded_errors_with_the_same_code_and_params(kind):
    error = kind("task_not_found", "This task does not exist.", task=2)
    assert isinstance(error, CodedError) and isinstance(error, ValueError)
    assert (error.code, error.params) == ("task_not_found", {"task": 2})
    assert str(error) == "This task does not exist."


class MissingThing(RecordNotFound):
    KIND = ("thing_not_found", "This thing does not exist.")


def test_a_record_not_found_is_a_key_error_and_a_not_found_error_with_the_code_of_its_class():
    error = MissingThing(7, thing=7)
    assert isinstance(error, KeyError) and isinstance(error, NotFoundError)
    assert (error.code, error.params, error.ref) == ("thing_not_found", {"thing": 7}, 7)
    assert str(error) == "This thing does not exist."  # not the quoted text a KeyError would give
