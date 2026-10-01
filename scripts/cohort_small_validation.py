#!/usr/bin/env python3
"""Exactly two native episodes: beliefs learning, persisted frozen validation.

Private terminal mechanics proof only, no efficacy comparison or task retry.
The canceled large registration is a hashed admission/runtime template, not a
schedule being resumed. Model calls require the explicit run command.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import math
from pathlib import Path
import sys
import time

SCRIPTS=Path(__file__).resolve().parent
if str(SCRIPTS) not in sys.path:
    sys.path.insert(0,str(SCRIPTS))
import clbench_cohort_transactions as transactions

base=transactions.base
KIND='twice-cohort-two-episode-validation-v1'
FIXED=[('learn',1),('eval',7)]


def signed(value):
    return base.digest({k:v for k,v in value.items() if k!='plan_sha256'})


def schedule(template):
    items={x['index']:x for group in template['partitions'].values() for x in group}
    return [{'arm':'beliefs','branch':'carry','phase':phase,'exposures':1,
             'instance':items[index]} for phase,index in FIXED]


def make_plan(source,output,template_path):
    output,template_path=Path(output).resolve(),Path(template_path).resolve()
    if output.exists() or output.is_relative_to(SCRIPTS.parent) or output.is_relative_to(Path(source).resolve()):
        raise ValueError('fresh private namespace outside sources required')
    template=json.loads(template_path.read_text())
    transactions.verify_plan(template,source,template_path.parent)
    if (template['configuration']['model']!='gemini-3.7-flash'
            or template['configuration']['project']!='practical-now-504810-c1'):
        raise ValueError('explicit approved same fixed project/model required')
    output.mkdir(parents=True,mode=0o700)
    # Reference immutable original archives without copying the full runtime again.
    old_archive=[dict(row,archive=str(template_path.parent/row['archive']))
                 for row in template['source_archive']]
    own=base.archive_paths(output,[('small-script',SCRIPTS/'cohort_small_validation.py'),
        ('small-tests',SCRIPTS/'test_cohort_small_validation.py'),
        ('small-protocol',SCRIPTS.parent/'docs/research/COHORT_SMALL_VALIDATION.md')])
    plan={'kind':KIND,'template_manifest':str(template_path),
        'template_manifest_sha256':base.file_hash(template_path),
        'template_plan_sha256':template['plan_sha256'],
        'configuration':template['configuration'],'writer_max_output_tokens':template['writer_max_output_tokens'],
        'provider_runtime_registration':template['provider_runtime_registration'],
        'corpus':template['corpus'],'expected_trials':schedule(template),'arms':['beliefs'],
        'source_archive':old_archive+own,'runtime_symlinks':template['runtime_symlinks'],
        'scope':'two-episode mechanics validation; no efficacy, independent-panel, full165 or production-capability claim',
        'native_grading':'unchanged; finite actual grade required regardless of positive/negative reward',
        'retry_policy':'registered bounded provider infrastructure retries only; no answer/task/extraction rerun',
        'prior_exposure':'fixed indices1/7 reuse the existing preregistration; all20 had unpaid developer grading, index1 extra mocked engineering use; previous canceled live study exposure preserved separately',
        'stopping':'stop after any contract/infrastructure/integrity failure; at most two native episode attempts'}
    plan['plan_sha256']=signed(plan)
    (output/'manifest.json').write_text(json.dumps(plan,indent=2))
    return plan


def verify_plan(plan,source,output):
    if plan.get('kind')!=KIND or signed(plan)!=plan.get('plan_sha256'):
        raise ValueError('immutable small validation registration changed')
    path=Path(plan['template_manifest'])
    if base.file_hash(path)!=plan['template_manifest_sha256']:
        raise ValueError('referenced full template changed')
    template=json.loads(path.read_text())
    # Exactly one whole-template admission verification per run, before models.
    transactions.verify_plan(template,source,path.parent)
    if (template['plan_sha256']!=plan['template_plan_sha256']
            or plan['expected_trials']!=schedule(template) or plan['arms']!=['beliefs']):
        raise ValueError('fixed one-training/one-frozen schedule changed')
    for field in ('configuration','corpus','provider_runtime_registration','writer_max_output_tokens'):
        if plan[field]!=template[field]:
            raise ValueError('model/provider/native template configuration changed')
    base.verify_runtime_artifacts(plan,Path(output),{})
    return template


def finite_grade(record):
    value=record['native_reward']
    return type(value) in (int,float) and math.isfinite(value)


def _write(path,value):
    Path(path).write_text(json.dumps(value,indent=2,allow_nan=False))


def run_plan(source,output,*,factory=base.resilient_system_factory):
    output=Path(output)
    plan=json.loads((output/'manifest.json').read_text())
    template=verify_plan(plan,source,output)
    base.verify_imported_code(plan)
    if any((output/name).exists() for name in ('study-started.json','records.jsonl','failure.json','completion.json')):
        raise ValueError('started/terminal namespace preserved; no resume or overwrite')
    _write(output/'study-started.json',{'plan_sha256':plan['plan_sha256'],'episode_limit':2})
    started=time.perf_counter();records=[];active='setup';current=None
    counts=dict.fromkeys(transactions.COUNT_KEYS,0)
    inventory={'beliefs':{}}
    try:
        # Setup creates and closes an empty store without generating model output.
        current=factory(source,template,'beliefs',output/'initial')
        try:
            current.reset();initial=current.snapshot();initial_fp=current.fingerprint()
        finally:
            transactions._close(current)
        _write(output/'initial-checkpoint.json',initial)
        for number,spec in enumerate(plan['expected_trials']):
            base.verify_runtime_artifacts(plan,output,{})
            base.verify_imported_code(plan)
            active=f"{number:03d}-beliefs-carry-{spec['phase']}-k1-study{spec['instance']['index']}"
            state=initial if number==0 else json.loads((output/'learned-checkpoint.json').read_text())
            if number and (base.file_hash(output/'learned-checkpoint.json')!=checkpoint_file_sha
                           or base.digest(state)!=checkpoint_sha):
                raise ValueError('persisted checkpoint changed before independent frozen reopening')
            record,candidate=transactions.execute_trial(source,plan,spec,active,
                committed_state=state,output=output,factory=factory,counts=counts,
                learning_inventory=inventory)
            transactions.append_record(output/'records.jsonl',record)
            records.append(record)
            counts={field:record[field] for field in transactions.COUNT_KEYS}
            if not finite_grade(record):
                raise RuntimeError('native grade absent; two-episode validation failed without retry')
            if number==0:
                if not record['learner_commit'] or candidate is None:
                    raise RuntimeError('ordinary learner update did not commit; stop without another episode')
                _write(output/'learned-checkpoint.json',candidate)
                checkpoint_file_sha=base.file_hash(output/'learned-checkpoint.json')
                checkpoint_sha=base.digest(candidate)
                restored=json.loads((output/'learned-checkpoint.json').read_text())
                if restored!=candidate:
                    raise ValueError('persisted checkpoint roundtrip changed exact state')
                path=output/f'{active}.json'
                inventory['beliefs'][spec['instance']['id']]={'episode':active,'exposures':1,
                    'path':str(path),'file_sha256':base.file_hash(path)}
                _write(output/'learning-source-inventory.json',inventory)
                belief_state=json.loads(base64.b64decode(candidate['files']['beliefs.json'],validate=True))
                accepted_revisions=len(belief_state['revisions'])
            else:
                if (candidate is not None or record['learner_commit'] or record['usage_events']['learning']
                        or record['learning']['wall_s']!=0
                        or record['state_before_sha256']!=record['state_after_sha256']
                        or record['state_before_sha256']!=records[0]['state_after_sha256']
                        or record['checkpoint_state_sha256']!=checkpoint_sha
                        or base.file_hash(output/'learned-checkpoint.json')!=checkpoint_file_sha):
                    raise ValueError('frozen reopen/state/zero-extraction validation failed')
        # Mapping is performed by the unchanged helper against actual same-arm
        # ordinary source hashes/quotes. Report observed counts, never infer reuse.
        eval_data=json.loads((output/f'{active}.json').read_text())
        interactions=eval_data['interactions']
        mapped=sum(bool(x.get('ordinary_interventions')) and all(
            item.get('learning_provenance') for item in x['ordinary_interventions']) for x in interactions)
        _write(output/'completion.json',{'kind':KIND,'status':'completed','plan_sha256':plan['plan_sha256'],
            'completed_native_episodes':2,'mechanics_passed':True,'scope':plan['scope'],
            'initial_state_fingerprint_sha256':initial_fp,'learned_checkpoint_sha256':checkpoint_sha,
            'learned_checkpoint_file_sha256':checkpoint_file_sha,'accepted_belief_revisions':accepted_revisions,
            'frozen_interactions_with_mapped_direct_advice':mapped,
            'source_mapping_scope':'exact earlier ordinary provenance validated; no causal strategy-reuse claim',
            'evaluation_extraction_events':0,'learning_counts':counts,
            'native_rewards':[record['native_reward'] for record in records],
            'native_successes':[record['success'] for record in records],
            'usage':{record['trial']:record['usage_events'] for record in records},
            'study_all_in_seconds':time.perf_counter()-started})
    except Exception as exc:
        fatal=output/f'{active}-fatal.json'
        diagnostic=json.loads(fatal.read_text()) if fatal.exists() else {}
        if active=='setup' and current is not None:
            usage,audit=transactions.retain_uncorrelated_attempts(current)
            diagnostic={'usage':{'setup':usage},'provider_invocation_audits':{'setup':audit}}
        elif not fatal.exists() and 'record' in locals() and record['trial']==active and record not in records:
            # Journal failure after execute_trial returned still retains its sends.
            diagnostic={'usage':{'active_unrecorded_trial':record['usage_events']},
                'native_outcome':record['native_outcome'],
                'provider_invocation_audits':{'active_unrecorded_trial':json.loads(
                    (output/record['provider_invocation_audit']).read_text())}}
        _write(output/'failure.json',{'kind':KIND,'status':'failed','plan_sha256':plan['plan_sha256'],
            'trial':active,'exception_type':type(exc).__name__,'recorded_native_episode_attempts':len(records),
            'completed_native_episodes':sum(finite_grade(row) for row in records),
            'scope':plan['scope'],'learning_counts':counts,
            'recorded_usage':{record['trial']:record['usage_events'] for record in records},**diagnostic})
        raise


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command',choices=['plan','verify','run'])
    parser.add_argument('--upstream',required=True)
    parser.add_argument('--output',required=True)
    parser.add_argument('--template')
    args=parser.parse_args()
    source=base.actor.verify_upstream(args.upstream);base.actor.make_system_class(source)
    output=Path(args.output).resolve()
    if output.is_relative_to(SCRIPTS.parent) or output.is_relative_to(source):
        parser.error('private output outside sources required')
    if args.command=='plan':
        if not args.template:
            parser.error('explicit full immutable template required')
        plan=make_plan(source,output,args.template)
        print(json.dumps({'manifest':str(output/'manifest.json'),'plan_sha256':plan['plan_sha256'],
                          'native_episode_limit':2,'paid_calls':0}))
    elif args.command=='verify':
        plan=json.loads((output/'manifest.json').read_text());verify_plan(plan,source,output)
        print(json.dumps({'verified':plan['plan_sha256'],'paid_calls':0}))
    else:
        run_plan(source,output)


if __name__=='__main__':
    main()
