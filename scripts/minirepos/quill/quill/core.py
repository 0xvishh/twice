import os, re
from ._grammar import RULES

if os.environ.get('QUILL_MODE') not in (None, 'test', 'prod'):
    raise RuntimeError('QUILL_MODE must be test or prod')

_COMPILED = [(name, re.compile(p)) for name, p in RULES]


def tokens(src):
    out, i = [], 0
    while i < len(src):
        for name, rx in _COMPILED:
            m = rx.match(src, i)
            if m:
                out.append((name, m.group(1) if m.groups() else None))
                i = m.end()
                break
        else:
            j = src.find('{', i + 1)
            j = len(src) if j < 0 else j
            out.append(('TEXT', src[i:j]))
            i = j
    return out


def render(src, ctx):
    out, skip = [], 0
    for kind, val in tokens(src):
        if kind == 'IF':
            skip += 0 if ctx.get(val) else 1
        elif kind == 'ENDIF':
            skip = max(0, skip - 1)
        elif skip:
            continue
        elif kind == 'VAR':
            out.append(str(ctx.get(val, '')))
        else:
            out.append(val)
    return ''.join(out)
