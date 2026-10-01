#!/usr/bin/env python3
"""Prospective cohort revision: projected schema and explicit transactional trials.

Old registered studies remain immutable. Invalid responses are incomplete trials,
never invented native zero rewards, error observations or answer retries.
"""
from __future__ import annotations

import argparse
import copy
from dataclasses import asdict
import json
import os
from pathlib import Path
import sys
import time
import types

SCRIPTS = Path(__file__).resolve().parent
if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))
import clbench_cohort as base
from clbench_schema_projection import project_schema, wrap_system
from clbench_capture import reconcile_capture_usage
from clbench_notes import NotesContractError
from grounded_beliefs import BeliefContractError

KIND = 'twice-derived-cohort-transactions-v1'
POLICY = {
    'actor_contract': 'record incomplete trial; no native grade without actual outcome; no retry',
    'learner_contract': 'observe-boundary pinned writer JSON/proposal-shape rejection only; rollback failed update; retain native grade',
    'transaction': 'fresh cloned committed snapshot per assigned training opportunity; commit only completed task/update/snapshot',
    'fatal': 'infrastructure exhaustion, integrity, setup, capture, accounting and unclassified errors halt',
    'axis': 'assigned opportunities; report actual task-completed and committed exposure counts separately',
    'evaluation': 'independent frozen clone; same state and zero learning even after classified failure',
    'retry': 'existing registered infrastructure transport policy only; no task, answer or extraction reruns',
}
COUNT_KEYS = ('assigned_learning_opportunities', 'task_completed_learning_exposures',
              'committed_learning_exposures')
WRITER_REJECTIONS = {
    NotesContractError: {'writer returned no candidate; usage retained',
                        'writer JSON invalid; usage retained',
                        'writer schema invalid; usage retained'},
    BeliefContractError: {'belief proposal JSON invalid; measured usage retained',
                         'fixed complete proposal contract required'},
}


class ActorOutputFailure(RuntimeError):
    pass


class LearnerUpdateFailure(RuntimeError):
    pass


def json_copy(value):
    return json.loads(json.dumps(value, allow_nan=False))


def bind_trial_boundaries(system, phase):
    """Classify only errors from their actual boundary, not arbitrary ValueErrors.

    Preserve ordinary executed action/feedback before a failed observe operation.
    These receipts are private diagnostics; failed prefixes never become learning
    inventory, and next_query/hidden observation metadata are not copied.
    """
    respond, observe = system.respond, system.observe
    system.transaction_observations = []

    def responding(owner, query):
        try:
            return respond(query)
        except base.actor.InvalidActorAction as exc:
            raise ActorOutputFailure(type(exc).__name__) from exc

    def observing(owner, observation, next_query=None):
        turn = copy.deepcopy(owner.last_turn)
        writer_rows_before = len(getattr(owner,'learning_usage_records',[]))
        if turn is not None:
            owner.transaction_observations.append({**turn, 'observation': observation.content})
        try:
            return observe(observation, next_query)
        except (NotesContractError, BeliefContractError) as exc:
            if (phase != 'learn' or owner.frozen
                    or str(exc) not in WRITER_REJECTIONS.get(type(exc),set())
                    or len(getattr(owner,'learning_usage_records',[])) <= writer_rows_before):
                raise
            raise LearnerUpdateFailure(type(exc).__name__) from exc

    system.respond = types.MethodType(responding, system)
    system.observe = types.MethodType(observing, system)
    return system


def _base_view(plan):
    """Use immutable old admission checks without changing their module/state."""
    view = copy.deepcopy(plan['base_admission'])
    view['source_archive'] = plan['source_archive']
    view['runtime_symlinks'] = plan['runtime_symlinks']
    view['standby_of'] = None  # New-kind standby verified separately below.
    view['plan_sha256'] = base.digest({k: v for k, v in view.items() if k != 'plan_sha256'})
    return view


def gate_review_artifacts(review):
    """Verify the safe derivation plus every declared public input by exact bytes."""
    capability=Path(review['capability_review']).resolve()
    if base.file_hash(capability)!=review['capability_review_sha256']:
        raise ValueError('capability derivation receipt changed')
    report=json.loads(capability.read_text())
    driver=capability.parent/'derive.py'
    if base.file_hash(driver)!=report['review_script_sha256']:
        raise ValueError('capability derivation source changed')
    if (report.get('native_task_trials')!=0 or report.get('strict_synthetic_fixture_passed') is not False
            or report.get('eligible_by_native_branch_coverage')!=review['passed_models']):
        raise ValueError('public-only capability scope or eligible-model declaration changed')
    root=Path(review['terminal_gate_receipt']).resolve().parent
    paths=[capability,driver]
    for name,sha in report['input_hashes'].items():
        path=(root/name).resolve()
        if not path.is_relative_to(root) or base.file_hash(path)!=sha:
            raise ValueError('public capability input bytes changed')
        paths.append(path)
    return paths


def revise_draft(output, *, prior_manifest, prior_failure, schema_gate_review,
                 analyzer_sources=()):
    """Finalize a fresh, unstarted old-helper draft without duplicating runtime archives.

    First create a prospective draft with the existing planning helper and old
    capture name. This function replaces only that *unstarted new* draft, adds
    new source archives and requires explicit reviewed reuse/provider receipts.
    It never changes an already registered started or terminal experiment.
    """
    output = Path(output).resolve()
    if any((output/name).exists() for name in
           ('study-started.json', 'records.jsonl', 'failure.json', 'completion.json')):
        raise ValueError('revision requires an unstarted prospective draft')
    plan = json.loads((output/'manifest.json').read_text())
    if plan.get('kind') != 'twice-derived-cohort-v1':
        raise ValueError('fresh base-helper draft required; do not revise previous studies')
    if plan.get('standby_of') is not None or plan.get('planned_standby_model') is not None:
        raise ValueError('this revision registers one eligible fixed model; no implicit legacy standby')
    required_analyzer={SCRIPTS/'analyze_cohort_transactions.py',SCRIPTS/'test_analyze_cohort_transactions.py'}
    if not required_analyzer <= {Path(p).resolve() for p in analyzer_sources}:
        raise ValueError('explicit prospective transaction analyzer and tests must be archived before calls')
    source = next(Path(item['path']).parents[1] for item in plan['source_archive']
                  if item['path'].endswith('/src/interface.py'))
    base.verify_plan(plan, source, output)
    prior_manifest, prior_failure, schema_gate_review = map(
        lambda p: Path(p).resolve(), (prior_manifest, prior_failure, schema_gate_review))
    old, failure, review = [json.loads(p.read_text()) for p in
                            (prior_manifest, prior_failure, schema_gate_review)]
    if (old.get('kind') != 'twice-derived-cohort-v1'
            or base.digest({k:v for k,v in old.items() if k!='plan_sha256'}) != old.get('plan_sha256')
            or failure.get('status') != 'failed' or failure.get('exception_type') != 'InvalidActorAction'
            or failure.get('completed_trials') != 0 or failure.get('native_reward') is not None
            or old['partitions'] != plan['partitions']):
        raise ValueError('exact retained schema-failure study and same predefined partitions required')
    # Explicit root review supplies a safe public receipt, not trajectories/answers.
    if (review.get('status') != 'schema_contract_supported' or review.get('reviewed_by_root') is not True
            or review.get('scope') != 'public_schema_only'
            or review.get('criterion') != 'native_schema_and_requested_branch_coverage'
            or review.get('strict_synthetic_fixture_passed') is not False
            or plan['configuration']['model'] not in review.get('passed_models', [])
            or review.get('six_tool_union_and_final_submission') is not True
            or review.get('prior_failed_manifest_sha256') != base.file_hash(prior_manifest)
            or review.get('prior_failure_sha256') != base.file_hash(prior_failure)
            or review.get('prior_incomplete_canonical_indices') != [3]
            or review.get('same_panel_reuse_declared') is not True
            or review.get('projection_source_sha256') != base.file_hash(SCRIPTS/'clbench_schema_projection.py')):
        raise ValueError('reviewed public schema gate and explicit incomplete-index3 panel reuse required')
    gate = Path(review['terminal_gate_receipt']).resolve()
    if base.file_hash(gate) != review.get('terminal_gate_receipt_sha256'):
        raise ValueError('public gate terminal receipt changed')
    reviewed_artifacts=gate_review_artifacts(review)
    new_paths = [(f'transaction-{i}', p) for i,p in enumerate([
        SCRIPTS/'clbench_cohort_transactions.py', SCRIPTS/'test_clbench_cohort_transactions.py',
        SCRIPTS/'clbench_schema_projection.py', SCRIPTS/'test_clbench_schema_projection.py',
        SCRIPTS.parent/'docs/research/COHORT_TRANSACTION_PROTOCOL.md',
        SCRIPTS.parent/'docs/research/COHORT_SCHEMA_PROJECTION.md',
        prior_manifest, prior_failure, schema_gate_review, gate, *reviewed_artifacts,
        *map(Path, analyzer_sources)])]
    additions = base.archive_paths(output, new_paths)
    existing = {x['path'] for x in plan['source_archive']}
    archived = plan['source_archive'] + [x for x in additions if x['path'] not in existing]
    from src.tasks.cohort_studies.tool_schemas import ToolCallResponse, build_submission_schema
    schemas = {name: {'native':base.digest(schema), 'provider':base.digest(project_schema(schema))}
               for name,schema in [('tool',ToolCallResponse.model_json_schema()),
                                   ('submission',build_submission_schema().model_json_schema())]}
    original = copy.deepcopy(plan)
    plan.update(kind=KIND, base_admission=original, source_archive=archived,
        capture_factory='clbench_schema_projection:wrap_system',
        failure_policy=POLICY, provider_schema_hashes=schemas,
        prior_schema_failure={'manifest':str(prior_manifest),'manifest_sha256':base.file_hash(prior_manifest),
            'failure':str(prior_failure),'failure_sha256':base.file_hash(prior_failure),
            'incomplete_canonical_indices':[3], 'complete_actor_trials':0,
            'panel_scope':'same prospectively fixed panel reused after one incomplete prior-model exposure; not fresh unseen'},
        schema_gate_review={'path':str(schema_gate_review),'sha256':base.file_hash(schema_gate_review)},
        checkpoint_axis='assigned training opportunities; actual completion/commit counts separately',
        transaction_standby_of=None,
        prior_cohort_exposure={**plan['prior_cohort_exposure'],
            'paid_actor_trials':1,'completed_actor_trials':0,
            'additional_unpaid_transaction_engineering_indices':[0,1,2],
            'paid_incomplete_actor_trials':1,'paid_incomplete_canonical_indices':[3],
            'public_schema_gate_review':str(schema_gate_review),
            'scope':'prior static requests and incomplete task exposure retained; gate requests have no real task data'})
    plan['plan_sha256'] = base.digest({k:v for k,v in plan.items() if k!='plan_sha256'})
    (output/'manifest.json').write_text(json.dumps(plan, indent=2))
    return plan


def verify_plan(plan, source, output):
    if (plan.get('kind') != KIND or plan.get('failure_policy') != POLICY
            or base.digest({k:v for k,v in plan.items() if k!='plan_sha256'}) != plan.get('plan_sha256')
            or plan.get('capture_factory') != 'clbench_schema_projection:wrap_system'):
        raise ValueError('immutable transaction/projection registration changed')
    for field in ('configuration','arms','partitions','corpus','checkpoints','expected_trials',
                  'provider_runtime_registration','mem0_configuration'):
        if plan[field] != plan['base_admission'][field]:
            raise ValueError('registered base configuration/schedule changed')
    base.verify_plan(_base_view(plan), source, output)
    review = plan['schema_gate_review']
    if base.file_hash(review['path']) != review['sha256']:
        raise ValueError('schema gate/reuse review changed')
    gate_review_artifacts(json.loads(Path(review['path']).read_text()))
    for pathfield, hashfield in (('manifest','manifest_sha256'), ('failure','failure_sha256')):
        if base.file_hash(plan['prior_schema_failure'][pathfield]) != plan['prior_schema_failure'][hashfield]:
            raise ValueError('prior retained schema failure changed')
    from src.tasks.cohort_studies.tool_schemas import ToolCallResponse, build_submission_schema
    for name,schema in [('tool',ToolCallResponse.model_json_schema()),
                        ('submission',build_submission_schema().model_json_schema())]:
        if plan['provider_schema_hashes'][name] != {'native':base.digest(schema),
                                                  'provider':base.digest(project_schema(schema))}:
            raise ValueError('native/provider schema identity changed')


def _close(system):
    if system is not None and hasattr(system,'close'):
        system.close()


def usage_for_trial(system, before, elapsed):
    """Known post-response capture usage and retry sends have one additive ledger."""
    reconciliation = reconcile_capture_usage(system)
    events, seconds, inventory = base.cohort_trial_usage(system, before, elapsed, 0)
    if inventory is None:
        fixed = reconciliation['collections']
        events['acting'] = fixed['usage_records'][before[0]:]
        events['retrieval'] = fixed['acting_aux_usage_records'][before[1]:]
        events['learning'] = fixed['learning_usage_records'][before[2]:]
    elif inventory['uncorrelated_capture_requests']:
        raise ValueError('capture/provider correlation incomplete; terminal integrity failure')
    return events, seconds, inventory, reconciliation


def retain_uncorrelated_attempts(system):
    """Retain exact send IDs/counts when request-purpose correlation is broken.

    Never replace failed/retried sends with successful-response rows. Purpose
    remains unavailable, and an explicit remainder withholds all-in billing.
    """
    capture=getattr(system,'actor_input_capture',None)
    delegate=getattr(capture,'delegate',None) if capture is not None else system.transport
    audit=(delegate.audit() if delegate is not None and callable(getattr(delegate,'audit',None)) else {})
    events=[]
    for invocation in audit.get('invocations',[]):
        for attempt in invocation['attempts']:
            if not attempt['actual_send_started']:
                continue
            event=json_copy(attempt.get('normalized_usage') or base.actor.normalize_usage({},system.model,system.pricing))
            operation=event.pop('operation_metadata',{}) or {}
            event.update(call_type='completion',model=system.model,provider='vertex_ai')
            event['metadata']={**(event.get('metadata') or {}),**operation,
                'transport_attempt_id':attempt['id'],'transport_invocation_id':invocation['id'],
                'phase':'unavailable','actual_send_started':True,'http_status':attempt.get('http_status'),
                'raw_usage_counts':json_copy(attempt.get('raw_usage_counts') or {}),
                'purpose_correlation_unavailable':True}
            events.append(event)
    from clbench_resilient_mem0 import attempt_usage_events
    seen=set()
    for attempt in getattr(system,'provider_attempt_records',[]):
        if attempt['id'] in seen:
            continue
        seen.add(attempt['id'])
        events.extend(attempt_usage_events([attempt],attempt.get('phase','unavailable')))
    events.append({'call_type':'memory_operation','model':system.model,'provider':'vertex_ai',
        'input_tokens':None,'output_tokens':None,'cost_usd':None,
        'metadata':{'phase':'unavailable','model_requests':None,'accounting_remainder_unknown':True}})
    return {'acting':events,'retrieval':[],'learning':[]},audit


def validate_outcome(task, item, outcomes):
    if not outcomes:
        return None
    if len(outcomes) != 1:
        raise ValueError('native singleton has multiple outcomes')
    outcome = outcomes[0]
    if (outcome.instance_id != item['id'] or outcome.instance_index != item['native_local_index']
            or task.canonical_instance_index(0) != item['index']
            or not 2 <= task.total_interactions <= 21 or not 0 <= outcome.metadata['steps'] <= 20):
        raise ValueError('native lifecycle/grade identity contract changed')
    return outcome


def execute_trial(source, plan, spec, tag, *, committed_state, output, factory,
                  counts, learning_inventory):
    """One clone, one native attempt; failed clone never overwrites committed state."""
    from src.interface import run_task
    from src.trace_storage import TraceRecorder
    output = Path(output)
    arm, phase, item = spec['arm'],spec['phase'],spec['instance']
    trial_dir = output/('training-clones' if phase=='learn' else 'frozen')/tag
    current, task, trace, before, fp = None,None,None,None,None
    closed,task_closed = False,False
    result, outcome, error = None,None,None
    started = time.perf_counter()
    try:
        current = factory(source,plan,arm,trial_dir)
        wrap_system(current,capture_dir=trial_dir/'captures')
        current.restore(committed_state,frozen=phase=='eval')
        if current.snapshot() != committed_state:
            raise ValueError('clone restore changed checkpoint identity')
        fp = current.fingerprint()
        bind_trial_boundaries(current,phase)
        before = base.counters(current)
        task, query = base.select_native_instance(source,item,plan['corpus'])
        trace = TraceRecorder(system_name=current.name,task_name='cohort_studies',
            system_params={'arm':arm},task_params=base.PARAMS,run_group_id=output.name,
            run_index=0,task_brief=task.get_agent_brief(),phase=phase,
            live_trace_path=output/f'{tag}.json')
        try:
            result = run_task(task,current,trace_recorder=trace,reset_system=False,
                show_progress=False,phase=phase,initial_query=query)
        except (ActorOutputFailure,LearnerUpdateFailure) as exc:
            error = exc
        outcome = validate_outcome(task,item,list(task._instance_outcomes))
        if error is None and outcome is None:
            raise ValueError('completed native run has no singleton grade')
        elapsed = time.perf_counter()-started
        events, learning_s, inventory, reconciliation = usage_for_trial(current,before,elapsed)
        if phase=='eval':
            base.assert_frozen(current,fp,events,learning_s)
            if current.snapshot()!=committed_state:
                raise ValueError('evaluation snapshot changed even though fingerprint matched')
        candidate_state = None
        commit = phase=='learn' and error is None
        if commit:
            # A snapshot/identity error here is unclassified and must stop, not be hidden.
            candidate_state = current.snapshot()
        after_fp = current.fingerprint() if error is None or phase=='eval' else fp
        if error is not None and phase=='learn':
            # The candidate may have pending histories and cannot be snapshotted.
            # Rollback is discarding that whole isolated clone; caller retains old bytes.
            after_fp = fp
        if result is not None:
            data = trace.finalize(result)
        else:
            trace.status = 'failed'
            if outcome is not None:
                trace.record_instance_outcome(outcome)
            data = trace._build_trace_payload(result=None,include_artifacts=False)
        data['turns'] = base.ordinary_turns(data)
        allowed = 0 if spec['branch']=='memory_removed' else (
            spec['exposures'] if phase=='eval' else spec['exposures']-1)
        base.map_learning_origins(data,arm,learning_inventory,allowed)
        data['observe_boundary_receipts'] = json_copy(current.transaction_observations)
        if error is not None:
            data['failed_actor_or_observe_boundary'] = {
                'exception_type':type(error.__cause__).__name__,
                'last_native_query':reconciliation['last_native_query'],
                'capture_failures':reconciliation['capture_failures']}
        # Shutdown errors are fatal and reconciled before any record/commit.
        _close(current)
        closed = True
        base.close_task(task)
        task_closed = True
        next_counts=dict(counts)
        if phase=='learn':
            next_counts['assigned_learning_opportunities'] += 1
            next_counts['task_completed_learning_exposures'] += int(outcome is not None)
            next_counts['committed_learning_exposures'] += int(commit)
        status = ('actor_contract_failure' if isinstance(error,ActorOutputFailure)
                  else 'learner_contract_failure' if error is not None
                  else 'ok' if outcome.success else 'task_failed')
        record = {'trial':tag,'plan_sha256':plan['plan_sha256'],**spec,**next_counts,
            'status':status,'measurement':'observed','task_status':'completed' if outcome else 'failed',
            'native_reward':None if outcome is None else outcome.reward,
            'reward':None if outcome is None else outcome.reward,
            'success':None if outcome is None else outcome.success,
            'native_outcome':None if outcome is None else asdict(outcome),
            'native_metrics':None if result is None else result.metrics,
            'learner_commit':commit,'learning_rollback':phase=='learn' and not commit,
            'rollback_verified':phase=='learn' and not commit,
            'state_before_sha256':fp,'state_after_sha256':after_fp,
            'candidate_after_sha256':after_fp if commit else None,
            'checkpoint_state_sha256':base.digest(committed_state),
            'exception_type':None if error is None else type(error.__cause__).__name__,
            'acting':base.usage_summary(events['acting']+events['retrieval'],
                                        task.total_interactions,max(0,elapsed-learning_s)),
            'learning':base.usage_summary(events['learning'],0,learning_s),'usage_events':events,
            'memory_audits':json_copy(current.bridge_audits),
            'evaluator_outcomes_supplied_to_learner':False,
            'native_budgeted_exploration_actions':None if outcome is None else outcome.metadata['steps'],
            'native_task_actions':task.total_interactions,
            'completed_actor_provider_responses':sum(x['kind']=='acting' for x in current.actor_input_capture.completed_responses),
            'actor_transport_invocations':None if inventory is None else len(inventory['invocations']),
            'actor_actual_generation_sends':None if inventory is None else sum(
                receipt['actual_send_started'] for invocation in inventory['invocations']
                for receipt in invocation['attempts']),
            'canonical_selection_index':item['index'],'native_local_instance_index':item['native_local_index'],
            'trace_sha256':base.digest(data),'cost_is_estimate':True,
            'ordinary_feedback_scope':'native current-study tools/fit KL; no hidden population grade',
            'projection_records':json_copy(current.schema_projection_transport.projection_records)}
        (output/f'{tag}.json').write_text(json.dumps(data,indent=2))
        (output/f'{tag}-provider-invocations.json').write_text(json.dumps(inventory,indent=2))
        record['provider_invocation_audit']=f'{tag}-provider-invocations.json'
        return record,candidate_state
    except Exception as exc:
        # Preserve diagnostics before close; parent terminal receipt uses this once.
        diagnostic = {'exception_type':type(exc).__name__,'provider_error':getattr(exc,'diagnostics',{}),
                      'native_reward':None,'usage':{},'provider_invocation_audits':{}}
        if task is not None:
            diagnostic['already_computed_native_outcomes']=[asdict(x) for x in task._instance_outcomes]
        if current is not None:
            diagnostic['native_sdk_provider_attempt_records']=json_copy(getattr(current,'provider_attempt_records',[]))
            diagnostic['native_terminal_usage_diagnostics_nonadditive']={
                'acting':json_copy(current.usage_records),
                'retrieval':json_copy(getattr(current,'acting_aux_usage_records',[])),
                'learning':json_copy(getattr(current,'learning_usage_records',[]))}
            if before is not None:
                try:
                    events,_,inventory,reconciliation=usage_for_trial(current,before,time.perf_counter()-started)
                    diagnostic['usage']={'active_unrecorded_trial':events}
                    diagnostic['provider_invocation_audits']={'active_unrecorded_trial':inventory}
                    diagnostic['capture_usage_reconciliation']=reconciliation
                except Exception as accounting_error:
                    retained_events,raw_inventory=retain_uncorrelated_attempts(current)
                    diagnostic['provider_invocation_audits']={'active_unrecorded_trial':{
                        **raw_inventory,'accounting_error_type':type(accounting_error).__name__,
                        'phase_correlation_unavailable':True}}
                    diagnostic['usage']={'active_unrecorded_trial':retained_events}
            else:
                retained_events,raw_inventory=retain_uncorrelated_attempts(current)
                diagnostic['usage']={'active_unrecorded_trial':retained_events}
                diagnostic['provider_invocation_audits']={'active_unrecorded_trial':{
                    **raw_inventory,'accounting_error_type':'pretrial_counters_unavailable'}}
        (output/f'{tag}-fatal.json').write_text(json.dumps(diagnostic,indent=2))
        raise
    finally:
        if task is not None and not task_closed:
            base.close_task(task)
        if not closed:
            _close(current)


def run_plan(source, output, *, factory=base.resilient_system_factory):
    output=Path(output)
    plan=json.loads((output/'manifest.json').read_text())
    verify_plan(plan,source,output)
    if plan.get('transaction_standby_of') is not None:
        raise ValueError('standby activation requires prospective reviewed new-kind companion seam')
    base.verify_imported_code(plan)
    if any((output/name).exists() for name in ('study-started.json','records.jsonl','failure.json','completion.json')):
        raise ValueError('preserve started/terminal namespace; no selective resume')
    (output/'study-started.json').write_text(json.dumps({'plan_sha256':plan['plan_sha256']}))
    states,snapshots,checkpoint_counts,fingerprints={}, {}, {}, {}
    counts={arm:dict.fromkeys(COUNT_KEYS,0) for arm in plan['arms']}
    inventory={arm:{} for arm in plan['arms']}
    assigned=0;active='setup';cache={};started=time.perf_counter()
    try:
        for arm in plan['arms']:
            active='setup-'+arm
            system=factory(source,plan,arm,output/'initial'/arm)
            try:
                system.reset();states[arm]=system.snapshot();fingerprints[arm]=system.fingerprint()
            except Exception as exc:
                events,raw=retain_uncorrelated_attempts(system)
                (output/f'{active}-fatal.json').write_text(json.dumps({
                    'exception_type':type(exc).__name__,'provider_error':getattr(exc,'diagnostics',{}),
                    'usage':{'active_unrecorded_trial':events},'native_reward':None,
                    'provider_invocation_audits':{'active_unrecorded_trial':raw},
                    'native_sdk_provider_attempt_records':json_copy(getattr(system,'provider_attempt_records',[]))},indent=2))
                raise
            finally:
                _close(system)
        base.verify_imported_code(plan)
        for number,spec in enumerate(plan['expected_trials']):
            base.verify_runtime_artifacts(plan,output,cache)
            base.verify_imported_code(plan)
            arm,k,phase=spec['arm'],spec['exposures'],spec['phase']
            active=f"{number:03d}-{arm}-{spec['branch']}-{phase}-k{k}-study{spec['instance']['index']}"
            if phase=='eval' and (arm,k) not in snapshots:
                snapshots[arm,k]=copy.deepcopy(states[arm])
                checkpoint_counts.setdefault(arm,{})[str(k)]={**counts[arm],
                    'state_sha256':base.digest(states[arm]),'fingerprint_sha256':fingerprints[arm]}
                (output/f'checkpoint-{arm}-k{k}.json').write_text(json.dumps(states[arm]))
                (output/'checkpoint-counts.json').write_text(json.dumps(checkpoint_counts,indent=2))
            state=(states[arm] if phase=='learn' else
                   snapshots[arm,0 if spec['branch']=='memory_removed' else k])
            old=base.digest(state)
            record,candidate=execute_trial(source,plan,spec,active,committed_state=state,
                output=output,factory=factory,counts=counts[arm],learning_inventory=inventory)
            if base.digest(state)!=old:
                raise ValueError('committed source snapshot mutated during cloned trial')
            next_inventory=copy.deepcopy(inventory)
            if candidate is not None:
                path=output/f'{active}.json'
                next_inventory[arm][spec['instance']['id']]={'episode':active,'exposures':k,
                    'path':str(path),'file_sha256':base.file_hash(path)}
                candidate_path=output/f'{active}-candidate-checkpoint.json'
                candidate_path.write_text(json.dumps(candidate))
                (output/f'{active}-candidate-source-inventory.json').write_text(json.dumps(next_inventory,indent=2))
                record['committed_candidate_file']=candidate_path.name
                record['committed_candidate_file_sha256']=base.file_hash(candidate_path)
            # A classified failed clone is already closed; verify old bytes survive.
            if record['learning_rollback'] and base.digest(states[arm])!=old:
                raise ValueError('failed training clone replaced committed state')
            append_record(output/'records.jsonl',record)
            # Durable record is the commit point. No subsequent model or IO is
            # needed to install these pure in-memory prospective state objects.
            if candidate is not None:
                states[arm]=candidate
                fingerprints[arm]=record['state_after_sha256']
                inventory=next_inventory
            counts[arm]={field:record[field] for field in COUNT_KEYS}
            assigned+=1
            print(json.dumps({'trial':active,'status':record['status'],
                'native_reward':record['native_reward'],'learner_commit':record['learner_commit'],
                **counts[arm]}),flush=True)
    except Exception as exc:
        path=output/f'{active}-fatal.json'
        diagnostic=json.loads(path.read_text()) if path.exists() else {
            'exception_type':type(exc).__name__,'provider_error':getattr(exc,'diagnostics',{}),
            'usage':{},'native_reward':None}
        if not path.exists() and 'record' in locals() and record['trial']==active:
            diagnostic.update(usage={'active_unrecorded_trial':record['usage_events']},
                already_computed_native_outcomes=([record['native_outcome']] if record['native_outcome'] else []),
                provider_invocation_audits={'active_unrecorded_trial':json.loads(
                    (output/record['provider_invocation_audit']).read_text())})
        (output/'failure.json').write_text(json.dumps({'status':'failed','trial':active,
            'completed_trials':assigned,'plan_sha256':plan['plan_sha256'],'policy':POLICY,
            'checkpoint_counts':checkpoint_counts,'learning_counts':counts,
            'learning_counts_scope':'recorded sequential prefix only; active fatal assignment separately below',
            'terminal_active_learning_assignment':(spec if 'spec' in locals() and spec['phase']=='learn' else None),
            **diagnostic},indent=2))
        raise
    if assigned!=len(plan['expected_trials']):
        raise ValueError('declared assignment schedule incomplete')
    try:
        (output/'learning-source-inventory.json').write_text(json.dumps(inventory,indent=2))
        pending=output/'completion-pending.json'
        pending.write_text(json.dumps({'status':'completed','completed_trials':assigned,
            'plan_sha256':plan['plan_sha256'],'full_declared_schedule':True,
            'checkpoint_counts':checkpoint_counts,'learning_counts':counts,
            'study_all_in_seconds':time.perf_counter()-started,'scope':plan['inference_scope']},indent=2))
        pending.replace(output/'completion.json')
    except Exception as exc:
        (output/'failure.json').write_text(json.dumps({'status':'failed','trial':'study-finalization',
            'completed_trials':assigned,'plan_sha256':plan['plan_sha256'],'policy':POLICY,
            'checkpoint_counts':checkpoint_counts,'learning_counts':counts,
            'learning_counts_scope':'recorded sequential prefix','terminal_active_learning_assignment':None,
            'exception_type':type(exc).__name__,'native_reward':None,'usage':{}},indent=2))
        raise


def append_record(path, record):
    """Durable assignment/commit receipt; torn writes stay terminal, never resume."""
    with Path(path).open('a') as stream:
        stream.write(json.dumps(record)+'\n')
        stream.flush()
        os.fsync(stream.fileno())


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command',choices=['revise-draft','verify','run'])
    parser.add_argument('--upstream',required=True)
    parser.add_argument('--output',required=True)
    parser.add_argument('--prior-failed-manifest')
    parser.add_argument('--prior-failure')
    parser.add_argument('--schema-gate-review')
    parser.add_argument('--analyzer-source',action='append',default=[])
    args=parser.parse_args()
    source=base.actor.verify_upstream(args.upstream)
    base.actor.make_system_class(source)
    output=Path(args.output).resolve()
    if output.is_relative_to(SCRIPTS.parent) or output.is_relative_to(source):
        parser.error('private output outside sources required')
    if args.command=='revise-draft':
        if not all((args.prior_failed_manifest,args.prior_failure,args.schema_gate_review)):
            parser.error('retained failure/review receipt required')
        plan=revise_draft(output,prior_manifest=args.prior_failed_manifest,
            prior_failure=args.prior_failure,schema_gate_review=args.schema_gate_review,
            analyzer_sources=args.analyzer_source)
        print(json.dumps({'manifest':str(output/'manifest.json'),'plan_sha256':plan['plan_sha256'],'paid_calls':0}))
    elif args.command=='verify':
        plan=json.loads((output/'manifest.json').read_text());verify_plan(plan,source,output)
        print(json.dumps({'verified':plan['plan_sha256'],'paid_calls':0}))
    else:
        run_plan(source,output)


if __name__=='__main__':
    main()
