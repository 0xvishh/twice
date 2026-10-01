# Contributing

`quill/_grammar.py` is generated and not checked in: run `python tools/build_grammar.py` after a
checkout. Tests are `tests/t_*.py` and run through our runner, which sets the test mode:

    python tools/runtests.py tests/t_lexer.py tests/t_render.py

Plain `python -m unittest` won't find them and won't set the mode.
