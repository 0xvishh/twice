"""Synthetic transaction/grade/accounting integrity checks; no model calls."""
import copy
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from scripts.analyze_cohort_transactions import COUNT_FIELDS, digest, expected_tag, summarize


def event(identity, *, phase="acting", cost=.01, kind="completion"):
    return {"call_type": kind, "provider": "vertex_ai", "model": "PUBLIC_SYNTHETIC",
        "input_tokens": 10, "output_tokens": 3, "reasoning_tokens": 1,
        "cached_input_tokens": 0, "total_tokens": 13, "cost_usd": cost,
        "metadata": {"transport_attempt_id": identity, "phase": phase,
                     "candidate_output_tokens": 2}}


def fixture():
    specs = []
    for k in (0, 1, 2):
        if k:
            for arm in ("none", "beliefs"):
                specs.append(dict(arm=arm, phase="learn", branch="carry", exposures=k,
                                  instance={"index": k+10, "id": f"PUBLIC_TRAIN_{k}"}))
        for arm in ("none", "beliefs"):
            for index in (3, 7):
                specs.append(dict(arm=arm, phase="eval", branch="carry", exposures=k,
                                  instance={"index": index, "id": f"PUBLIC_PANEL_{index}"}))
    for index in (3, 7):
        specs.append(dict(arm="beliefs", phase="eval", branch="memory_removed", exposures=2,
                          instance={"index": index, "id": f"PUBLIC_PANEL_{index}"}))
    plan = {"kind": "twice-derived-cohort-transactions-v1", "arms": ["none", "beliefs"],
        "checkpoints": [0, 1, 2], "expected_trials": specs,
        "configuration": {"model": "PUBLIC_SYNTHETIC"},
        "inference_scope": "one synthetic latent population; no independent-world CI"}
    plan["plan_sha256"] = digest(plan)
    counters = {a: {k: 0 for k in COUNT_FIELDS} for a in plan["arms"]}
    states = {a: "a"*64 for a in plan["arms"]}
    captured = {a: {} for a in plan["arms"]}
    records = []
    for number, spec in enumerate(specs):
        arm, k = spec["arm"], spec["exposures"]
        before, after = states[arm], states[arm]
        row = dict(trial=expected_tag(number, spec), plan_sha256=plan["plan_sha256"],
            **copy.deepcopy(spec), status="ok", task_status="completed", native_reward=1,
            reward=1, success=True, learner_commit=False, learning_rollback=False,
            rollback_verified=False, trace_sha256="f"*64,
            evaluator_outcomes_supplied_to_learner=False,
            usage_events={"acting": [event(f"actor/{number}")], "retrieval": [], "learning": []},
            learning={"wall_s": 0})
        if spec["phase"] == "learn":
            counters[arm][COUNT_FIELDS[0]] += 1
            row["learning"]["wall_s"] = 1
            if arm == "beliefs":
                row.update(status="learner_contract_failure" if k == 1 else "actor_contract_failure",
                           native_reward=1 if k == 1 else None, reward=1 if k == 1 else None,
                           success=True if k == 1 else None,
                           task_status="completed" if k == 1 else "failed",
                           learning_rollback=True, rollback_verified=True)
                if k == 1:
                    counters[arm][COUNT_FIELDS[1]] += 1
                    row["usage_events"]["learning"] = [event(f"writer/{number}", phase="learning")]
            else:
                counters[arm][COUNT_FIELDS[1]] += 1
                counters[arm][COUNT_FIELDS[2]] += 1
                after = ("b" if k == 1 else "c")*64
                row.update(learner_commit=True, candidate_after_sha256=after)
                states[arm] = after
        else:
            captured[arm].setdefault(str(k), {**counters[arm], "state_sha256": digest({"snapshot": states[arm]}),
                                            "fingerprint_sha256": states[arm]})
            selected = captured[arm]["0" if spec["branch"] == "memory_removed" else str(k)]
            before = after = selected["fingerprint_sha256"]
            row["checkpoint_state_sha256"] = selected["state_sha256"]
        row.update(state_before_sha256=before, state_after_sha256=after, **counters[arm])
        records.append(row)
    receipt = {"status": "completed", "plan_sha256": plan["plan_sha256"],
        "completed_trials": len(records), "full_declared_schedule": True,
        "checkpoint_counts": captured, "learning_counts": counters}
    return plan, records, receipt


def partial_receipt(plan, rows, *, active=None, captured=None, usage=None):
    if active is None and len(rows) < len(plan["expected_trials"]):
        active = expected_tag(len(rows), plan["expected_trials"][len(rows)])
    if captured is None:
        captured = {}
        for row in rows:
            if row["phase"] == "eval" and row["branch"] == "carry":
                captured.setdefault(row["arm"], {})[str(row["exposures"])] = {
                    **{field: row[field] for field in COUNT_FIELDS},
                    "state_sha256": row["checkpoint_state_sha256"],
                    "fingerprint_sha256": row["state_before_sha256"]}
    return {"status": "failed", "plan_sha256": plan["plan_sha256"], "trial": active,
        "completed_trials": len(rows), "checkpoint_counts": captured, "usage": usage or {}}


class TransactionAggregateTests(unittest.TestCase):
    def test_writer_grade_survives_rollback_and_counts_distinguish_failures(self):
        plan, records, receipt = fixture()
        result = summarize(plan, records, completion=receipt)
        self.assertTrue(result["full_declared_schedule"])
        self.assertEqual(result["coverage"]["recorded_assignments"], 18)
        self.assertEqual(result["coverage"]["native_graded_assignments"], 17)
        self.assertEqual(result["coverage"]["actor_contract_failures"], 1)
        self.assertEqual(result["coverage"]["learner_contract_failures"], 1)
        self.assertEqual(result["exposure_counts"]["beliefs"], dict(zip(COUNT_FIELDS, (2, 1, 0))))
        self.assertEqual(result["exposure_counts"]["none"], dict(zip(COUNT_FIELDS, (2, 2, 2))))
        self.assertIsNone(result["confidence_intervals"])

    def test_native_task_loss_is_valid_grade_and_can_commit_learning(self):
        plan, records, receipt = fixture()
        row = next(r for r in records if r["phase"] == "learn" and r["arm"] == "none")
        row.update(status="task_failed", native_reward=-2, reward=-2, success=False)
        result = summarize(plan, records, completion=receipt)
        self.assertEqual(result["exposure_counts"]["none"][COUNT_FIELDS[2]], 2)

    def test_full_assigned_panel_with_actor_failure_has_no_available_case_mean(self):
        plan, records, receipt = fixture()
        row = next(r for r in records if r["phase"] == "eval" and r["arm"] == "beliefs" and r["exposures"] == 1)
        row.update(status="actor_contract_failure", task_status="failed", native_reward=None,
                   reward=None, success=None)
        result = summarize(plan, records, completion=receipt)
        panel = next(p for p in result["panels"] if p["arm"] == "beliefs"
                     and p["assigned_learning_opportunities"] == 1)
        self.assertTrue(panel["complete_assignment_panel"])
        self.assertFalse(panel["complete_native_grade_panel"])
        self.assertIsNone(panel["mean_native_information_gain_bits"])
        self.assertIsNone(panel["native_success_rate"])
        self.assertEqual(panel["task_completion_rate"], .5)
        self.assertEqual(panel["actor_contract_failure_rate"], .5)
        contrast = next(p for p in result["contrasts"] if p["arm"] == "beliefs"
                        and p["assigned_learning_opportunities"] == 1)
        self.assertIsNone(contrast["none_adjusted_cold_change_bits"])

    def test_partial_empty_panels_do_not_produce_means_rates_or_ci(self):
        plan, records, _ = fixture()
        receipt = partial_receipt(plan, records[:1], active="setup-fixture")
        result = summarize(plan, records[:1], failure=receipt)
        self.assertEqual(result["coverage"]["recorded_assignments"], 1)
        self.assertTrue(all(p["mean_native_information_gain_bits"] is None for p in result["panels"]))
        self.assertTrue(all(p["task_completion_rate"] is None for p in result["panels"]))
        self.assertTrue(all(p["none_adjusted_cold_change_bits"] is None for p in result["contrasts"]))

    def test_unrecorded_terminal_eval_capture_checked_without_grade(self):
        plan, _, _ = fixture()
        captured = {"none": {"0": {**dict.fromkeys(COUNT_FIELDS, 0), "state_sha256": "e"*64,
                                    "fingerprint_sha256": "a"*64}}}
        result = summarize(plan, [], failure=partial_receipt(plan, [], captured=captured))
        self.assertEqual(result["coverage"]["terminal_unrecorded_trial"], 1)
        self.assertEqual(result["coverage"]["native_graded_assignments"], 0)

    def test_failed_learning_must_prove_rollback_and_no_state_leak(self):
        for change in ({"state_after_sha256": "d"*64}, {"rollback_verified": False},
                       {"learning_rollback": False}, {"learner_commit": True},
                       {"candidate_after_sha256": "d"*64}):
            plan, records, receipt = fixture()
            row = next(r for r in records if r["status"] == "learner_contract_failure")
            row.update(change)
            with self.assertRaises(ValueError): summarize(plan, records, completion=receipt)

    def test_snapshot_digest_and_runtime_fingerprint_have_distinct_roles(self):
        plan, records, receipt = fixture()
        checkpoint = receipt["checkpoint_counts"]["none"]["0"]
        self.assertNotEqual(checkpoint["state_sha256"], checkpoint["fingerprint_sha256"])
        self.assertEqual(records[0]["checkpoint_state_sha256"], checkpoint["state_sha256"])
        self.assertEqual(records[0]["state_before_sha256"], checkpoint["fingerprint_sha256"])
        summarize(plan, records, completion=receipt)
        records[0]["checkpoint_state_sha256"] = checkpoint["fingerprint_sha256"]
        with self.assertRaises(ValueError): summarize(plan, records, completion=receipt)

    def test_next_transaction_and_checkpoint_cannot_use_failed_candidate(self):
        plan, records, receipt = fixture()
        row = next(r for r in records if r["status"] == "actor_contract_failure")
        row.update(state_before_sha256="d"*64, state_after_sha256="d"*64)
        with self.assertRaises(ValueError): summarize(plan, records, completion=receipt)
        plan, records, receipt = fixture()
        receipt["checkpoint_counts"]["beliefs"]["1"]["fingerprint_sha256"] = "d"*64
        with self.assertRaises(ValueError): summarize(plan, records, completion=receipt)

    def test_false_candidate_commit_and_grade_alias_rejected(self):
        plan, records, receipt = fixture()
        row = next(r for r in records if r["learner_commit"])
        row["candidate_after_sha256"] = "d"*64
        with self.assertRaises(ValueError): summarize(plan, records, completion=receipt)
        row["candidate_after_sha256"] = row["state_after_sha256"]
        row["reward"] = 0
        with self.assertRaises(ValueError): summarize(plan, records, completion=receipt)

    def test_cumulative_counts_no_booleans_skips_or_success_cherry_picking(self):
        for field, value in ((COUNT_FIELDS[0], 0), (COUNT_FIELDS[1], 0), (COUNT_FIELDS[2], True)):
            plan, records, receipt = fixture()
            row = next(r for r in records if r["status"] == "learner_contract_failure")
            row[field] = value
            with self.assertRaises(ValueError): summarize(plan, records, completion=receipt)

    def test_checkpoint_k_is_assigned_not_committed_and_counts_are_historical(self):
        plan, records, receipt = fixture()
        receipt["checkpoint_counts"]["beliefs"]["1"][COUNT_FIELDS[0]] = 0
        with self.assertRaises(ValueError): summarize(plan, records, completion=receipt)

    def test_terminal_learning_counts_cannot_claim_unrecorded_commit(self):
        plan, records, receipt = fixture()
        receipt["learning_counts"]["beliefs"][COUNT_FIELDS[2]] = 1
        with self.assertRaises(ValueError): summarize(plan, records, completion=receipt)
        plan, records, receipt = fixture()
        receipt["checkpoint_counts"]["beliefs"]["1"][COUNT_FIELDS[2]] = 1
        with self.assertRaises(ValueError): summarize(plan, records, completion=receipt)

    def test_memory_removal_uses_cold_state_without_resetting_cumulative_counts(self):
        plan, records, receipt = fixture()
        result = summarize(plan, records, completion=receipt)
        removed = next(p for p in result["panels"] if p["branch"] == "memory_removed")
        self.assertTrue(removed["complete_native_grade_panel"])
        records[-1][COUNT_FIELDS[0]] = 0
        with self.assertRaises(ValueError): summarize(plan, records, completion=receipt)

    def test_eval_learning_commit_extraction_state_or_hidden_outcome_rejected(self):
        for change in ({"learner_commit": True}, {"learning": {"wall_s": 1}},
                       {"state_after_sha256": "d"*64}, {"evaluator_outcomes_supplied_to_learner": True}):
            plan, records, receipt = fixture();records[0].update(change)
            with self.assertRaises(ValueError): summarize(plan, records, completion=receipt)
        plan, records, receipt = fixture()
        records[0]["usage_events"]["learning"] = [event("FORBIDDEN_WRITER", phase="learning")]
        with self.assertRaises(ValueError): summarize(plan, records, completion=receipt)

    def test_actor_failure_cannot_fill_native_grade_with_zero_or_bool(self):
        for change in ({"native_reward": 0, "reward": 0, "success": False},
                       {"native_reward": True, "reward": True, "success": True}):
            plan, records, receipt = fixture()
            row = next(r for r in records if r["status"] == "actor_contract_failure");row.update(change)
            with self.assertRaises(ValueError): summarize(plan, records, completion=receipt)

    def test_measured_tokens_are_integer_not_bool_or_fractional_and_grade_keys_explicit(self):
        for value in (True, .5, -1):
            plan, records, receipt = fixture()
            records[0]["usage_events"]["acting"][0]["input_tokens"] = value
            with self.assertRaises(ValueError): summarize(plan, records, completion=receipt)
        plan, records, receipt = fixture()
        row = next(r for r in records if r["status"] == "actor_contract_failure")
        del row["native_reward"]
        with self.assertRaises(ValueError): summarize(plan, records, completion=receipt)

    def test_wrong_prefix_plan_or_terminal_scope_rejected(self):
        plan, records, receipt = fixture()
        for rows in (records[1:], [records[0], records[0]]):
            with self.assertRaises(ValueError): summarize(plan, rows, completion=receipt)
        for change in ({"plan_sha256": "wrong"}, {"full_declared_schedule": False},
                       {"completed_trials": 17}, {"status": "running"}):
            edited = dict(receipt, **change)
            with self.assertRaises(ValueError): summarize(plan, records, completion=edited)
        with self.assertRaises(ValueError): summarize(plan, records)
        with self.assertRaises(ValueError): summarize(plan, records, completion=receipt,
                                                       failure=partial_receipt(plan, records))

    def test_failure_native_usage_preserved_deduplicated_and_unknown_rpc_cost_null(self):
        plan, records, _ = fixture();rows=records[:1]
        usage = {"active": {"acting": [copy.deepcopy(rows[0]["usage_events"]["acting"][0]), event("failed/send", cost=None)],
                            "retrieval": [{"call_type": "memory_operation", "metadata": {"model_requests": None}}],
                            "learning": []}}
        result = summarize(plan, rows, failure=partial_receipt(plan, rows, active="setup-fixture", usage=usage))
        self.assertEqual(result["costs"]["unique_measured_sends"], 2)
        self.assertEqual(result["costs"]["categories"]["generation"]["fields"]["cost_usd"]["known_subtotal"], .01)
        self.assertIsNone(result["costs"]["all_in_rate_estimate_usd"])

    def test_uncorrelated_known_send_does_not_invent_actor_vs_writer_purpose(self):
        plan, _, _ = fixture()
        rows = {"acting": [event("known/uncorrelated", phase="unavailable")],
                "retrieval": [], "learning": [{"call_type": "memory_operation",
                                                   "metadata": {"model_requests": None}}]}
        result = summarize(plan, [], failure=partial_receipt(plan, [], active="setup-fixture", usage={"active": rows}))
        self.assertEqual(result["costs"]["by_purpose"]["unknown_generation_purpose"]["sends"], 1)
        self.assertNotIn("actor_generation", result["costs"]["by_purpose"])
        self.assertEqual(result["costs"]["by_measured_phase"]["unknown"]["known_usd_subtotal"], .01)
        self.assertIsNone(result["costs"]["all_in_rate_estimate_usd"])

    def test_matched_panel_comparison_requires_exact_instance_ids(self):
        plan, records, receipt = fixture()
        index = next(i for i, r in enumerate(records) if r["phase"] == "eval" and r["arm"] == "beliefs")
        plan["expected_trials"][index]["instance"]["id"] = "OTHER_PUBLIC_ID"
        records[index]["instance"]["id"] = "OTHER_PUBLIC_ID"
        plan["plan_sha256"] = digest({k: v for k, v in plan.items() if k != "plan_sha256"})
        receipt["plan_sha256"] = plan["plan_sha256"]
        for row in records:row["plan_sha256"] = plan["plan_sha256"]
        with self.assertRaises(ValueError): summarize(plan, records, completion=receipt)

    def test_safe_result_does_not_export_patient_action_prompt_or_gold(self):
        plan, records, receipt = fixture()
        records[0].update(action={"sql": "NEVER_EXPORT_RAW"}, native_prompt="NEVER_EXPORT_RAW",
                          native_outcome={"patient": "NEVER_EXPORT_RAW"})
        receipt["hidden"] = "NEVER_EXPORT_RAW"
        result = summarize(plan, records, completion=receipt)
        self.assertNotIn("NEVER_EXPORT_RAW", json.dumps(result))

    def test_cli_fresh_external_output_originals_unchanged_and_terminal_required(self):
        plan, records, receipt = fixture()
        with tempfile.TemporaryDirectory() as root:
            study = Path(root)/"private-study";study.mkdir()
            (study/"manifest.json").write_text(json.dumps(plan))
            (study/"records.jsonl").write_text("\n".join(json.dumps(r) for r in records))
            (study/"completion.json").write_text(json.dumps(receipt))
            original = {q.name: q.read_bytes() for q in study.iterdir()}
            command = [sys.executable, str(Path(__file__).with_name("analyze_cohort_transactions.py")), str(study), "--output"]
            external = Path(root)/"safe.json"
            result = subprocess.run(command+[str(external)], capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            safe = json.loads(external.read_text())
            self.assertEqual(safe["input_byte_hashes"]["manifest.json"], hashlib.sha256(original["manifest.json"]).hexdigest())
            self.assertEqual({q.name: q.read_bytes() for q in study.iterdir()}, original)
            self.assertNotEqual(subprocess.run(command+[str(external)], capture_output=True).returncode, 0)
            self.assertNotEqual(subprocess.run(command+[str(study/"bad.json")], capture_output=True).returncode, 0)
            (study/"completion.json").unlink()
            self.assertNotEqual(subprocess.run(command+[str(Path(root)/"nonterminal.json")], capture_output=True).returncode, 0)


if __name__ == "__main__":
    unittest.main()
