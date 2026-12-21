"""Include the binder tests in the repository's unittest discovery command."""
import unittest
from pathlib import Path


def load_tests(loader, tests, pattern):
    directory = str(Path(__file__).resolve().parents[1] / "python")
    # A fresh loader: Python 3.10 rejects a nested discover with a different top-level directory.
    sub_loader = unittest.TestLoader()
    sub_loader.testNamePatterns = getattr(loader, "testNamePatterns", None)
    tests.addTests(sub_loader.discover(directory, pattern="test_*.py", top_level_dir=directory))
    return tests
