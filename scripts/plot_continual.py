#!/usr/bin/env python3
"""Plot an analyzed continual-learning report; no model calls or generated data.

Usage: python scripts/plot_continual.py /private/run/report.json --out /private/run/figures
Use --test-only solely when checking the renderer on synthetic unit-test fixtures.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import re
import tempfile


def number(value):
    if value is None:
        return math.nan
    if type(value) not in (int, float) or not math.isfinite(value):
        raise ValueError("measurements must be finite numbers or explicit null")
    return value


def validate(report):
    audit = report.get("audit", {})
    if audit.get("missing") != 0 or not report.get("summary"):
        raise ValueError("only complete analyzer reports with measurements can be plotted")
    rows = report["summary"]
    seen = set()
    for row in rows:
        key = (row["panel"], row["arm"], row["exposures"])
        if key in seen:
            raise ValueError("duplicate panel/arm/checkpoint summary")
        seen.add(key)
        if type(row["exposures"]) is not int or row["exposures"] < 0:
            raise ValueError("invalid prior exposure count")
        if type(row["n"]) is not int or row["n"] <= 0:
            raise ValueError("positive observed evaluation count required")
        for field in ("reward", "input_tokens", "output_tokens", "cache_read_tokens",
                      "cache_write_tokens", "tool_calls", "training_plus_panel_cost"):
            value = number(row[field])
            if math.isfinite(value) and value < 0:
                raise ValueError(f"negative {field}")
        if number(row["reward"]) > 1:
            raise ValueError("reward must use the analyzer's [0,1] scale")
    for entry in report.get("paired_all_in_effects", []):
        effect = entry["effects"]["matched_workload_net_cost_savings_usd"]
        number(effect["estimate"])
        if type(effect["clusters"]) is not int or effect["clusters"] <= 0:
            raise ValueError("effect must declare independent cluster count")
        interval = effect.get("ci95")
        if interval is not None:
            if effect["clusters"] < 2 or len(interval) != 2 or not math.isfinite(number(effect["estimate"])):
                raise ValueError("interval needs at least two clusters and two bounds")
            lo, hi = map(number, interval)
            if not math.isfinite(lo) or not math.isfinite(hi) or lo > hi:
                raise ValueError("invalid interval")
    return rows


def render(report, output, *, test_only=False):
    rows = validate(report)
    os.environ.setdefault("MPLCONFIGDIR", tempfile.mkdtemp(prefix="twice-plot-cache-"))
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    plt.rcParams.update({"font.size": 10, "axes.spines.top": False,
                         "axes.spines.right": False, "svg.fonttype": "none"})
    arms = sorted({r["arm"] for r in rows})
    colors = {arm: plt.get_cmap("tab10")(i % 10) for i, arm in enumerate(arms)}
    paths = []
    for panel in sorted({r["panel"] for r in rows}):
        panel_rows = [r for r in rows if r["panel"] == panel]
        checkpoints = sorted({r["exposures"] for r in panel_rows})
        fig, axes = plt.subplots(3, 2, figsize=(14, 12), layout="constrained")
        flat = axes.ravel()
        missing = [0] * 6

        def line(index, data, metric, label, color, style="-"):
            xs = [r["exposures"] for r in data]
            ys = [number(metric(r)) for r in data]
            missing[index] += sum(not math.isfinite(y) for y in ys)
            if any(math.isfinite(y) for y in ys):
                # NaN makes a visible gap; it never becomes zero or an interpolated point.
                flat[index].plot(xs, ys, marker="o", linestyle=style, color=color,
                                 linewidth=1.7, markersize=4, label=label)

        for arm in arms:
            data = sorted((r for r in panel_rows if r["arm"] == arm),
                          key=lambda r: r["exposures"])
            if not data:
                continue
            line(0, data, lambda r: r["reward"], arm, colors[arm])
            line(1, data, lambda r: (r["input_tokens"] + r["output_tokens"]
                 if r["input_tokens"] is not None and r["output_tokens"] is not None else None),
                 arm, colors[arm])
            line(2, data, lambda r: r["cache_read_tokens"], f"{arm}: read", colors[arm])
            line(2, data, lambda r: r["cache_write_tokens"], f"{arm}: write", colors[arm], "--")
            line(3, data, lambda r: r["tool_calls"], arm, colors[arm])
            line(4, data, lambda r: r["training_plus_panel_cost"], arm, colors[arm])

        entries = [e for e in report.get("paired_all_in_effects", []) if e["panel"] == panel]
        comparisons = sorted({(e.get("baseline", "unspecified"), e["arm"]) for e in entries})
        comparators = sorted({baseline for baseline, _ in comparisons})
        styles = ["-", "--", ":", "-."]
        for baseline, arm in comparisons:
            data = sorted((e for e in entries if e.get("baseline", "unspecified") == baseline
                           and e["arm"] == arm), key=lambda e: e["exposures"])
            line(5, data, lambda e: e["effects"]["matched_workload_net_cost_savings_usd"]["estimate"],
                 f"{arm} vs {baseline}", colors[arm], styles[comparators.index(baseline) % 4])
            for entry in data:
                effect = entry["effects"]["matched_workload_net_cost_savings_usd"]
                if effect.get("ci95") is not None:
                    flat[5].vlines(entry["exposures"], *effect["ci95"], colors=colors[arm], alpha=.45)
        if not entries:
            flat[5].text(.5, .5, "Paired all-in effects unavailable", ha="center", transform=flat[5].transAxes)

        titles = ["Frozen-panel reward", "Input + output tokens per evaluation attempt",
                  "Cache categories per evaluation attempt", "Native actions per evaluation attempt",
                  "Matched training + one frozen panel", "Paired net workload savings (baseline − arm)"]
        ylabels = ["Native reward [0,1]", "Tokens (cached input included once)",
                   "Tokens (breakdown; not added to input)", "Native action invocations",
                   "Rate-estimated cost (USD)", "Rate-estimated savings (USD)"]
        for i, ax in enumerate(flat):
            ax.set(title=titles[i], ylabel=ylabels[i], xlabel="Prior training experiences")
            ax.set_xticks(checkpoints)
            ax.grid(alpha=.2)
            if ax.lines:
                ax.legend(fontsize=8, loc="best")
            if missing[i]:
                ax.text(.01, .98, f"Unknown observations: {missing[i]} (omitted)",
                        transform=ax.transAxes, va="top", fontsize=8)
        flat[0].set_ylim(-.03, 1.03)
        flat[5].axhline(0, color="black", linewidth=.8, alpha=.6)
        counts = sorted({r["n"] for r in panel_rows})
        clusters = sorted({e["effects"]["matched_workload_net_cost_savings_usd"]["clusters"] for e in entries})
        cluster_label = "/".join(map(str, clusters)) if clusters else "not supplied"
        banner = "SYNTHETIC TEST ONLY — " if test_only else "Exploratory conditional pilot — "
        fig.suptitle(banner + panel + "\n" + str(report.get("inference_scope", "Scope not supplied"))
                     + f"\nEvaluation attempts per arm/checkpoint: {counts}; independent clusters: {cluster_label}. "
                     + "Intervals only when supplied for ≥2 clusters.", fontsize=12)
        fig.supxlabel("Measured checkpoints only. Learning/extraction included in workload costs; "
                      "each panel is charged once.\nRepeated evaluation-study spend and deployment break-even are different quantities. "
                      "No transfer or drift results inferred.", fontsize=9)
        stem = re.sub(r"[^a-zA-Z0-9_-]+", "-", panel).strip("-") or "panel"
        stem += "-" + hashlib.sha256(panel.encode()).hexdigest()[:8]
        for extension in ("png", "svg"):
            target = output / f"{stem}.{extension}"
            if target.exists():
                raise ValueError(f"refusing to overwrite {target}")
            fig.savefig(target, dpi=180)
            paths.append(str(target))
        plt.close(fig)
    return paths


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("report", type=Path)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--test-only", action="store_true")
    args = parser.parse_args()
    try:
        output = args.out.resolve()
        repo = Path(__file__).resolve().parent.parent
        if output.is_relative_to(repo):
            raise ValueError("figure output must be outside the source checkout")
        report = json.loads(args.report.read_text())
        validate(report)
        output.mkdir(parents=True, exist_ok=True)
        paths = render(report, output, test_only=args.test_only)
        metadata = {"source_report_sha256": hashlib.sha256(args.report.read_bytes()).hexdigest(),
                    "manifest_sha256": report.get("manifest_sha256"), "test_only": args.test_only,
                    "figures": paths, "scope": report.get("inference_scope")}
        (output / "figure-provenance.json").write_text(json.dumps(metadata, indent=2) + "\n")
        print(json.dumps(metadata))
    except (ValueError, KeyError, TypeError, OSError, ImportError) as exc:
        parser.exit(2, f"Cannot plot report: {exc}\n")


if __name__ == "__main__":
    main()
