import pytest

from activelabel.core.errors import CodedError, ConflictError, NotFoundError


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
