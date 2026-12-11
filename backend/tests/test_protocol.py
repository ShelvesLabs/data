import inspect
import unittest

from shelveslabs_data import PROTOCOL, DataMethods

from .shared import fixture_json


def _arguments(method) -> list[str]:
    named = inspect.signature(method).parameters.values()
    return [p.name for p in named if p.kind is inspect.Parameter.POSITIONAL_OR_KEYWORD]


class Protocol(unittest.TestCase):
    def test_keeps_every_method_and_argument_of_its_major(self):
        recorded = fixture_json("protocol.json")
        self.assertEqual(recorded["protocol"], PROTOCOL)
        methods = DataMethods([])
        for name, arguments in recorded["methods"].items():
            with self.subTest(method=name):
                self.assertLessEqual(set(arguments), set(_arguments(getattr(methods, name))))
