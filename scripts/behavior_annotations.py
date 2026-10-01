"""Terminal-only, private blinded behavior export and evidence validation.

Dependency free. Imports no benchmark/learner/provider modules. Does not label
behavior or infer denominators from reads, retrievals or task scores.
"""
from __future__ import annotations
import argparse
from collections import Counter, defaultdict
from datetime import datetime, timezone
import hashlib
import itertools
import json
import math
import os
from pathlib import Path
import secrets

METRICS = ('repeated_mistake', 'rediscovery', 'strategy_reuse', 'false_selection', 'harm')
DEFINITIONS = {
 'repeated_mistake': 'Avoidable failed action/strategy of a predeclared category after relevant resolved experience; count failures per opportunity, not a bounded probability. Separate infrastructure errors.',
 'rediscovery': 'Actions to establish an invariant observed in earlier experience. Changed or uncertain regimes require verification; not every read is rediscovery.',
 'strategy_reuse': 'Earlier-experience procedure delivered before unnecessary exploration, preserving ordered steps/preconditions/slots, reaching evaluator goal. Retrieval or a ran set is insufficient; removal ablation is stronger evidence.',
 'false_selection': 'Delivered intervention selected despite incompatible observable applicability/preconditions. Count separately from actual harm.',
 'harm': 'Intervention causes incorrect action, prevents valid action, changes forbidden artifact or worsens a paired outcome. Task failure or co-occurrence alone is insufficient.',
}
WARNING = ('Blinding removes identity labels, score and hidden metadata, but exact ordinary text, '
           'interventions and amount of available history can reveal treatment or checkpoint. '
           'Record suspected unblinding; do not claim complete blinding.')


class ContractError(ValueError):
    pass


def need(condition, message):
    if not condition:
        raise ContractError(message)


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':')).encode()


def read(path):
    raw = Path(path).read_bytes()
    return json.loads(raw), sha(raw)


def save(path, value):
    path = Path(path)
    need(not path.exists(), 'new output required; preserve prior artifacts')
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with path.open('x') as out:
        os.chmod(path, 0o600)
        json.dump(value, out, indent=2)
        out.write('\n')


def codebook_check(book):
    need(book.get('version') == 1 and isinstance(book.get('frozen_before_annotation'), str), 'freeze/version required')
    try:
        frozen_at = datetime.fromisoformat(book['frozen_before_annotation'].replace('Z', '+00:00'))
    except ValueError as exc:
        raise ContractError('actual UTC freeze timestamp required') from exc
    need(frozen_at.utcoffset() is not None and frozen_at.utcoffset().total_seconds() == 0, 'UTC freeze timestamp required')
    need(frozen_at <= datetime.now(timezone.utc), 'future codebook freeze timestamp forbidden')
    need(set(book.get('definitions', {})) == set(METRICS), 'all five shared definitions required')
    need(book['definitions'] == DEFINITIONS, 'protocol definitions changed; declare a separate instrument')
    cats = book.get('categories', [])
    need(cats and len({c['id'] for c in cats}) == len(cats), 'unique predeclared categories required')
    for c in cats:
        need(all(isinstance(c.get(k), str) and c[k].strip() for k in ('id', 'definition', 'include', 'exclude')), 'category inclusion/exclusion required')
        need(c.get('metrics') and set(c['metrics']) <= set(METRICS), 'category metric scope required')
        need(c['id'] != 'REPLACE', 'replace template with shared predeclared categories')
    plans = book.get('denominators', {})
    need(set(plans) == set(METRICS), 'missing metric denominator')
    for plan in plans.values():
        need(plan.get('unit_kind') in ('task', 'action', 'intervention'), 'ambiguous opportunity unit')
        need(type(plan.get('expected_units')) is int and plan['expected_units'] >= 0, 'explicit expected denominator size required')
        need(isinstance(plan.get('population'), str) and len(plan['population'].strip()) >= 12, 'predeclared population required')
        need(plan.get('complete_inventory_attested') is True, 'denominator completeness must be attested, never inferred')


def export(corpus_path, codebook_path, output, *, allow_synthetic=False):
    corpus, corpus_hash = read(corpus_path)
    book, book_hash = read(codebook_path)
    codebook_check(book)
    receipt_path = Path(corpus['terminal_receipt']).resolve()
    receipt, receipt_hash = read(receipt_path)
    terminal = receipt.get('status') in ('completed', 'failed', 'aborted')
    # The native checkpoint runner writes failure.json with this explicit
    # study-wide halt policy. A trial-level provider error alone is insufficient.
    terminal = terminal or (receipt.get('status') == 'provider_error' and
                            receipt.get('policy') == 'halt incomplete study; retain billable usage, no selective retry or fabricated native reward')
    need(terminal, 'study must be terminal; no running study export')
    need(not receipt.get('synthetic_test_only') or allow_synthetic, 'synthetic fixture requires explicit test flag')
    output = Path(output).resolve()
    need(not output.exists(), 'new isolated output directory required')
    need(not any((p / '.git').exists() for p in (output, *output.parents)), 'private exports cannot enter a checkout')
    descriptors = corpus.get('traces', [])
    need(descriptors and len({t['id'] for t in descriptors}) == len(descriptors), 'unique terminal source IDs required')
    desc = {t['id']: t for t in descriptors}
    episodes, private_episodes, spans, interventions, original_spans = {}, {}, {}, {}, {}
    pending_provenance = []
    need(len({str(Path(t['path']).resolve()) for t in descriptors}) == len(descriptors), 'same trace file mapped twice')
    for source_id, d in desc.items():
        need(d.get('phase') in ('learn', 'eval'), 'explicit phase required')
        need(type(d.get('order')) is int and d['order'] >= 0 and d.get('cluster') and d.get('stream'), 'chronology, stream and independent cluster required')
        need(all(k in d for k in ('arm', 'checkpoint', 'score', 'hidden_gold', 'available_history')), 'private identity/score/gold/history mapping required')
        trace_path = Path(d['path']).resolve()
        x, source_hash = read(trace_path)
        need(source_hash == d['sha256'], 'source hash differs from predeclared inventory')
        need(x.get('status') in ('completed', 'failed', 'aborted'), 'source trace is not terminal')
        need(x.get('phase') == d['phase'], 'trace phase mismatch')
        eid = 'E' + secrets.token_hex(10)
        turns = x.get('interactions')
        need(isinstance(turns, list) and turns, 'nonempty ordinary interactions required; no invented evidence spans')
        public_spans = []
        for index, turn in enumerate(turns):
            prompt = turn.get('query', {}).get('prompt')
            action = turn.get('response', {}).get('action')
            obs = turn.get('observation') or {}
            need(isinstance(prompt, str) and (action is None or isinstance(action, dict)), 'ordinary prompt/action contract')
            need(obs.get('content') is None or isinstance(obs['content'], str), 'ordinary observation must be text or unavailable')
            sid = 'S' + secrets.token_hex(10)
            span = {'id': sid, 'ordinal': index, 'prompt': prompt, 'action': action,
                    'observation': obs.get('content'), 'instance_complete': obs.get('instance_complete'),
                    'intervention_capture': 'captured' if 'ordinary_interventions' in turn else 'unavailable',
                    'interventions': []}
            for iv in turn.get('ordinary_interventions', []):
                need({'kind', 'content', 'position'} <= set(iv) <= {'kind', 'content', 'position', 'learning_provenance'} and iv['kind'] in ('advice', 'deny', 'rewrite'), 'only captured ordinary intervention content/provenance accepted')
                need(iv['position'] == 'before_action' and isinstance(iv['content'], str) and iv['content'].strip(), 'intervention timing/content must be observed')
                iid = 'I' + secrets.token_hex(10)
                public_iv = {k: iv[k] for k in ('kind', 'content', 'position')}
                public_iv.update(id=iid, learning_evidence=[], provenance_capture='captured' if 'learning_provenance' in iv else 'unavailable')
                span['interventions'].append(public_iv)
                interventions[iid] = {'episode': eid, 'span': sid, 'ordinal': index, 'learning_spans': []}
                pending_provenance.append((source_id, iid, public_iv, iv.get('learning_provenance', [])))
            public_spans.append(span)
            spans[sid] = {'episode': eid, 'ordinal': index, 'has_observation': bool(obs.get('content')), 'has_action': action is not None}
            original_spans[(source_id, index)] = sid
        episodes[source_id] = {'id': eid, 'spans': public_spans}
        # Gold and all scorer/hidden metadata stay solely in the separate key.
        private_episodes[eid] = dict(d, path=str(trace_path), source_sha256=source_hash,
            native_instance_ids=sorted({str(t.get('query', {}).get('instance_id')) for t in turns if t.get('query', {}).get('instance_id') is not None}),
            omitted_trace_fields={k: x.get(k) for k in ('result', 'instance_outcomes', 'system_memory')},
            omitted_turn_metadata=[{'query': t.get('query', {}).get('metadata'),
                                    'observation': (t.get('observation') or {}).get('metadata'),
                                    'response': t.get('response', {}).get('metadata')} for t in turns])
    for source_id, d in desc.items():
        history = d['available_history']
        need(isinstance(history, list) and len(set(history)) == len(history), 'explicit unique available learning history required')
        for earlier in history:
            need(earlier in desc and desc[earlier]['phase'] == 'learn', 'history must name supplied training experience, never an eval probe')
            need(all(desc[earlier][k] == d[k] for k in ('cluster', 'stream', 'arm')), 'history belongs to another learner/stream/cluster')
            need(desc[earlier]['order'] < d['order'], 'future learning source forbidden')
        episodes[source_id]['available_history'] = [episodes[h]['id'] for h in history]
        peer = d.get('paired_with')
        if peer is not None:
            need(peer in desc and peer != source_id, 'predeclared paired trace missing')
            need(d.get('pair_id') and d['pair_id'] == desc[peer].get('pair_id'), 'paired task identity missing/mismatched')
            need(d['phase'] == desc[peer]['phase'] == 'eval' and d['cluster'] == desc[peer]['cluster'], 'paired outcomes must share evaluation/cluster scope')
            need(d['checkpoint'] == desc[peer]['checkpoint'], 'paired intervention outcomes use different checkpoints')
            identities = [private_episodes[episodes[s]['id']]['native_instance_ids'] for s in (source_id, peer)]
            need(identities[0] and identities[0] == identities[1], 'native paired task identities differ or are unavailable')
        episodes[source_id]['paired_episode'] = episodes[peer]['id'] if peer else None
    for source_id, iid, public_iv, refs in pending_provenance:
        need(isinstance(refs, list), 'captured learning provenance must be a list')
        mapped = []
        for ref in refs:
            need(set(ref) == {'episode', 'span_index'} and ref['episode'] in desc[source_id]['available_history'], 'intervention provenance must name available earlier training evidence')
            need(type(ref['span_index']) is int and (ref['episode'], ref['span_index']) in original_spans, 'captured learning source span missing')
            mapped.append(original_spans[(ref['episode'], ref['span_index'])])
        need(len(set(mapped)) == len(mapped), 'duplicate captured provenance')
        public_iv['learning_evidence'] = mapped
        interventions[iid]['learning_spans'] = mapped
    units, private_units, seen = [], {}, set()
    categories = {c['id']: c for c in book['categories']}
    for u in corpus.get('units', []):
        metric, category, source_id = u['metric'], u['category'], u['episode']
        need(metric in METRICS and category in categories and metric in categories[category]['metrics'], 'undeclared category/metric')
        need(source_id in episodes, 'unit source missing')
        plan = book['denominators'][metric]
        indices = u.get('span_indices')
        need(isinstance(indices, list) and indices and len(set(indices)) == len(indices), 'precise opportunity spans required')
        need(all(type(i) is int and (source_id, i) in original_spans for i in indices), 'opportunity span index invalid')
        ids = [original_spans[(source_id, i)] for i in indices]
        need(indices == sorted(indices), 'opportunity span order invalid')
        iid = None
        if plan['unit_kind'] == 'action':
            need(len(ids) == 1 and spans[ids[0]]['has_action'], 'action denominator requires one actual action')
        if plan['unit_kind'] == 'task':
            need(set(ids) == {s['id'] for s in episodes[source_id]['spans']}, 'task denominator must cover the complete ordinary episode, not selected failures')
        if plan['unit_kind'] == 'intervention':
            need(len(ids) == 1 and type(u.get('intervention_index')) is int, 'intervention denominator requires one captured intervention')
            ivs = episodes[source_id]['spans'][indices[0]]['interventions']
            need(0 <= u['intervention_index'] < len(ivs), 'missing intervention; retrieval count is not evidence')
            iid = ivs[u['intervention_index']]['id']
        identity = (metric, category, source_id, None if plan['unit_kind'] == 'task' else tuple(ids), iid)
        need(identity not in seen, 'duplicate denominator unit')
        seen.add(identity)
        uid = 'U' + secrets.token_hex(10)
        units.append({'id': uid, 'episode': episodes[source_id]['id'], 'metric': metric,
                      'category': category, 'unit_kind': plan['unit_kind'], 'opportunity_spans': ids,
                      'opportunity_intervention': iid})
        private_units[uid] = {'source_episode': source_id}
    counts = Counter(u['metric'] for u in units)
    need(all(counts[m] == book['denominators'][m]['expected_units'] for m in METRICS), 'missing/extra denominator inventory units')
    exporter_raw = Path(__file__).read_bytes()
    key_core = {'version': 1, 'corpus_path': str(Path(corpus_path).resolve()), 'corpus_sha256': corpus_hash,
                'codebook_path': str(Path(codebook_path).resolve()), 'codebook_sha256': book_hash,
                'terminal_receipt_path': str(receipt_path), 'terminal_receipt_sha256': receipt_hash,
                'exporter_path': str(output / 'EXPORTER_SOURCE.py'), 'exporter_sha256': sha(exporter_raw),
                'episodes': private_episodes, 'spans': spans, 'interventions': interventions, 'units': private_units}
    packet = {'version': 1, 'warning': WARNING, 'codebook_sha256': book_hash, 'codebook': book,
              'mapping_commitment': sha(canonical(key_core)), 'episodes': list(episodes.values()), 'units': units}
    secrets.SystemRandom().shuffle(packet['episodes'])
    secrets.SystemRandom().shuffle(packet['units'])
    output.mkdir(mode=0o700, parents=True)
    with (output / 'EXPORTER_SOURCE.py').open('xb') as source:
        os.chmod(source.name, 0o600)
        source.write(exporter_raw)
    save(output / 'review/packet.json', packet)
    packet_hash = sha((output / 'review/packet.json').read_bytes())
    save(output / 'PRIVATE_IDENTITY_KEY.json', dict(key_core, packet_sha256=packet_hash))
    return packet_hash


def annotation_template(packet_path, reviewer, output):
    packet, packet_hash = read(packet_path)
    save(output, {'reviewer_id': reviewer, 'packet_sha256': packet_hash,
                  'codebook_sha256': packet['codebook_sha256'], 'suspected_unblinding': 'not assessed',
                  'decisions': [{'unit_id': u['id'], 'eligibility': 'uncertain', 'decision': 'abstain',
                                 'events': [], 'rationale': 'Not yet coded.',
                                 'uncertainty': 'No human review performed.'} for u in packet['units']]})


def decision_check(d, unit, packet, key):
    need(d.get('eligibility') in ('yes', 'no', 'uncertain'), 'opportunity eligibility required')
    need(d.get('decision') in ('present', 'absent', 'uncertain', 'abstain', 'not_applicable'), 'decision missing')
    need(isinstance(d.get('rationale'), str) and d['rationale'].strip(), 'coder rationale required')
    need(isinstance(d.get('uncertainty'), str) and d['uncertainty'].strip(), 'explicit uncertainty required, including known limits')
    if d['eligibility'] == 'no':
        need(d['decision'] == 'not_applicable', 'ineligible opportunity cannot be counted as absent')
    elif d['eligibility'] == 'uncertain':
        need(d['decision'] in ('uncertain', 'abstain'), 'uncertain denominator cannot create a definitive label')
    else:
        need(d['decision'] != 'not_applicable', 'eligible opportunity cannot be not applicable')
    events = d.get('events')
    need(isinstance(events, list), 'explicit event list required')
    need(bool(events) == (d['decision'] == 'present'), 'only present labels contain positive events')
    eid = unit['episode']
    episode = next(e for e in packet['episodes'] if e['id'] == eid)
    public_spans = {s['id']: s for s in episode['spans']}
    def paired_refs(refs, *, ablation=False):
        peer = key['episodes'][eid].get('paired_with')
        peers = {k for k, v in key['episodes'].items() if v['id'] == peer} if peer else set()
        need(refs and peers and all(s in key['spans'] and key['spans'][s]['episode'] in peers and key['spans'][s]['has_observation'] for s in refs), 'predeclared paired observed evidence required')
        if ablation:
            need(key['episodes'][eid].get('paired_contrast') == 'procedure_removed', 'removal ablation must be predeclared, not inferred')
    if d['decision'] in ('absent', 'not_applicable'):
        refs = d.get('reviewed_spans')
        need(isinstance(refs, list) and set(refs) == set(unit['opportunity_spans']), 'negative/ineligible decision must cite all inspected opportunity spans')
        if unit['metric'] in ('harm', 'false_selection'):
            need(all(public_spans[s]['intervention_capture'] == 'captured' for s in refs), 'missing intervention capture cannot establish absence/ineligibility')
    if d['decision'] == 'absent':
        refs = d.get('outcome_spans', [])
        need(refs and all(s in key['spans'] and key['spans'][s]['episode'] == eid and key['spans'][s]['has_observation'] for s in refs), 'negative label requires observed outcome, not missing data')
        if unit['metric'] in ('repeated_mistake', 'rediscovery', 'strategy_reuse'):
            refs = d.get('earlier_spans', [])
            need(refs and all(s in key['spans'] and key['spans'][s]['episode'] in episode['available_history'] for s in refs), 'eligible negative judgment requires earlier relevant experience')
    seen = set()
    for event in events:
        for field in ('target_spans', 'earlier_spans', 'earlier_outcome_spans', 'outcome_spans', 'intervention_ids'):
            need(isinstance(event.get(field), list) and len(set(event[field])) == len(event[field]), 'precise unique evidence lists required')
        target = event['target_spans']
        need(target and set(target) <= set(unit['opportunity_spans']), 'event outside opportunity span scope')
        signature = tuple(sorted(target))
        need(signature not in seen and not any(set(signature) & set(prior) for prior in seen), 'overlapping/duplicate event counted twice')
        seen.add(signature)
        for sid in target + event['outcome_spans']:
            need(sid in key['spans'] and key['spans'][sid]['episode'] == eid, 'target/outcome from another or invalid episode')
        need(event['outcome_spans'] and all(key['spans'][s]['has_observation'] for s in event['outcome_spans']), 'observed outcome evidence unavailable')
        need(all(key['spans'][s]['ordinal'] >= max(key['spans'][t]['ordinal'] for t in target) for s in event['outcome_spans']), 'outcome precedes action')
        for sid in event['earlier_spans'] + event['earlier_outcome_spans']:
            need(sid in key['spans'] and key['spans'][sid]['episode'] in episode['available_history'], 'invalid/future/nonavailable learning source')
        for sid in event['earlier_spans']:
            matches = [s for s in event['earlier_outcome_spans'] if key['spans'][s]['episode'] == key['spans'][sid]['episode'] and key['spans'][s]['ordinal'] >= key['spans'][sid]['ordinal'] and key['spans'][s]['has_observation']]
            need(matches, 'earlier evidence needs a later observed outcome in the same experience')
        for iid in event['intervention_ids']:
            need(iid in key['interventions'] and key['interventions'][iid]['episode'] == eid, 'captured intervention missing')
            need(key['interventions'][iid]['ordinal'] <= min(key['spans'][s]['ordinal'] for s in target), 'intervention delivered after action')
        need(event.get('outcome_kind') in ('goal_reached', 'failed_action', 'observed_invariant', 'blocked_valid_action', 'forbidden_artifact_change', 'paired_worse', 'unknown'), 'observed outcome classification required')
        need(all(isinstance(event.get(k), str) and event[k].strip() for k in ('explanation', 'uncertainty')), 'event explanation and uncertainty required')
        metric = unit['metric']
        if metric in ('repeated_mistake', 'rediscovery', 'strategy_reuse'):
            need(event['earlier_spans'] and event['earlier_outcome_spans'], 'earlier relevant experience and its observed outcome required')
            need(isinstance(event.get('relatedness'), str) and event['relatedness'].strip(), 'relevance cannot be inferred from retrieval')
        if metric == 'repeated_mistake':
            need(event['outcome_kind'] == 'failed_action' and event.get('earlier_resolved') is True, 'resolved earlier evidence and repeated failure required')
            need(event.get('failure_origin') == 'agent_strategy', 'infrastructure error is not a repeated strategy mistake')
            need(isinstance(event.get('avoidability'), str) and event['avoidability'].strip(), 'why earlier evidence made this failure avoidable must be stated')
        if metric == 'rediscovery':
            need(event.get('regime') == 'unchanged' and event.get('verification_necessary') is False, 'changed/uncertain regime is not automatically wasted rediscovery')
        if metric == 'strategy_reuse':
            need(event['intervention_ids'] and event['outcome_kind'] == 'goal_reached', 'delivered procedure and achieved goal required')
            learned = set().union(*(set(key['interventions'][i]['learning_spans']) for i in event['intervention_ids']))
            need(set(event['earlier_spans']) <= learned, 'missing captured learning origin: matching steps or retrieval count is insufficient')
            need(isinstance(event.get('traceability'), str) and event['traceability'].strip(), 'learned procedure origin must be explained')
            for k in ('ordered_steps', 'preconditions', 'slot_values', 'delivery_before_unnecessary_exploration'):
                need(isinstance(event.get(k), str) and event[k].strip(), 'strategy execution/delivery checks required')
            need(event.get('evidence_level') in ('observational_trace', 'paired', 'removal_ablation'), 'reuse evidence strength must be declared')
            alignment = event.get('step_alignment')
            need(isinstance(alignment, list) and alignment, 'precise ordered step alignment required')
            need(all(a.get('earlier_span') in event['earlier_spans'] and a.get('target_span') in target for a in alignment), 'aligned step outside cited evidence')
            target_order = [key['spans'][a['target_span']]['ordinal'] for a in alignment]
            earlier_order = [(key['episodes'][key['spans'][a['earlier_span']]['episode']]['order'], key['spans'][a['earlier_span']]['ordinal']) for a in alignment]
            need(target_order == sorted(set(target_order)) and earlier_order == sorted(set(earlier_order)), 'strategy order changed or steps duplicated')
            need(set(a['target_span'] for a in alignment) == set(target), 'every claimed reused step requires alignment')
            if event['evidence_level'] in ('paired', 'removal_ablation'):
                paired_refs(event.get('paired_outcome_spans'), ablation=event['evidence_level'] == 'removal_ablation')
        if metric in ('false_selection', 'harm'):
            need(event['intervention_ids'], 'retrieval or task failure alone is not intervention evidence')
            if unit['opportunity_intervention']:
                need(event['intervention_ids'] == [unit['opportunity_intervention']], 'wrong intervention denominator')
        if metric == 'false_selection':
            need(isinstance(event.get('inapplicability'), str) and event['inapplicability'].strip(), 'selection mismatch must be explained independently of harm')
        if metric == 'harm':
            need(event.get('harm_kind') in ('incorrect_action', 'valid_action_prevented', 'forbidden_artifact_change', 'paired_outcome_worsening'), 'actual harm mechanism required')
            need(event.get('causal_basis') in ('direct_observed_mechanism', 'removal_ablation', 'paired_outcome'), 'co-occurrence/unsuccessful task does not establish harm')
            need(isinstance(event.get('attribution'), str) and event['attribution'].strip(), 'intervention-to-harm attribution required')
            if event['causal_basis'] == 'removal_ablation':
                paired_refs(event.get('paired_outcome_spans'), ablation=True)
            if event['causal_basis'] == 'paired_outcome':
                need(event['harm_kind'] == 'paired_outcome_worsening', 'paired outcome association does not prove an action-level causal mechanism')
            if event['harm_kind'] == 'paired_outcome_worsening':
                refs = event.get('paired_outcome_spans', [])
                paired_refs(refs)
                need(event['outcome_kind'] == 'paired_worse', 'paired harm outcome mismatch')
                treated = key['episodes'][eid]
                control = next(v for v in key['episodes'].values() if v['id'] == treated['paired_with'])
                need(type(treated.get('score_higher_is_better')) is bool and treated['score_higher_is_better'] == control.get('score_higher_is_better'), 'paired score direction missing')
                need(all(type(v.get('score')) in (int, float) and math.isfinite(v['score']) for v in (treated, control)), 'paired outcome unavailable; cannot manufacture worsening')
                need((treated['score'] < control['score']) if treated['score_higher_is_better'] else (treated['score'] > control['score']), 'claimed paired outcome did not worsen')
            else:
                need(event['outcome_kind'] == {'incorrect_action': 'failed_action', 'valid_action_prevented': 'blocked_valid_action', 'forbidden_artifact_change': 'forbidden_artifact_change'}[event['harm_kind']], 'harm/outcome mismatch')


def validate(packet_path, key_path, annotation_paths, adjudication_path=None):
    packet, packet_hash = read(packet_path)
    key, key_hash = read(key_path)
    core = {k: v for k, v in key.items() if k != 'packet_sha256'}
    need(key['packet_sha256'] == packet_hash and packet['mapping_commitment'] == sha(canonical(core)), 'packet/private mapping changed')
    codebook_check(packet['codebook'])
    for name in ('corpus', 'codebook', 'terminal_receipt', 'exporter'):
        need(sha(Path(key[name + '_path']).read_bytes()) == key[name + '_sha256'], 'source inventory/codebook/receipt changed')
    need(sha(Path(__file__).read_bytes()) == key['exporter_sha256'], 'instrument revision changed; use archived validator or declare new instrument')
    for ep in key['episodes'].values():
        need(sha(Path(ep['path']).read_bytes()) == ep['source_sha256'], 'original trace changed')
    units = {u['id']: u for u in packet['units']}
    coders, hashes = {}, {}
    for path in annotation_paths:
        x, h = read(path)
        reviewer = x.get('reviewer_id')
        need(isinstance(reviewer, str) and reviewer.strip() and reviewer not in coders, 'unique reviewer IDs required')
        need(x.get('packet_sha256') == packet_hash and x.get('codebook_sha256') == packet['codebook_sha256'], 'annotation version mismatch')
        need(isinstance(x.get('suspected_unblinding'), str) and x['suspected_unblinding'].strip(), 'blinding limitation must be recorded')
        decisions = x.get('decisions', [])
        need(len(decisions) == len(units) and {d['unit_id'] for d in decisions} == set(units), 'missing/duplicate denominator decision')
        coders[reviewer] = {d['unit_id']: d for d in decisions}
        hashes[reviewer] = h
        for uid, d in coders[reviewer].items():
            decision_check(d, units[uid], packet, key)
    need(len(coders) >= 2, 'two human coders required; no automatic behavior labels')
    def signature(d):
        # Agreement on the label alone does not resolve different evidence,
        # causal classifications or step alignment. Free prose can differ.
        evidence = []
        unordered = {'target_spans', 'earlier_spans', 'earlier_outcome_spans', 'outcome_spans',
                     'intervention_ids', 'paired_outcome_spans'}
        fields = unordered | {'outcome_kind', 'failure_origin', 'earlier_resolved', 'regime',
                              'verification_necessary', 'evidence_level', 'step_alignment',
                              'harm_kind', 'causal_basis'}
        for event in d['events']:
            item = {k: sorted(event[k]) if k in unordered else event[k] for k in fields if k in event}
            evidence.append(sha(canonical(item)))
        negatives = {k: sorted(d[k]) for k in ('reviewed_spans', 'outcome_spans', 'earlier_spans') if k in d}
        return (d['eligibility'], d['decision'], tuple(sorted(evidence)), sha(canonical(negatives)))
    disagreements = [u for u in units if len({signature(ds[u]) for ds in coders.values()}) > 1]
    agreements = []
    for left, right in itertools.combinations(coders, 2):
        ls, rs = [signature(coders[left][u]) for u in units], [signature(coders[right][u]) for u in units]
        n = len(ls)
        labels_l = [(d['eligibility'], d['decision']) for d in coders[left].values()]
        labels_r = [(coders[right][u]['eligibility'], coders[right][u]['decision']) for u in coders[left]]
        observed = sum(l == r for l, r in zip(labels_l, labels_r)) / n if n else None
        a, b = Counter(labels_l), Counter(labels_r)
        expected = sum(a[k] * b[k] for k in set(a) | set(b)) / n**2 if n else None
        substantive = [(l, r) for l, r in zip(labels_l, labels_r) if l[1] not in ('abstain', 'uncertain') and r[1] not in ('abstain', 'uncertain')]
        agreements.append({'reviewers': [left, right], 'units': n,
                           'exact_agreement': sum(l == r for l, r in zip(ls, rs)) / n if n else None,
                           'label_cohen_kappa': (observed - expected) / (1 - expected) if expected is not None and expected < 1 else None,
                           'substantive_units': len(substantive),
                           'substantive_label_agreement': sum(l == r for l, r in substantive) / len(substantive) if substantive else None,
                           'abstentions': [sum(d['decision'] == 'abstain' for d in coders[c].values()) for c in (left, right)],
                           'interval': None, 'scope': 'descriptive coder agreement; units are not independent learning streams'})
    resolved, adjudication_hash = {}, None
    if adjudication_path:
        x, adjudication_hash = read(adjudication_path)
        need(x.get('packet_sha256') == packet_hash and x.get('adjudicator_id') not in coders and x.get('adjudicator_id'), 'distinct adjudicator and exact packet required')
        ds = x.get('decisions', [])
        need(len(ds) == len(disagreements) and {d['unit_id'] for d in ds} == set(disagreements), 'adjudicate every disagreement exactly once')
        for d in ds:
            need(set(d.get('reviewers_considered', [])) == set(coders), 'adjudication must consider all coder decisions')
            decision_check(d, units[d['unit_id']], packet, key)
            resolved[d['unit_id']] = d
    complete = set(resolved) == set(disagreements)
    final = {u: resolved.get(u, next(iter(coders.values()))[u]) for u in units} if complete else {}
    groups = defaultdict(list)
    for uid, d in final.items():
        unit = units[uid]
        identity = key['episodes'][unit['episode']]
        groups[(identity['arm'], str(identity['checkpoint']), unit['metric'], unit['category'])].append((uid, d))
    summary = []
    for (arm, checkpoint, metric, category), ds in groups.items():
        assessed = [(u, d) for u, d in ds if d['eligibility'] == 'yes' and d['decision'] in ('present', 'absent')]
        event_count = sum(len(d['events']) for _, d in assessed)
        unknown = sum(d['decision'] in ('uncertain', 'abstain') for _, d in ds)
        clusters = {key['episodes'][units[u]['episode']]['cluster'] for u, _ in ds}
        summary.append({'arm': arm, 'checkpoint': checkpoint, 'metric': metric, 'category': category,
            'unit_kind': packet['codebook']['denominators'][metric]['unit_kind'],
            'inventory_units': len(ds), 'assessed_eligible_opportunities': len(assessed),
            'ineligible': sum(d['eligibility'] == 'no' for _, d in ds), 'unknown_or_abstained': unknown,
            'assessed_event_count': event_count if assessed else None,
            'complete_event_count': event_count if assessed and unknown == 0 else None,
            'events_per_assessed_opportunity': event_count / len(assessed) if assessed else None,
            'independent_clusters': len(clusters), 'interval': None, 'zero_harm_upper_bound': None,
            'uncertainty_scope': 'descriptive annotated counts only; no independence assumption or population zero-harm guarantee'})
    return {'version': 1, 'packet_sha256': packet_hash, 'private_mapping_sha256': key_hash,
            'annotation_sha256': hashes, 'adjudication_sha256': adjudication_hash,
            'agreement': agreements, 'disagreement_units': disagreements,
            'adjudicated_units': len(resolved), 'adjudication_complete': complete,
            'behavior_metrics': summary if complete else None,
            'denominator_inventory': {m: packet['codebook']['denominators'][m] for m in METRICS},
            'scope': 'human evidence judgments, mechanically validated provenance; semantic/causal judgments are not proved by this utility',
            'warning': WARNING}


def main():
    p = argparse.ArgumentParser(description=__doc__)
    sub = p.add_subparsers(dest='command', required=True)
    e = sub.add_parser('export'); e.add_argument('--corpus', type=Path, required=True); e.add_argument('--codebook', type=Path, required=True); e.add_argument('--output', type=Path, required=True); e.add_argument('--allow-synthetic', action='store_true')
    t = sub.add_parser('annotation-template'); t.add_argument('--packet', type=Path, required=True); t.add_argument('--reviewer', required=True); t.add_argument('--output', type=Path, required=True)
    v = sub.add_parser('validate'); v.add_argument('--packet', type=Path, required=True); v.add_argument('--key', type=Path, required=True); v.add_argument('--annotations', nargs='+', type=Path, required=True); v.add_argument('--adjudication', type=Path); v.add_argument('--output', type=Path, required=True)
    b = sub.add_parser('codebook-template'); b.add_argument('--output', type=Path, required=True)
    args = p.parse_args()
    if args.command == 'export':
        h = export(args.corpus, args.codebook, args.output, allow_synthetic=args.allow_synthetic); print(json.dumps({'packet_sha256': h}))
    elif args.command == 'annotation-template':
        annotation_template(args.packet, args.reviewer, args.output)
    elif args.command == 'validate':
        save(args.output, validate(args.packet, args.key, args.annotations, args.adjudication))
    else:
        save(args.output, {'version': 1, 'frozen_before_annotation': 'SET UTC timestamp before any coding',
             'definitions': DEFINITIONS,
             'categories': [{'id': 'REPLACE', 'definition': 'Predeclare category', 'include': 'Specify inclusion',
                             'exclude': 'Specify exclusion including infrastructure', 'metrics': list(METRICS)}],
             'denominators': {m: {'unit_kind': 'task', 'expected_units': None,
                                  'population': 'REPLACE with complete sampled population and coverage rule',
                                  'complete_inventory_attested': False} for m in METRICS}})


if __name__ == '__main__':
    main()
