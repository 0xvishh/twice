#!/usr/bin/env python3
"""pass^k per arm from scripts/tau2-twice.py's results (tau2's definition: E_task[C(c,k) / C(n,k)],
c successes of n trials), with the per-task paired difference to the no-memory arm.

    python3 scripts/tau2-summary.py lab-tapes-tau2

Every number: Claude Haiku as agent and user simulator, emulated tool calls, a subset of retail;
not comparable to the public leaderboard.
"""

import glob
import json
import math
import os
import sys
from statistics import mean, stdev

d = sys.argv[1] if len(sys.argv) > 1 else "lab-tapes-tau2"
runs = {}
for f in sorted(glob.glob(os.path.join(d, "results-*.jsonl"))):
    for r in (json.loads(x) for x in open(f) if x.strip()):
        runs.setdefault(r["arm"], []).append(r)


def per_task(rs, phase):
    out = {}
    for r in rs:
        if r["phase"] == phase:
            out.setdefault(r["task"], []).append(1 if r["reward"] >= 1 - 1e-6 else 0)
    return out


def passk(trials, k):
    n, c = len(trials), sum(trials)
    return math.comb(c, k) / math.comb(n, k) if n >= k else float("nan")


base = per_task(runs.get("none", []), "eval")
print("Claude user simulator, not comparable to the public leaderboard")
print(f"{'arm':<14}{'tasks':>6}{'stream':>8}" + "".join(f"{'pass^' + str(k):>9}" for k in (1, 2, 3, 4))
      + "   pass^1 - none [95%]   pass^4 - none [95%]")
for arm, rs in runs.items():
    ev = per_task(rs, "eval")
    st = per_task(rs, "stream")
    row = f"{arm:<14}{len(ev):>6}{(mean(sum(v) for v in st.values()) if st else float('nan')):>8.2f}"
    row += "".join(f"{mean(passk(v, k) for v in ev.values()):>9.3f}" for k in (1, 2, 3, 4))
    for k in (1, 4):
        diffs = [passk(ev[t], k) - passk(base[t], k) for t in ev if t in base]
        if arm == "none" or len(diffs) < 2:
            row += f"{'':>22}"
            continue
        h = 2.26 * stdev(diffs) / math.sqrt(len(diffs)) if len(diffs) <= 10 else 1.96 * stdev(diffs) / math.sqrt(len(diffs))
        row += f"   {mean(diffs):+.3f} [{mean(diffs) - h:+.2f}, {mean(diffs) + h:+.2f}]"
    print(row)
