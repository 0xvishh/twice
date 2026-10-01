import os, unittest
from quill import render, tokens


class TEdge(unittest.TestCase):
    def setUp(self):
        self.assertEqual(os.environ.get('QUILL_MODE'), 'test', 'run through tools/runtests.py')

    def test_ok_0(self):
        self.assertEqual(render('a{{ x }}b', {'x': 0}), 'a0b')

    def test_ok_1(self):
        self.assertEqual(render('a{{ x }}b', {'x': 1}), 'a1b')

    def test_ok_2(self):
        self.assertEqual(render('a{{ x }}b', {'x': 2}), 'a2b')

    def test_ok_3(self):
        self.assertEqual(render('a{{ x }}b', {'x': 3}), 'a3b')

    def test_known_bug_0(self):
        self.assertEqual(render('{% if y %}0{% endif %}', {'y': 0}), '0')

    def test_known_bug_1(self):
        self.assertEqual(render('{% if y %}1{% endif %}', {'y': 0}), '1')

    def test_known_bug_2(self):
        self.assertEqual(render('{% if y %}2{% endif %}', {'y': 0}), '2')
