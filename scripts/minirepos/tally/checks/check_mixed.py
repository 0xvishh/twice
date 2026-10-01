import os, unittest
from tally import histogram, top

DATA = os.path.join(os.path.dirname(__file__), 'data', 'words1.txt')


class CheckMixed(unittest.TestCase):
    def setUp(self):
        with open(DATA) as f:
            self.words = f.read().split()

    def test_ok_0(self):
        self.assertEqual(histogram(self.words)['apple'], 3)

    def test_ok_1(self):
        self.assertEqual(histogram(self.words)['apple'], 3)

    def test_ok_2(self):
        self.assertEqual(histogram(self.words)['apple'], 3)

    def test_ok_3(self):
        self.assertEqual(histogram(self.words)['apple'], 3)

    def test_known_bug_0(self):
        self.assertEqual(len(histogram(['A', 'a'])), 2)

    def test_known_bug_1(self):
        self.assertEqual(len(histogram(['A', 'a'])), 2)
