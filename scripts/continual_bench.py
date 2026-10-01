#!/usr/bin/env python3
"""Validate frozen continual-learning experiments and analyze measured JSONL records.

Standard library only. This does not run models or manufacture observations.
See docs/research/CONTINUAL_PROTOCOL.md and scripts/continual-bench.md.
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import math
import random
from collections import defaultdict
from pathlib import Path

METRICS = ("input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens",
           "model_calls", "tool_calls", "wall_s", "cost_usd")
STATUSES = {"ok", "task_failed", "timeout", "budget_exceeded", "infra_error"}


class InvalidExperiment(ValueError):
    pass


def require(condition, message):
    if not condition:
        raise InvalidExperiment(message)


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":"),
                                    allow_nan=False).encode()).hexdigest()


def is_hash(value):
    return isinstance(value, str) and len(value) == 64 and all(c in "0123456789abcdef" for c in value)


def finite(value):
    return type(value) in (int, float) and math.isfinite(value)


def validate_manifest(m, frozen=True):
    require(m.get("version") == 1, "manifest version must be 1")
    require(m.get("track") == "derived", "this checkpoint analyzer supports the derived track only; preserve official scoring upstream")
    for field in ("title", "model", "harness_revision", "dataset_revision", "inference_scope"):
        require(isinstance(m.get(field), str) and m[field].strip(), f"missing {field}")
    require(is_hash(m.get("protocol_sha256")), "protocol_sha256 must identify the preregistered protocol")
    require(is_hash(m.get("actor_config_sha256")), "actor configuration hash required")
    require("budget_usd" in m and (m["budget_usd"] is None or
            (finite(m["budget_usd"]) and m["budget_usd"] > 0)),
            "budget_usd must be a positive limit or explicit null for uncapped authorization")
    checkpoints = m.get("checkpoints", [])
    require(checkpoints and checkpoints[0] == 0 and all(type(k) is int and k >= 0 for k in checkpoints)
            and checkpoints == sorted(set(checkpoints)), "checkpoints must be sorted distinct exposure counts beginning at 0")
    require(type(m.get("repeats")) is int and m["repeats"] > 0, "positive repeat count required")
    arms = m.get("arms", [])
    require(len(arms) >= 2, "at least two real arms required")
    ids = [a.get("id") for a in arms]
    require(all(isinstance(x, str) and x for x in ids) and len(set(ids)) == len(ids), "duplicate or invalid arm id")
    require(m.get("baseline") in ids, "baseline must be an arm")
    require(all(x in ids and x != m["baseline"] for x in m.get("secondary_baselines", [])),
            "secondary comparison baselines must be registered distinct arms")
    for a in arms:
        require(is_hash(a.get("config_sha256")), f"arm {a['id']} configuration hash required")
        require(a.get("implementation") and type(a.get("persistent")) is bool,
                f"arm {a['id']} requires real implementation and persistence declaration")
    streams = m.get("streams", [])
    require(streams, "no streams")
    stream_ids = [s.get("id") for s in streams]
    require(all(isinstance(x, str) and x for x in stream_ids) and len(set(stream_ids)) == len(stream_ids), "invalid stream ids")
    # A different ID cannot hide a near duplicate or same-solution group across splits.
    train_groups, eval_groups = set(), set()
    roles = {}
    for s in streams:
        for f in ("cluster", "environment", "family", "order"):
            require(isinstance(s.get(f), (str, int)) and str(s[f]), f"stream {s['id']} missing {f}")
        panels = s.get("panels", {})
        require(panels and all(isinstance(p, str) and p for p in panels), "evaluation panel names required")
        learn = s.get("learn", [])
        require(len(learn) >= checkpoints[-1], f"stream {s['id']} insufficient experiences")
        all_instances = [("learn", x) for x in learn]
        for panel, instances in panels.items():
            require(instances, f"empty {panel} panel")
            all_instances += [(panel, x) for x in instances]
        seen = set()
        for role, x in all_instances:
            require(all(isinstance(x.get(f), str) and x[f] for f in ("id", "content_sha256", "split_group")), "instance identity/content/group required")
            require(is_hash(x["content_sha256"]), "instance content hash invalid")
            require(x["id"] not in seen, f"instance repeated in stream: {x['id']}")
            seen.add(x["id"])
            part = "learn" if role == "learn" else "eval"
            for key in (("id", x["id"]), ("content", x["content_sha256"]), ("group", x["split_group"])):
                require(key not in roles or roles[key] == part, f"train/eval leakage: {key}")
                roles[key] = part
            (train_groups if part == "learn" else eval_groups).add(x["split_group"])
    clusters = defaultdict(set)
    for s in streams:
        clusters[s["environment"]].add(s["cluster"])
    require(all(len(v) == 1 for v in clusters.values()), "orders of the same environment must share a resampling cluster")
    if frozen:
        require(m.get("manifest_sha256") == digest({k: v for k, v in m.items() if k != "manifest_sha256"}),
                "manifest not frozen, or changed after preregistration")
    return m


def expected_keys(m):
    keys = set()
    for s in m["streams"]:
        for a in m["arms"]:
            for k, x in enumerate(s["learn"][:m["checkpoints"][-1]], 1):
                keys.add((a["id"], s["id"], "learn", k, "learn", x["id"], 0))
            for k in m["checkpoints"]:
                for panel, xs in s["panels"].items():
                    for x in xs:
                        for repeat in range(m["repeats"]):
                            keys.add((a["id"], s["id"], "eval", k, panel, x["id"], repeat))
    return keys


def record_key(r):
    return tuple(r.get(k) for k in ("arm", "stream", "phase", "exposures", "panel", "instance", "repeat"))


def validate_records(m, records, complete=True):
    validate_manifest(m)
    arms = {a["id"]: a for a in m["arms"]}
    streams = {s["id"]: s for s in m["streams"]}
    expected, seen, snapshots = expected_keys(m), set(), {}
    spend = 0
    unknown_cost = False
    for i, r in enumerate(records):
        key = record_key(r)
        require(key in expected, f"record {i}: unregistered trial {key}")
        require(key not in seen, f"record {i}: duplicate trial {key}")
        seen.add(key)
        arm = arms[r["arm"]]
        require(r.get("manifest_sha256") == m["manifest_sha256"], f"record {i}: manifest mismatch")
        require(r.get("actor_config_sha256") == m["actor_config_sha256"], f"record {i}: actor config mismatch")
        require(r.get("arm_config_sha256") == arm["config_sha256"], f"record {i}: arm config mismatch")
        require(r.get("dataset_revision") == m["dataset_revision"], f"record {i}: dataset mismatch")
        require(r.get("status") in STATUSES, f"record {i}: invalid status")
        require(finite(r.get("reward")) and 0 <= r["reward"] <= 1, f"record {i}: reward must be finite in [0,1]")
        require("success" in r and (r["success"] is None or type(r["success"]) is bool), f"record {i}: success must be bool or null")
        require(r.get("status") != "infra_error" or not complete, "infrastructure failure: halt/repair before efficacy analysis, do not score as task failure")
        require(r["status"] not in {"timeout", "budget_exceeded"} or r["success"] is not True,
                "timeout/budget-limited task cannot be marked successful")
        require(r.get("measurement") == "observed", "modeled/estimated data cannot be analyzed as measured execution")
        for part in ("acting", "learning"):
            u = r.get(part)
            require(isinstance(u, dict), f"record {i}: {part} usage required")
            for metric in METRICS:
                require(metric in u and (u[metric] is None or (finite(u[metric]) and u[metric] >= 0)),
                        f"record {i}: {part}.{metric} must be measured nonnegative or explicit null")
                if "tokens" in metric or "calls" in metric:
                    require(u[metric] is None or type(u[metric]) is int, "token/call counters must be integers")
            if u["cost_usd"] is None:
                unknown_cost = True
            else:
                spend += u["cost_usd"]
        if r["phase"] == "eval":
            before, after = r.get("state_before_sha256"), r.get("state_after_sha256")
            require(is_hash(before) and before == after, f"record {i}: frozen evaluation state changed or missing hash")
            snap = (r["arm"], r["stream"], r["exposures"])
            require(snap not in snapshots or snapshots[snap] == before, "evaluation repeats/panels used different snapshots")
            snapshots[snap] = before
            require(all(v == 0 for v in r["learning"].values()), "frozen eval must do no learning (including missing accounting)")
        require(r.get("cluster") == streams[r["stream"]]["cluster"], "record resampling cluster mismatch")
    if m["budget_usd"] is not None:
        require(spend <= m["budget_usd"] + 1e-9, f"recorded experiment cost exceeds budget: {spend:g}")
    if complete:
        require(seen == expected, f"incomplete experiment: {len(expected-seen)} trials missing; no efficacy claims")
    return {"trials": len(seen), "missing": len(expected-seen), "known_spend_usd": spend,
            "cost_complete": not unknown_cost}


def total(rows, metric, parts=("acting", "learning")):
    vals = [r[p][metric] for r in rows for p in parts]
    return sum(vals) if all(v is not None for v in vals) else None


def mean_reward(rows):
    return sum(r["reward"] for r in rows) / len(rows)


def success_rate(rows):
    return sum(r["success"] for r in rows) / len(rows) if all(r["success"] is not None for r in rows) else None


def savings(baseline, arm):
    return 100 * (baseline - arm) / baseline if baseline is not None and arm is not None and baseline > 0 else None


def quantile(xs, q):
    xs = sorted(xs)
    t = (len(xs) - 1) * q
    lo, hi = math.floor(t), math.ceil(t)
    return xs[lo] * (hi - t) + xs[hi] * (t - lo) if hi != lo else xs[lo]


def cluster_interval(pairs, statistic, draws, seed):
    # Preserve entire within-cluster trajectories and paired arms in every draw.
    clusters = sorted(pairs)
    center = statistic([x for c in clusters for x in pairs[c]])
    if len(clusters) < 2 or center is None:
        return {"estimate": center, "ci95": None, "clusters": len(clusters)}
    rng = random.Random(seed)
    values = []
    for _ in range(draws):
        sample = [x for c in rng.choices(clusters, k=len(clusters)) for x in pairs[c]]
        value = statistic(sample)
        if value is not None:
            values.append(value)
    # Undefined ratio draws cannot be dropped silently.
    ci = [quantile(values, .025), quantile(values, .975)] if len(values) == draws else None
    return {"estimate": center, "ci95": ci, "clusters": len(clusters)}


def paired_effects(m, records, arm, k, panel, draws=10000, seed=1729):
    rows = [r for r in records if r["phase"] == "eval" and r["exposures"] == k and r["panel"] == panel]
    by = {(r["arm"], r["stream"], r["instance"], r["repeat"]): r for r in rows}
    pairs = defaultdict(list)
    for b in rows:
        if b["arm"] != m["baseline"]:
            continue
        a = by[(arm, b["stream"], b["instance"], b["repeat"])]
        pairs[b["cluster"]].append((b, a))
    effects = {
        "reward_gain": cluster_interval(pairs, lambda ps: sum(a["reward"]-b["reward"] for b, a in ps)/len(ps), draws, seed),
        "success_difference": cluster_interval(pairs, lambda ps: sum(a["success"]-b["success"] for b, a in ps)/len(ps)
                                               if all(a["success"] is not None and b["success"] is not None for b, a in ps) else None, draws, seed),
    }
    for metric in METRICS:
        effects[f"{metric}_savings_pct"] = cluster_interval(
            pairs, lambda ps, metric=metric: savings(total([b for b, _ in ps], metric),
                                                      total([a for _, a in ps], metric)), draws, seed)
    return effects


def paired_all_in_effects(m, records, arm, k, panel, draws=10000, seed=1729):
    """Matched training workload once plus this panel; includes extraction and failures.

    A cluster contributes its whole current/zero-checkpoint trajectory and training cost.
    This is a workload comparison, not an extrapolated deployment break-even calculation.
    """
    evals = [r for r in records if r["phase"] == "eval" and r["panel"] == panel]
    by = {(r["arm"], r["stream"], r["instance"], r["repeat"], r["exposures"]): r for r in evals}
    blocks = defaultdict(list)
    for b in evals:
        if b["arm"] == m["baseline"] and b["exposures"] == k:
            a = by[(arm, b["stream"], b["instance"], b["repeat"], k)]
            b0 = by[(m["baseline"], b["stream"], b["instance"], b["repeat"], 0)]
            a0 = by[(arm, b["stream"], b["instance"], b["repeat"], 0)]
            blocks[b["cluster"]].append((b, a, b0, a0))
    cluster_rows = {}
    for cluster, pairs in blocks.items():
        streams = {b["stream"] for b, _, _, _ in pairs}
        baseline_training = [r for r in records if r["phase"] == "learn" and r["stream"] in streams
                             and r["arm"] == m["baseline"] and r["exposures"] <= k]
        arm_training = [r for r in records if r["phase"] == "learn" and r["stream"] in streams
                        and r["arm"] == arm and r["exposures"] <= k]
        cluster_rows[cluster] = [{
            "n": len(pairs),
            "gain_change_sum": sum((a["reward"] - b["reward"]) - (a0["reward"] - b0["reward"])
                                   for b, a, b0, a0 in pairs),
            "baseline_cost": total(baseline_training + [b for b, _, _, _ in pairs], "cost_usd"),
            "arm_cost": total(arm_training + [a for _, a, _, _ in pairs], "cost_usd"),
        }]
    def cost_sum(xs, field):
        values = [x[field] for x in xs]
        return sum(values) if all(v is not None for v in values) else None
    def cost_delta(xs):
        baseline, learner = cost_sum(xs, "baseline_cost"), cost_sum(xs, "arm_cost")
        return baseline - learner if baseline is not None and learner is not None else None
    return {
        "reward_gain_change_from_zero": cluster_interval(
            cluster_rows, lambda xs: sum(x["gain_change_sum"] for x in xs) / sum(x["n"] for x in xs), draws, seed),
        "matched_workload_net_cost_savings_usd": cluster_interval(cluster_rows, cost_delta, draws, seed),
        "matched_workload_cost_savings_pct": cluster_interval(
            cluster_rows, lambda xs: savings(cost_sum(xs, "baseline_cost"), cost_sum(xs, "arm_cost")), draws, seed),
    }


def analyze(m, records, draws=10000):
    audit = validate_records(m, records)
    summary, effects, all_in = [], [], []
    for k in m["checkpoints"]:
        panels = sorted({p for s in m["streams"] for p in s["panels"]})
        for panel in panels:
            for arm in m["arms"]:
                rows = [r for r in records if r["phase"] == "eval" and r["arm"] == arm["id"]
                        and r["exposures"] == k and r["panel"] == panel]
                if not rows:
                    continue
                streams = {r["stream"] for r in rows}
                training = [r for r in records if r["phase"] == "learn" and r["stream"] in streams
                            and r["arm"] == arm["id"] and r["exposures"] <= k]
                sr = success_rate(rows)
                cost = total(rows, "cost_usd")
                training_cost = total(training, "cost_usd")
                item = {"arm": arm["id"], "exposures": k, "panel": panel, "n": len(rows),
                        "reward": mean_reward(rows), "success": sr,
                        **{metric: total(rows, metric) / len(rows) if total(rows, metric) is not None else None for metric in METRICS},
                        "cost_per_success": cost / sum(r["success"] for r in rows) if cost is not None and sr is not None and sr > 0 else None,
                        "training_workload_cost": training_cost,
                        "training_learning_overhead_cost": total(training, "cost_usd", ("learning",)),
                        "training_plus_panel_cost": training_cost + cost if training_cost is not None and cost is not None else None}
                summary.append(item)
                for comparator in [m["baseline"], *m.get("secondary_baselines", [])]:
                    if arm["id"] == comparator:
                        continue
                    comparison = dict(m, baseline=comparator)
                    effects.append({"arm": arm["id"], "baseline": comparator, "exposures": k, "panel": panel,
                                    "effects": paired_effects(comparison, records, arm["id"], k, panel, draws)})
                    all_in.append({"arm": arm["id"], "baseline": comparator, "exposures": k, "panel": panel,
                                   "effects": paired_all_in_effects(comparison, records, arm["id"], k, panel, draws)})
    warnings = ["Exploratory analysis: no automatic superiority/noninferiority verdict.",
                "Intervals are paired cluster bootstrap conditional on registered environments; orders are not new independent families.",
                "paired_effects costs concern frozen evaluation only; paired_all_in_effects includes matched training plus this panel.",
                "Training-plus-panel cost includes the matched training workload once; it is not deployment break-even or total study spend."]
    if not audit["cost_complete"]:
        warnings.append("Missing cost measurements: budget audit and all-in cost claims are unavailable.")
    if len({s["cluster"] for s in m["streams"]}) < 20:
        warnings.append("Few independent clusters: pilot only; intervals do not justify a broad product claim.")
    return {"manifest_sha256": m["manifest_sha256"], "inference_scope": m["inference_scope"],
            "audit": audit, "warnings": warnings, "summary": summary, "paired_effects": effects,
            "paired_all_in_effects": all_in}


def write_report(result, out):
    out.mkdir(parents=True, exist_ok=True)
    (out / "report.json").write_text(json.dumps(result, indent=2, allow_nan=False) + "\n")
    with (out / "checkpoints.csv").open("w") as f:
        writer = csv.DictWriter(f, fieldnames=list(result["summary"][0]))
        writer.writeheader()
        writer.writerows(result["summary"])
    lines = ["# Measured continual evaluation", "", *[f"- {w}" for w in result["warnings"]], "",
             "| Arm | Prior experiences | Panel | Trials | Reward | Success | Calls/attempt | Tokens/attempt | Cost/attempt |",
             "|---|---:|---|---:|---:|---:|---:|---:|---:|"]
    fmt = lambda x: "unknown" if x is None else f"{x:.4g}"
    for r in result["summary"]:
        # Input already includes cached-read tokens; cache categories are a breakdown.
        tokens = r["input_tokens"] + r["output_tokens"] if r["input_tokens"] is not None and r["output_tokens"] is not None else None
        lines.append(f"| {r['arm']} | {r['exposures']} | {r['panel']} | {r['n']} | {fmt(r['reward'])} | {fmt(r['success'])} | {fmt(r['tool_calls'])} | {fmt(tokens)} | {fmt(r['cost_usd'])} |")
    lines += ["", "Paired effect estimates and cluster intervals are in report.json. Null/unknown never means zero.", ""]
    (out / "report.md").write_text("\n".join(lines))


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("command", choices=("freeze", "validate", "analyze"))
    p.add_argument("manifest", type=Path)
    p.add_argument("--records", type=Path)
    p.add_argument("--out", type=Path)
    p.add_argument("--incomplete", action="store_true", help="audit partial records only; never analyze efficacy")
    p.add_argument("--draws", type=int, default=10000)
    args = p.parse_args()
    try:
        m = json.loads(args.manifest.read_text())
        if args.command == "freeze":
            require(args.out is not None and not args.out.exists(), "freeze requires a new --out manifest file")
            validate_manifest(m, frozen=False)
            m["manifest_sha256"] = digest({k: v for k, v in m.items() if k != "manifest_sha256"})
            args.out.write_text(json.dumps(m, indent=2) + "\n")
            print(m["manifest_sha256"])
            return
        validate_manifest(m)
        require(args.records is not None, "--records required")
        records = [json.loads(line) for line in args.records.read_text().splitlines() if line.strip()]
        if args.command == "validate":
            print(json.dumps(validate_records(m, records, not args.incomplete), indent=2))
        else:
            require(not args.incomplete, "partial runs may be audited, not analyzed")
            require(args.out is not None and args.draws >= 100, "--out and at least 100 draws required")
            result = analyze(m, records, args.draws)
            write_report(result, args.out)
            print(json.dumps(result["audit"], indent=2))
    except (InvalidExperiment, KeyError, TypeError, json.JSONDecodeError, OSError) as exc:
        p.exit(2, f"Invalid experiment: {exc}\n")


if __name__ == "__main__":
    main()
