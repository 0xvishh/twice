import os, unittest
from quill import render, tokens


class TText(unittest.TestCase):
    def setUp(self):
        self.assertEqual(os.environ.get('QUILL_MODE'), 'test', 'run through tools/runtests.py')

    def test_ok_0(self):
        self.assertEqual(render('a{{ x }}b', {'x': 0}), 'a0b')

    def test_ok_1(self):
        self.assertEqual(render('a{{ x }}b', {'x': 1}), 'a1b')

    def test_ok_2(self):
        self.assertEqual(render('a{{ x }}b', {'x': 2}), 'a2b')
