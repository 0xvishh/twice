#!/usr/bin/env python3
"""Read committed public records; do not run agents or change a checkout.

python3 scripts/audit-realbench.py --revision c9d4ce7
"""
import argparse
import json
import statistics
import subprocess

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--revision', default='c9d4ce7')
args = parser.parse_args()


def git(*arguments):
    return subprocess.check_output(['git', *arguments], text=True)


summary = {'revision': git('rev-parse', args.revision).strip(), 'records': []}
paths = git('ls-tree', '-r', '--name-only', args.revision, 'realbench').splitlines()
for path in paths:
    if not path.endswith('.json') or path.endswith('streams.json'):
        continue
    data = json.loads(git('show', f'{args.revision}:{path}'))
    rows = data.get('tasks', data.get('trials', []))
    # Learning and evaluation are different populations and must not be pooled.
    groups = {'all': rows} if 'tasks' in data else {
        phase: [row for row in rows if row['key'].startswith(phase)]
        for phase in ('learn1', 'eval1', 'learn2', 'eval2')
    }
    for phase, trials in groups.items():
        if not trials:
            continue
        def mean(key):
            values = [row[key] for row in trials if isinstance(row.get(key), (int, float))]
            return statistics.mean(values) if values else None
        total_reward = sum(row.get('reward', row.get('resolved', False)) for row in trials)
        summary['records'].append({
            'path': path, 'phase': phase, 'n': len(trials),
            'total_reward': total_reward, 'mean_reward': total_reward / len(trials),
            'mean_tool_calls': mean('tool_calls'), 'mean_recorded_tokens': mean('tokens'),
            'mean_wall_seconds': mean('wall_s'), 'mean_recorded_dollars': mean('cost_usd'),
            'total_hook_characters': sum(row.get('hook_chars', 0) for row in trials),
            'exceptions': [{'task': row['task'], 'exception': row.get('exception'),
                            'error': row.get('error')} for row in trials
                           if row.get('exception') or row.get('error')],
            'zero_recorded_usage': sum(row.get('tokens') == 0 for row in trials),
            'keys': [row.get('key', row['task']) for row in trials],
        })
print(json.dumps(summary, indent=2))
