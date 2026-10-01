"""Run quill's tests: python tools/runtests.py [tests/t_x.py ...] (default: all)."""
import os, sys, unittest
root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, root)
os.environ['QUILL_MODE'] = 'test'
files = sys.argv[1:]
loader = unittest.TestLoader()
if files:
    suite = unittest.TestSuite()
    for f in files:
        mod = os.path.splitext(os.path.relpath(os.path.abspath(f), root))[0].replace(os.sep, '.')
        suite.addTests(loader.loadTestsFromName(mod))
else:
    suite = loader.discover(os.path.join(root, 'tests'), pattern='t_*.py', top_level_dir=root)
result = unittest.TextTestRunner(verbosity=1).run(suite)
sys.exit(0 if result.wasSuccessful() else 1)
