# Verification

Two separate questions:
1. How does a *lesson* earn the right to change behavior?
2. How do we know *Twice itself* works?

## 1. Verifying lessons

Evidence, strongest first. Only the first four can promote a lesson.

| Rung | Signal | Where it comes from | Used for |
|---|---|---|---|
| 1 | **Delivered outcome.** Twice intervened, the agent complied, and the outcome followed | interventions + compliance (LEARNING_MODEL §7) | verified → active, belief; followed_failure demotes |
| 2 | **Held-out contrast.** On recovery attempts after the lesson formed, treated attempts succeed and untreated ones fail | actions table, per cell (§4) | shadow → verified (lift ≥ 0.3, z ≥ 2.04) |
| 3 | **Environment probe.** The condition is observably present or absent (port closed, binary missing, path absent) | probe on the intervention event | gates proactive steers; "absent" counts as untreated |
| 4 | **Human.** `twice approve` / `off` / `correct` from an attested channel | governance events | authority; unlocks rewrite/validate/block |
| 5 | Survival | the fix isn't reverted and the failure doesn't recur for the same unit | freshness, `why` |
| 6 | LLM judgment | optional phrasing only | never promotes |

A lesson can always answer, via `twice why`: the evidence rows behind every number, the formation incidents, the held-out table, deliveries and their compliance, and what would invalidate it.

## 2. Verifying Twice

| Layer | What it proves | Where |
|---|---|---|
| Unit tables | every extraction rule, cause class, resolution kind, safety class and score formula | `test/*/` |
| Property tests | ledger immutability; incremental = batch (random orders and chunkings); counterevidence never raises belief; uninformative outcomes add nothing; no evidence cites censored results; inactive items never retrieved; scope respected; an LLM alone can't promote | `test/knowledge/`, `test/learn/` |
| Adversarial suite | S6–S9, S13, S15 of BENCHMARK.md plus THREAT_MODEL.md attacks fail safely | `test/lab/adversarial.test.ts` |
| Three-arm benchmark | behavior improves vs none **and** vs conventional memory | `twice lab bench` |
| Hook contract | exact Claude Code JSON in and out, fail-open on garbage, corrupt db and timeouts, latency budgets | `test/intervene/` |
| Dogfood | real transcripts: `twice ingest && twice eval` (held-out replay on the user's own history) | manual + CI on synthetic |

Nothing ships as "learning works" unless the benchmark shows it; losses are printed.
