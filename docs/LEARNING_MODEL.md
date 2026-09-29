# Learning model

How Twice turns raw events into verified experience, and how that experience gains or loses belief. Everything here is deterministic and testable; thresholds are named constants in `src/learn/` and every one is exercised by the Learning Lab.

## 1. Episodes (L1)

**Segmentation.** In each session, a human user message starts a new episode; it ends at the next human message or session end. Subagent (sidechain) streams attach to the parent episode that was open when they started. Injected text (system reminders, command output, task notifications) never starts an episode.

**Episode fields.** `intent` (first 200 chars of the user message), `workspace`, `runtime`, `agent`, `model`, event range, `attempts` (tool calls grouped by action key), `incidents`, `interventions`, `outcome`, `cost`.

**Outcome** is classified from signals, not guessed:

| success signals | failure signals |
|---|---|
| last incident resolved; a test run passes after a failure; `git commit` succeeds; next user message is an acknowledgement ("thanks", "works", "perfect") | user interrupt; next user message is a correction; a revert (`git revert/reset/restore/checkout --`); episode ends on an unresolved failure |

`outcome ∈ {success, failure, abandoned, unknown}` with the list of signals that decided it.

**Cost.** Weighted tokens (cache reads at 10%), tool calls, retries (re-attempts of an action key after it failed), wall-clock time, human interventions (corrections, interrupts, rejections), diff size (characters written by edit tools).

## 2. Incidents

An incident is the failure → … → resolution chain inside an episode:

- **Trigger action** `A`: tool + normalized action key + input pattern (e.g. `Bash · pnpm test`).
- **Failure** `S`: normalized error signature and its **cause class** (below).
- **Failed attempts**: related actions that failed with the same class before resolution.
- **Interventions** between failure and resolution, by actor: `human` (a user message), `twice` (a delivered policy), `agent` (its own exploration), `environment`.
- **Resolution** `R`, one of:
  - `prerequisite`: another action ran successfully, then the *same* `A` succeeded.
  - `variant`: a small change to `A` (≤ 4 tokens) succeeded.
  - `human-instructed`: a user message between failure and success contained the instruction the agent then followed.
  - `path-fix`, `code-change`, `retry`: recorded, but **never** a learning candidate (task-specific or transient).
  - `unresolved`.
- **Denied** incidents (permission / classifier denials) are recorded and never produce a candidate: getting past a denial is not a lesson.

**Cause classes** (deterministic rules on `S` and `R`): `service-unavailable` (connection refused + port; well-known ports named), `stated-precondition` (the error names the fix: "use `navigate` first", "Read it first"), `wrong-location`, `missing-dependency`, `stale-state` (modified since read, lock held, address in use), `flag-or-syntax`, `auth`, `policy-denial` (excluded), `unknown`. The class drives the explanation template and the invalidation conditions.

## 3. Candidates (L4 hypotheses)

From every `prerequisite`, `variant` or `human-instructed` incident, Twice forms a **causal candidate**:

```
condition   workspace W, runtime, tool, action key A
cause       class + detail            e.g. service-unavailable :5432 (PostgreSQL)
failed      A → S
resolution  R                          e.g. prerequisite: docker compose up -d
outcome     A succeeds after R
scope       W (widened only by evidence from other workspaces)
invalidate  e.g. "A succeeds without R" (condition gone), "R done, A still fails with S"
```

Its key is `(scope, A, cause class, R)`. Repeated incidents add evidence to the same candidate; they don't create new ones.

## 4. Contrastive verification (frequency is not truth)

For a candidate, Twice looks at **every occurrence of `A` in scope** across the ledger (all episodes, all agents) and asks whether `R` changes the outcome:

- **treated**: `R` happened earlier in the same episode (after the previous failure of `A`, or within the previous 10 actions). For variants: `A`'s input contains the variant change.
- **outcome**: `ok`, `fail_S` (same cause class), `fail_other`.

| | ok | fail_S |
|---|---|---|
| treated | a | b |
| untreated | c | d |

`p_t = (a+1)/(a+b+2)`, `p_u = (c+1)/(c+d+2)`, lift `= p_t − p_u`, with Beta variances `v = p(1−p)/(n+3)`. Evidence is **contrastive** when:

- `lift ≥ 0.3`
- `z = lift / √(v_t + v_u) ≥ 1.64` (one-sided 95%)
- `a ≥ 2` and `d ≥ 2`
- the failure → `R` → success chain appears in **≥ 2 distinct sessions**

What this rejects:
- **Accidental correlation.** `ls` often precedes success, but it precedes failures just as often, so its lift is about 0.
- **Transient errors.** Untreated retries succeed, so `p_u` is high.
- **Wrong fixes.** The treated case still fails, so `b` is high.
- **Repetition.** Twenty identical runs of the same action are one kind of evidence, not twenty.

**Temporal holdout.** Only occurrences **after** the candidate formed count toward *verification*. Earlier ones count toward *support*. This is how backfilled history gets a retrospective shadow period without circular reasoning.

## 5. Evidence dimensions

Evidence rows are typed and point at ledger events:

| dimension | meaning | effect |
|---|---|---|
| `failure` | untreated `A` failed with `S` | support (d) |
| `resolution` | failure → `R` → success chain | support; independent per session |
| `treated_success` / `treated_failure` | `R` done, then `A` ok / still failed | a / b |
| `untreated_success` | `A` ok without `R` | necessity ↓ (c) |
| `shadow_hit` / `shadow_miss` | while shadow: would have fired, then failed / succeeded | verification |
| `delivered_followed_success` | Twice intervened, agent complied, `A` ok | strong verification |
| `delivered_followed_failure` | complied, still failed | strong counterevidence |
| `delivered_ignored_failure` | agent ignored it and failed | support + escalation signal |
| `delivered_ignored_success` | ignored it and succeeded | necessity ↓ |
| `human_confirmed` / `human_rejected` | `twice approve` / `off` / `correct` | authority |
| `cross_agent` | confirmation from a different agent or runtime | transfer weight |

**Derived scores.** All in [0,1], explicit and unit-tested.

- **belief** = mean of `Beta(α, β)`:
  - `α = α₀ + a + 2·followed_success + 3·human_confirmed`
  - `β = β₀ + b + 2·followed_failure + 3·human_rejected`
  - Priors by source: observed (1, 1), user-taught (4, 1), transferred from another agent (1 + ½·(α_src − 1), 1), llm-proposed (0.5, 1).
- **necessity** = failure rate of untreated `A` over the last 20 occurrences (or 30 days). A drop means the condition went away.
- **freshness** = `exp(−Δt / halfLife)`. `Δt` is time since the last supporting evidence. `halfLife` is 7 days for candidate, 30 for shadow, 60 for verified, 90 for active with a recent delivered success.
- **applicability(situation)** = product of scope matches: workspace (1, else 0 unless scope widened), runtime (1 same, 0.8 other), agent/model (1 same, 0.9 other).
- **value** = `belief × E[cost of the failure episode] − E[cost of R]`. Used to choose between alternative resolutions: the cheaper one wins when both work.

Invariant: counterevidence can never increase belief. Property-tested.

## 6. Lifecycle

```
observed → candidate → shadow → verified → active
                                    ↑         ↓
                              revalidating ← (env change, necessity drop, followed_failure)
                                    ↓
                                degraded → retired
```

| state | enters when | delivers |
|---|---|---|
| observed | one incident | nothing |
| candidate | chain seen in ≥ 2 distinct sessions | nothing |
| shadow | contrastive test passes | records shadow_hit/miss only |
| verified | ≥ 3 post-formation predictions with hit rate ≥ 0.7 and belief ≥ 0.75 | context (if not yet approved for stronger levels) |
| active | verified, and level ∈ {context, steer}; rewrite/validate/block need `twice approve` | at its level |
| revalidating | runtime/model change, ≥ 2 recent `untreated_success`, or any `delivered_followed_failure` | context only |
| degraded | belief < 0.5, necessity < 0.3 over the last 5 untreated runs, or 2 `delivered_followed_failure` | nothing (visible in `why`) |
| retired | degraded for 30 days, superseded, `twice off`, or forgotten | nothing |

`revalidating` returns to `active` after 2 fresh supporting outcomes; `degraded` can return to `revalidating` on new supporting evidence.

**User-taught knowledge** ("in this repo we use pnpm", `twice teach`) has **authority** without **verification**. It goes straight to active at context level with `verification = unverified`. Outcomes can mark it `contradicted` (shown in `why`, flagged for review) but never silently retire it. If it was delivered and the user had to correct the same thing again, it escalates to steer.

## 7. Intervention level selection

- **Start:** context for lessons; steer when the cause class is `stated-precondition` and the precondition is checkable in session state.
- **Escalate:** context → steer after 2 `delivered_ignored_failure`.
- **Never escalate on frequency alone.** Rewrite only for read-only tools or shipped templates; block only for irreversible templates, and both need approval.
- **De-escalate:** one step on `delivered_followed_failure`.

## 8. Learning from conversation

Deterministic extraction on each human message (conservative; questions, pleasantries, quoted and pasted text are ignored):

- **Explicit instruction** ("from now on", "always", "never", "don't", "use X not Y", `twice teach`) → user-taught `Policy` (or `Preference`), authority user, scope = workspace unless "everywhere/globally".
- **Correction** ("no, …", "that's wrong, …") → candidate policy; the same correction in a second session makes it active ("never say it twice").
- **Fact** ("our staging db is X", "X moved to Y", "I already sent the 200") → `Fact` with subject; a new value for the same subject supersedes the old (`validTo`, `supersedes` edge). History is kept.

## 9. Consolidation and decay (Phase 3 detail)

A periodic job, which never rewrites the ledger and always emits a reviewable diff:
- merges equivalent candidates (same key after normalization)
- marks contradictions (same condition, incompatible resolutions)
- selects the best alternative by value
- recomputes scores
- applies the lifecycle and decays freshness
- proposes **hypotheses**: abstractions over ≥ 3 active lessons sharing a cause class in one workspace. These are session-start context only, and never replace the concrete lessons.

## 10. Where an LLM may help

Optional, off the hot path, and every output is stored as `llm-proposed`:
- phrasing a cause for the `unknown` class
- naming an abstraction
- summarizing an episode for `why`

It never changes a state, a score or a level.
