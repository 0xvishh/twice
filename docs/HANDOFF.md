# Twice handoff

## Current instructions — 2026-10-01

**The user cancelled the large CL-Bench run. Do not resume it or start another
large experiment.** Read [research/ARCHITECTURE_SESSION_HANDOFF.md](research/ARCHITECTURE_SESSION_HANDOFF.md)
for the current audit, architecture challenges, validated adapter contracts,
minimum two-episode validation, preserved failures and next-session decisions.

Three completed cold trials and the interrupted fourth trial are preserved;
there had been zero training. Broad learning efficacy, transfer, retention,
strategy reuse and positive net savings remain unproven. The two-episode run
completed and passed adapter/grading/persisted state/frozen mechanics, with a
negative frozen task grade preserved. It establishes no learning benefit. Safe public evidence
and private raw evidence have separate preservation boundaries in the handoff.

The primary checkout passes the full 421-test check. Isolated v2 corrections are
preserved as a research patch with 35 passing core tests and known whole-suite
failures; they have not been merged into production. The current branch is
`claude/gracious-mendel-1agnus`. No PR is requested.

## Historical Claude handoff — retained for evidence only

Everything below is historical context, including obsolete merge instructions,
model restrictions, run plans and scoreboard claims. It is **not the current
execution plan**. The independent evidence audit corrects attribution, arithmetic
and overclaims. Current user instructions and the current architecture handoff
above take precedence. Do not blindly continue the historical open-work list.

Written 2026-10-01 from the Claude Code sessions that built this. Read this first, then CLAUDE.md, CONTRIBUTING.md and docs/ARCHITECTURE.md. Where this file and a numbered doc disagree, the numbered doc and the committed records win. Numbers here are copied from them.

## 1. What Twice is, and the bar

Twice is an open-source (Apache-2.0) experience layer for AI agents that act. It learns from what agents did (failures, the fixes that really cleared them, what the user taught) and changes behavior at hook points: it delivers context, steers, or denies a call before it runs. The npm package name is `twice-ai` (not yet published).

The founder's standard, in their words: beat Mem0 and Supermemory by "a looooot", "mind boggling, not ties or lil better", "we need to be actually goated af". The result has to justify a separate company. Equally important: **do not game benchmarks, and report losses honestly.** The founder has rejected incremental results ("phase 3 results are shit") and asked for rebuilds and research over tuning. Redesign freely if a measurement says to.

## 2. Hard rules (security, process, spend)

- **Models:** use Opus 5.5 or Sonnet 5.5 for tests and real-agent runs. **Never Fable** (too expensive; the founder corrected this once already). Haiku 4.5 is the cheap LLM-tier agent in the lab.
- **Credentials:** never ask the user to paste keys into chat. They go in the environment settings as variables (e.g. `GEMINI_API_KEY`). Check recorded tapes for keys before committing. Only simulated data in the repo; never add real transcripts.
- **Safety invariants:** text the agent read never becomes authority. Only `user-said` (attested channel) and `observed-outcome` events may create lessons; `user-said-unattested` and `agent-relayed` are candidates only. LLM judgments may only escalate, never allow. Unsafe fixes are never delivered. Rewrite, block and proactive steer need `twice approve`.
- **Determinism:** no `Math.random` or `Date.now` in derivation, decisions or the lab; seeded PRNG and logical time.
- **Gate:** `pnpm check` (lint + typecheck + test + build) must pass before every commit. 421 tests pass on the last merged head `755b19a`.
- **Stack:** TypeScript on Node 22.18+ run directly (type stripping: no enums, namespaces or parameter properties; import with `.ts`), zero runtime dependencies, `node:sqlite`, `node:test`, Biome, pnpm. No new runtime dependency without a strong reason.
- **Precision over recall:** a noisy lesson costs more trust than a missed one.
- **Fairness in comparisons:** same model, prompt, tools, budgets, task order for every arm; pre-register win criteria before running arms; report ties and losses; mem0 is given the benefit of the doubt (agent-oriented extraction instructions, documented).
- **Do not open a PR unless the user asks.** Develop on the branch you are given; commit with clear messages; push with `git push -u origin <branch>`.

## 3. Repository map and branches

Repo: `vishruthsk/twice`. Main working branch of the last session: `claude/gracious-mendel-1agnus` (HEAD `755b19a`, pushed). Other branches are **not merged** into it:

| branch | holds | state |
|---|---|---|
| `claude/gracious-mendel-1agnus` | everything merged so far: core, lab, benchmark v2, Phase 3 experiments, integrations, tau2 pilot, research docs | clean, 421 tests |
| `claude/twice-realbench` | `docs/REALBENCH.md`, `scripts/realbench.py`, `scripts/realbench_tb.py`, `scripts/realbench-bash`, `realbench/*.json` records | latest `e301b6e`; TB2 `none` table done, Twice v1 phase-1 learning done, evaluations of learning arms not run |
| `claude/twice-playbooks` | the **v2 core** (verified playbooks, `--core v2`), `docs/research/V2_CORE.md`, `scripts/minirepos.ts`, BENCHMARK.md "The v2 core" | latest `caaf91f`; development numbers only |
| `claude/twice-integrations` | Cursor/OpenClaw/Hermes etc. | already merged into the main branch |
| `claude/twice-study`, `-bench-v2`, `-arch-v2`, `-any-agent`, `-beats-real-memory` | earlier phases | merged; kept for history |

First thing to do: merge `twice-realbench` and `twice-playbooks` into one working branch (conflicts expected in docs/BENCHMARK.md and README; keep both sides) and run `pnpm check`.

Source layout (`src/`): `events.ts` is the contract (adapters only normalize into it); `adapters/` (Claude Code, Codex, ...); `ledger/`; `knowledge/` (derives L1 via `experience/`, L2-L5 via `learn/`); `intervene/` (`decide()` is the one decision point); `hook.ts`, `proxy.ts`, `sdk.ts`, `mcp.ts`, `install.ts` (hook installation per agent; `stableNode()` resolves a Homebrew-stable node path); `report.ts`; `lab/` (the Learning Lab: `arms.ts`, `bench.ts`, `external.ts` for real mem0/Supermemory arms, `llm-agent.ts`, `tau2.ts`, `v2.ts`, `worlds/`). Pipeline: adapter → ledger → episodes/incidents → lessons verified by contrastive gates → `decide()`.

Commands: `pnpm check`; `node src/cli.ts demo` (~1 s, pinned by test); `node src/cli.ts bench` (~4 min); `node src/cli.ts why <id>`; `pnpm build && node dist/cli.js install --settings <file>`.

Docs to read, in order: `docs/ARCHITECTURE.md`, `docs/LEARNING_MODEL.md`, `docs/THREAT_MODEL.md`, `docs/BENCHMARK.md` (all results), `docs/research/LOSSES.md` (ranked list of where Twice loses), `docs/research/LEARNING_DEFINITION.md` (what "learning" means and the bars), `docs/research/PHASE3_RESEARCH.md`, `docs/research/ARCHITECTURE_V2.md`, `docs/research/COMPARISON.md`, `docs/research/COMPANY_BRAIN.md`; on the other branches `docs/REALBENCH.md` and `docs/research/V2_CORE.md`.

## 4. Deliverables that exist

- The core product: ledger, derivation, lesson gates and states, `decide()`, governance (`teach`, `approve`, `forget`, `off`), `twice why`, `twice report` (with a built-in 10% holdout for measuring lift), tamper detection.
- Integrations, each verified on the real install against mock models: Claude Code, Codex CLI 0.159.2, Gemini CLI 0.62.0, Muse Code 1.4.1, Hermes Agent 0.19.0, OpenClaw 2026.9.7, Cursor CLI 2026.09.28; plus `twice proxy` (MCP) and the SDK.
- The Learning Lab: coding, support, ops and studio worlds; rule-agent and LLM tiers; deterministic tapes (record once, replay); external arms `mem0`, `mem0-local` (self-hosted, `scripts/mem0-local.py`), `supermemory`; situational-retrieval arms (`memory-situ`); the informed-oracle floor and "share of achievable gain" (`scripts/informed-oracle.ts`, `share-of-gain.ts`); the v2 report. Recordings in `lab-tapes*` (replayed in tests; the studio LLM tape pin is `twice: [0.5267, 46.08]`).
- τ²-bench retail pilot (`src/lab/tau2.ts`, `scripts/tau2-*.py`, `lab-tapes-tau2`).
- Research corpus under `docs/research/` (audit, limits, learning definition, hypotheses, architecture v2, benchmarks, comparisons, losses).
- On other branches: realbench harness (SWE-bench Verified per-repo chronological streams with the official harness; Terminal-Bench 2.0 under RELAI's protocol through Harbor; the recurring "R1" chore track packaged as Harbor tasks) and the v2 playbook core with a minirepos harness.
- The user installed Twice on their Mac for a dogfood week (started ~30 Sep); they want `twice report` around 7 Oct.

## 5. Where we stand: the honest scoreboard

**Wins (lab and tapes; backed by committed recordings):**
- Coding world (20 seeds × 30 days): repeat mistakes 0.276 per opportunity vs memory 0.84 (3× fewer) and no memory 1.99 (~7×); tokens −17% vs memory; interventions 2.9× fewer. The informed-oracle floor is 0.243, so Twice is near the ceiling there.
- Vs real systems (3 seeds × 15 days): ~0.39 vs mem0-local 0.90 (tie within intervals) and Supermemory 1.26 (win). With situational retrieval for the competitors: still a paired win against Supermemory (0.59 vs 1.06), tie with mem0-local (0.59 vs 0.87).
- Injected context 43-50 tokens vs 167-291 for the memory systems; 0 harmful advice and 0 false lessons vs 5-9% and 26-32%.

**Losses and ties (docs/research/LOSSES.md is authoritative):**
- Held-out studio world with a real model: memory + situational delivery 0.39, Twice 0.53 (after Phase 3). The rule tier ranked Twice first, so the simulator flattered it.
- A→B→A reversion: one lesson key for two opposite fixes; Twice 4.55 occurrences to help vs memory 1.35.
- An outcome-refuted user instruction keeps speaking (L9).
- Coarse `curl` action key → 19% false denies on the held-out world (T2/L12).
- Help before the first attempt: 43-58% vs 89-91% (L3/L13).
- No success learning: strategy reuse is 0 for every arm in v1 (T3).
- Learning latency is a loss vs memory.

**Real agents (realbench, Sonnet 5.5, Claude Code headless):**
- SWE-bench Verified django (15 tasks): saturated. none 86.7% / twice 80% / twice-off 86.7% / mem0 86.7% / supermemory 80%; ~3 tool calls per task; Twice delivered nothing; no interval excludes 0.
- swe-django-hard: none 73.3% vs twice 73.3%; Twice delivered nothing (0 hook characters).
- Terminal-Bench 2.0, RELAI split (12 + 10 tasks, 2 trials): `none` Phase-1 75.0%, Transfer 77.3%, Final 77.3%, lifelong 76.5% (RELAI's own baseline with GPT-5.5/Terminus is 58.7%; not like-for-like). 17 of 22 tasks pass every trial; failures share no cause across phases, so Transfer has at most one task of headroom. **Twice v1 learned nothing in phase 1** (303 events, 12 episodes, 13 incidents, 0 lessons, 0 deliveries); its evaluation was deliberately not run.
- τ² pilot (Haiku, 6 tasks): pass^1 none 0.292, memory-situ 0.250, twice 0.208; pass^4 all 0.167. A tie; too few tasks.
- **v2 core (playbooks), minirepos with real Claude Code:** 1.15× fewer calls on documented repos and 1.31× (1.38× at k ≥ 2) on undocumented ones, success equal, zero harmful advice. The founder's 3-10× target is **not met**. Lab, held-out studio, rule tier: v2 repeat mistakes 1.09 vs v1 0.86 (worse), but strategy reuse 62.6% vs 34.4% (fixes T3), negative-control misled 0% (fixes T2), stale deliveries 0.71 vs 1.00.

**Task success (TSR) uplift has not been demonstrated anywhere.** Lab tasks succeed 100% for every arm; the real benchmarks are saturated for Sonnet 5.5 or tie. The claims we can currently back are efficiency (−16-22% tokens per success vs no memory in the lab; 75-85% less injected context than memory systems), repeat mistakes, and safety (0 harm). "Up to 80% fewer tokens" is true only for injected context, not total spend. Cost figures in concurrent real-agent runs are confounded by shared prompt caches; use tokens.

## 6. What was learned (so it is not re-derived)

- The lab's informed oracle caps gains at ~0.243; Phase 3's incremental experiments (P3-1..13) did not move the held-out world and were retired. The lab cannot show a bigger win; real agents are the scoreboard.
- Real frontier agents already work out environments in about 3-5 tool calls, rarely fail a call, and **verify advice before acting on it** (they re-read the docs even with a playbook in context). Text delivery therefore caps near 1.3-1.4× where tasks are 5 calls. 3-10× is only reachable on longer, rediscovery-heavy, recurring work (V2_CORE §1) or by acting at the call (deny with replacement, pre-filled command, the exploration short-circuit: V2_CORE §7.3-7.4), which are designed but not built or measured.
- The unit of learning in real agents is a part of a shell call, not a call (agents chain `cd; cat; python ...; | tail`).
- Bugs that cost runs: an inherited `CLAUDE_CODE_SESSION_ID` merged every occurrence into one session; "tests ran" counted when every test errored on import; incomplete playbooks credited by sessions that started a service differently; hitting Claude Code's session limit mid-stream recorded failures (the harness now stops and never records the task).
- mem0's default extraction stores nothing from tool logs; the lab runs it with agent-oriented custom instructions (generous to mem0, documented). Slow adds and the Claude CLI's rate limits caused ~9% failed adds in one recording; tapes with failed adds were discarded and re-recorded.
- `claude -p --bare` fails auth; non-bare with `--no-session-persistence --tools ""` works. `pkill -f` can match your own shell: kill by PID. Docker Hub rate-limits (429): use `mirror.gcr.io` or ghcr. `dockerd` works in the container.

## 7. Benchmarks: decisions made

- **Headline test:** Terminal-Bench 2.0 under RELAI's continual protocol (arXiv 2607.14004) with real Claude Code, Sonnet 5.5, arms none / twice / twice-off / mem0 / supermemory. Win criteria were fixed before any learning arm ran: lifelong average beats `none` by more than the none-vs-none gap with a paired 95% bootstrap interval excluding 0; no loss to `twice-off`; no regression on tasks `none` always passes; cost reported beside it. A second `none` run gives the noise floor. If any arm shows a gain, repeat on two seeded shuffles. Opus 5.5 only for arms that show an effect.
- **Recurring chore track "R1"** (run a repo's suite at a new commit and write counts; Harbor tasks from SWE-bench images for django/sympy/scikit-learn; deterministic checker): pre-registered, built, run with RELAI's protocol via `python3 scripts/realbench.py tb --bench r1-swe-django --arm <arm>`. Sanity check first: `none` must not already be at ceiling, otherwise report that the track has no headroom.
- **Stopped by the founder:** Terminal-Bench 4.0 track (code kept, unused, `tb4-ops` records exist for `none` only). Do not spend on it unless asked.
- **Not run, deliberately:** LongMemEval, LoCoMo, ConvoMem and memorybench. They measure recall of what a user said; Twice has no recall/query component. Deferred option: add a thin recall layer and register Twice as a memorybench provider to publish "does not sacrifice memory."
- **LongMemEval-V2** (github.com/xiaowu0162/LongMemEval-V2; 451 questions over web/enterprise agent trajectories; abilities: static recall, dynamic state tracking, workflow knowledge, environment gotchas, premise awareness; `insert()`/`query()` interface; scored on accuracy and latency; Apache-2.0): the closest industry benchmark to the playbook compiler. Scoped as a secondary credibility check, not the headline; it would need an adapter answering questions from playbooks and facts. Not started; sizes of the small tier were not checked.
- **RELAI's two ideas worth keeping:** regression-aware acceptance (a candidate that fixes new tasks but breaks old ones is rejected) and a compounding protocol (learn → transfer → learn again). The v2 design's counterfactual replay and regression portfolio target the first; confirm the implementation enforces it.

## 8. Open work, in priority order

1. **Merge the branches** (§3) and make `pnpm check` green.
2. **Run the v2 core through the TB2 phase-1 learning pass and inspect what it learned before paying for evaluations** (`python3 scripts/realbench.py tb --arm twice --core v2 --learn-only`, then inspect the store). If it learns nothing there either, say so and move to R1.
3. **R1 track on real repos** (django runner, scikit-learn rebuild, sympy runner): the only place the thesis can show 3×+. Check `none` headroom first.
4. **Build the unmeasured levers** from V2_CORE §7.3-7.4: the exploration short-circuit (answer appended to an exploratory read-only call) and the compiled hook (deny the known-bad opener with the replacement; pre-fill via `updatedInput`), each as a separate ablation.
5. **Fix the ranked LOSSES in the v1/v2 core with failing-first tests:** L1 (key by regime so A→B→A works), L9 (refuted instruction retires within 2 failures), T2/L12 (finer action key than `curl`), L3 (help before the first attempt), L10, T3.
6. **Task #13:** add measured lift from the 10% built-in holdout to `twice report` (treated vs holdout failure rates) so dogfood data is real proof.
7. **Task #11 (small, deterministic):** from company-brain: block a third identical failing call in the proxy/SDK, approval binding, generation epochs.
8. **Task #7:** the user runs `npm login && npm publish` for `twice-ai`; collect `twice report` from their dogfood around 7 Oct.
9. **Gemini/Argon (when the user adds `GEMINI_API_KEY` to the environment settings; it is not set yet):** Gemini CLI + Argon as a second agent on realbench; offload the mem0 extractor (`MEM0_LLM_URL` to Google's OpenAI-compatible endpoint), the τ² user simulator and the LLM tier to Gemini credits.
10. **Optional:** a memorybench provider and LongMemEval-V2 adapter (§7); an open, memorybench-style learning benchmark; cross-agent transfer test (Claude's experience helping Codex/Gemini), which is untested.

## 9. Running sessions and schedules (Claude side; may no longer apply)

- realbench session `session_01ALFjnnst4qSSNzYEdYiH5v` (branch `claude/twice-realbench`) and v2 core session `session_01KxNjcmGYVMJctwMngWxRUS` (branch `claude/twice-playbooks`). A one-time trigger told realbench to stop TB4 and report how many TB2 tasks share failure patterns (already answered: none shared). A check-in trigger (`trig_01D61Edy95WXBiD3QrBZGXmP`, 03:44 UTC 2026-10-01) collects both sessions' results.
- The account hit the 5-hour usage limit on 30 Sep; the 7-day warning resets 5 Oct. Real-agent runs are limited by this, not by CPU.

## 10. How to report to this founder

Plain, direct, honest. Lead with the answer; give real numbers with intervals; say plainly when something is a tie or a loss or has not been measured. Distinguish what is measured from what is designed. Avoid marketing claims the data cannot back (the "+15-40% TSR / up to 80% tokens" style claims from RELAI are self-reported "up to" figures; we cannot match the first yet).
