"""Heavy packages imported on first use, so that starting the server does not wait for them.

FiftyOne alone takes tens of seconds to import (it pulls scikit-learn, SciPy, pandas, MongoEngine…), and
most requests never use it. The modules that need such a package still name it at the top of the file
(``fo = LazyModule("fiftyone")``), and the real import runs the first time one of its attributes is read.
"""

from __future__ import annotations

import importlib
from types import ModuleType
from typing import Any


class LazyModule:
    """A module that is imported the first time one of its attributes is read.

    Args:
        name: The full name of the module (``fiftyone.brain``).
    """

    def __init__(self, name: str) -> None:
        self._name = name

    def load(self) -> ModuleType:
        """Import the module (once: Python keeps it in ``sys.modules``).

        Returns:
            The real module.
        """
        return importlib.import_module(self._name)

    def __getattr__(self, attribute: str) -> Any:
        """Read an attribute of the real module, importing it first.

        Args:
            attribute: Name of the attribute.

        Returns:
            The attribute of the module.
        """
        if attribute.startswith("_"):
            raise AttributeError(attribute)  # copy, pickle and inspect probe these: never import for them
        return getattr(self.load(), attribute)

    def __repr__(self) -> str:
        return f"<lazy module {self._name!r}>"


class LazyName:
    """A class or function of a module, imported the first time it is called or one of its attributes is read.

    Args:
        module: The full name of the module (``fiftyone``).
        name: The name in that module (``ViewField``).
    """

    def __init__(self, module: str, name: str) -> None:
        self._module = module
        self._name = name

    def load(self) -> Any:
        """Import the module and read the name.

        Returns:
            The real class or function.
        """
        return getattr(importlib.import_module(self._module), self._name)

    def __call__(self, *args: Any, **kwargs: Any) -> Any:
        """Call the real class or function.

        Args:
            *args: Positional arguments of the call.
            **kwargs: Keyword arguments of the call.

        Returns:
            What the real call returns.
        """
        return self.load()(*args, **kwargs)

    def __getattr__(self, attribute: str) -> Any:
        """Read an attribute of the real class or function.

        Args:
            attribute: Name of the attribute.

        Returns:
            The attribute.
        """
        if attribute.startswith("_"):
            raise AttributeError(attribute)
        return getattr(self.load(), attribute)

    def __repr__(self) -> str:
        return f"<lazy {self._module}.{self._name}>"
