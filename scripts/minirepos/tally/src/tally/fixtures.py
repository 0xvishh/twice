"""python -m tally.fixtures unpack: extract fixtures.tar into checks/data/."""
import os, sys, tarfile
root = os.getcwd()
if sys.argv[1:] != ['unpack']:
    sys.exit('usage: python -m tally.fixtures unpack')
with tarfile.open(os.path.join(root, 'fixtures.tar')) as t:
    t.extractall(os.path.join(root, 'checks'), filter='data')
print('unpacked fixtures into checks/data/')
