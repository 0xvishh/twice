# Learning model

How Twice turns raw events into verified experience, and how that experience gains or loses belief. Everything here is deterministic and testable. Thresholds are named constants in `src/learn/`, and every one is exercised by the Learning Lab.

Revision 2 incorporates the architecture red team, which changed the trial population, the delivery timing, the gates and the trust model.

## 0. What Twice must beat

A conventional memory system extracts text from conversations, retrieves it by similarity to the prompt, and injects it. It can help at the second occurrence of a problem if the prompt happens to resemble the stored text. It never verifies anything, it forgets nothing, and it cannot act at the moment a failure happens.

Twice's edges, and the design choices that exploit them:

1. **Situational triggering.** The error signature itself is the retrieval key, so help arrives right after the failure, whatever the prompt said (§7).
2. **Verification.** Contrastive evidence on recovery attempts, held-out gates, and independence units (§4). Fewer false lessons.
3. **Decay by evidence.** When the condition disappears, belief and state follow (§6). Fewer stale lessons.
4. **Enforcement.** Steer and rewrite get higher compliance than context, used only where evidence warrants it (§7).
5. **Cost-awareness.** The cheaper of two working fixes wins (§5).

## 1. Episodes (L1)

**Derivation order** is `(lts, session_id, event_id)`. `lts` is the event timestamp, capped at 5 minutes after ingest time. Derivation never depends on ingest order.

**Segmentation.** Within a session, a human user message (attested or unattested, never injected text or subagent prompts) opens an episode, which lasts until the next one. Subagent streams attach to the episode open when they started. The last episode of a session stays `open` until the next user message or a session end.

**Episode fields.** `intent` (first 200 chars), `workspace` key, `runtime`, `agent`, `model`, `outcome`, `cost`, `closed`.

**Outcome.**
- **Success signals:** the last incident resolved; tests pass after a failure; `git commit` succeeds; the next user message is a short acknowledgement (≤ 8 words, no negation or correction tokens such as but/still/not/again).
- **Failure signals:** an interrupt; the next message is a correction; a revert; the episode ends unresolved.
- Values: `success | failure | abandoned | unknown`, with the deciding signals. Outcome and cost are consumed only once the episode is closed.

**Cost** = weighted tokens (cache reads 10%, max per `message_id`), tool calls, retries, wall-clock time, human interventions, diff size.

## 2. Actions and incidents

Every tool call becomes an **action**:
- `tool_class` ∈ shell · read · edit · write · search · fetch · mcp · agent_internal
- `action_key`, e.g. `shell:pnpm test`, `mcp:browser/navigate`, `read:Read`. Commands are unwrapped from `bash -lc`/`sh -c`.
- `outcome` ∈ ok · fail · denied · rejected · **censored**. Censored means Twice blocked it; recognized by the `[twice:…]` marker.
- `cause_class`, `cause_detail`, and the normalized error `err_norm`.

Features are extracted **once at ingest** from full redacted text and frozen on the ledger row.

An **incident** is `fail_S(A)` → … → resolution, inside one episode:

- **Probes are never resolutions.** These are read-only commands, status checks, `--version`/`--help`, echo, which, env, `git status/log/diff`, listings (`git worktree list`, `git stash list`, `git tag`), `docker ps/logs`, `pg_isready`, `ps`, `lsof` and similar. `sleep`/`wait` may be a suffix of R but never all of R.
- **Resolution kinds:**
  - `prerequisite`: an ordered list of 1–3 successful mutating actions, then the *same* A succeeds. A step taken before A failed the same way again was tried and refuted: it is not part of R (`pnpm install`, fail, `docker compose up -d`, ok: R is the compose step). A step taken after A failed *another* way answers that failure, not S (`docker compose up -d`, A fails with a registry timeout, `pnpm store prune`, ok: R is the compose step; the timeout is its own incident).
  - `variant`: a change of ≤ 4 tokens to A, and it succeeds. For an MCP (proxy, SDK) call the tokens are its arguments as `key=value`, normalized at ingest as a URL's ids are (3+ digits, hashes, uuids and emails masked, free text `<text>`): `api_version=v1` → `v2` is a variant; another account id masks to the same token, a path-fix (never a lesson). A success that drops A's operand without a replacement (`pnpm jest --clearCache` after `pnpm jest src/auth`) is another command, not A changed: exploration. Paths and numbers are masked in the diff (a different file is a path-fix), except inside a URL, where only ids (3+ digits, hashes) are: `/v1/orders` → `/v2/orders` is a variant.
  - `human-instructed`: a user message arrives between the failure and the success, and the successful action contains a token of ≥ 3 characters that appears in the message but not in A. The user named the fix and the outcome confirmed it, so when the chain has a prerequisite's shape (steps, then the same A) or a small variant's (A changed by ≤ 4 tokens, nothing before it), it is classed as that kind: the same lesson as the fix found without help, so its units add up. Anything else (steps and a changed command) stays `human-instructed`. (`twice rebuild` re-derives an older ledger this way.)
  - `path-fix`, `code-change`, `retry`, `unresolved`, `exploration` (more than 3 mutating steps): recorded, never learned from.
- **Excluded.** Incidents whose failure is `denied` (permission, classifier, sandbox EPERM/"Operation not permitted", proxy 403/407, any hook block) or `censored` never form candidates.

**Cause classes** (deterministic rules):
- `service-unavailable`: connection refused plus host:port. `cause_detail` names the port, and well-known ports name the service.
- `stated-precondition`: only from built-in harness tool errors such as "Read it first" or "use navigate first". Never from shell, MCP or web text.
- `wrong-location` (includes HTTP 404/410: the resource is not at that address), `missing-dependency` (includes a native addon's missing prebuilt binary, with no detail: its package is in node_modules, so the binary probe would call it present), `stale-state`, `flag-or-syntax`, `auth`, `policy-denial` (excluded), `unknown`.
- `check-failed`: a lint, type or commit-hook check failed on the code (`husky - pre-commit script failed`, eslint's `✖ N problems (N errors…`, `error TS2322:`). A plain failing test run is not one: flaky tests pass on a retry.
- `conflict`: the target's state blocks the action (HTTP 409, `already exists`, `has an active …`, `still in use`). Busy/locked (`EBUSY`) is not one: it clears by itself.
- **HTTP statuses, any tool** (an API's or a client's words: `HTTP/1.1 409`, `HTTP 409`, `status: 409`, `"statusCode": 503`, `409 Conflict`): 401/403 `auth`, 404/410 `wrong-location`, 409 and 423 (Locked) `conflict`, 429 and 5xx `service-unavailable` (transient as a rule: blind retries clear them, so they rarely verify). Other 4xx are left to the text.
- **An API's explicit error code** (`code: license_active`, `"error_code": "E42"`) is the `cause_detail` of an MCP or fetch failure whose class rule named none, under the same charset rule. Shell output keeps its own detail rules (a `code: 'ENOENT'` never splits a lesson).
- `unknown` is the residual. It keeps a lesson out of `tentative` and gets the conservative p̄, so a failure family that recurs deserves its own rule.

**Safety of R.** R is classed `unsafe` if it contains any of:
- privilege escalation: sudo, doas, su
- remote execution: `curl|wget … | sh`, eval, `bash -c "$(…)"`, npx/dlx of a package that isn't in the lockfile, or executing a file created in the same episode
- destructive commands: `rm -rf`, `git reset --hard`, `git clean -f`, `git push --force`, `git checkout -- .`
- check bypasses: `--no-verify`, `--force`, `-k/--insecure`, `--unsafe-perm`, `--break-system-packages`, `--dangerously-*`, `--skip-*`, `--ignore-*`, `--allow-*`, `--passWithNoTests`, `|| true`
- weakened security settings: `chmod 777`, `NODE_TLS_REJECT_UNAUTHORIZED=0`, `GIT_SSL_NO_VERIFY`
- a change to a permission-bearing input field, or a tool argument that skips a check or grants a role (`force`, `skip_*`, `ignore_*`, `allow_*`, `no_verify`, `override*`, `role`, `admin*`, `insecure`): the argument form of the flags above

Unsafe lessons are capped at `explain` for life and are never exported. R is `read-suggested` if its normalized command appeared verbatim in a tool result or fetched text earlier in the episode. That caps it at context and is shown in `why`.

**Independence unit** = (workspace key, 30-minute window of the failure). Incidents in one unit (parallel sessions, worktrees, orchestrated agents) collapse to a single observation using the majority outcome. "Distinct sessions" everywhere means distinct units at least 6 hours apart.

## 3. Candidates

A clean `prerequisite`/`variant`/`human-instructed` incident forms or updates a **lesson**. Its identity has no scope in it: `(tool_class, action_key, cause_class, cause_detail, resolution_kind, R normalized set)`. R's command key plus flag set, ignoring positional service names.

State lives in **lesson cells**: one per `(lesson, workspace, runtime)`. The same lesson can be active in one runtime or workspace and shadow in another.

## 4. Verification: contrastive, on recovery attempts, held out

**Trial population.** For a lesson cell, a trial is the **next attempt of A after a `fail_S(A)`** in the same episode.
- `treated`: at least one step of R succeeded between that failure and the attempt. No action-count window.
- `untreated`: no R in between, and the attempt repeats A's command. A changed command without R (a bypass like `--no-verify`, another variant) is not A untreated: dropped. So is A after a **sibling's** R (another lesson for the same action, cause class and detail, whatever its safety): another known fix treated it.
- `fail_other` attempts are dropped. A censored attempt (Twice denied it) observed nothing and is skipped: the trial is the next attempt the world answered.
- An untreated retry counts only if the time between failure and retry is at least half the median time of the treated chains. A 1-second blind retry says little about a slow-starting service.

| | attempt ok | attempt fail_S |
|---|---|---|
| treated | a | b |
| untreated | c | d |

**Pooled prior.** Good agents rarely retry blind, so `c + d` is often 0–1. When `c + d < 2`, `p_u` uses `Beta(1 + 2p̄ + c, 1 + 2(1 − p̄) + d)`: the pooled prior plus the one untreated trial, if any, that was observed (it is evidence either way: a blind retry that failed lowers `p_u`, one that worked raises it; with `p̄ = 0.15`, 5 held-out treated successes are needed with no untreated trial observed and 3 with one failed blind retry), where `p̄` is this cause class's blind-retry success rate over the whole ledger (a blind retry is the very next call with the same command; a changed command is a variant). Defaults, refit in the lab:

| cause class | p̄ |
|---|---|
| service-unavailable | 0.15 |
| stated-precondition | 0.05 |
| flag-or-syntax | 0.05 |
| missing-dependency | 0.05 |
| wrong-location | 0.05 |
| auth | 0.05 |
| check-failed | 0.05 |
| conflict | 0.15 |
| stale-state | 0.40 |
| unknown | 0.30 |

The deterministic classes share 0.05: a missing credential, a failing lint check or a bare repo fails the same way on a blind retry. `conflict` takes service-unavailable's 0.15, since an optimistic-lock 409 can pass on a retry. The ledger's own rate replaces a default once it has 20 blind retries of that class.

**Held-out gate.** The formation set `F` (the first 2 independent units that created the lesson) counts as *support only*. The contrastive test runs on units outside `F`. It requires held-out `a + b ≥ 2`, plus:
- `lift = p_t − p_u ≥ 0.3`, and
- `z = lift / √(v_t + v_u) ≥ 2.04` (one-sided α = 0.05, corrected for about 5 repeated looks).

**What this rejects:**
- transient errors: blind retries succeed, so `p_u` is high
- wrong fixes: `b` is high
- coincidences on rare commands: nothing is held out yet
- a single outage seen by 5 parallel sessions: one unit
- probes credited as fixes: probes are never R

**Confounding.** Deferred to Phase 3: when another mutating action F co-occurs with R in ≥ 80% of treated trials, compare lift(R) against lift(F-only) and keep the minimal sufficient set.

**Base rate (proactivity).** `base_rate` = the fraction of the last 20 units whose **first** A (with R not already done in that session, uncensored) failed with S. A first A that failed with another cause is not an observation (Phase 3): it could not show whether S held (a release that failed on its flag first says nothing about the dependency). A first attempt that already has R's shape (the variant A' itself: `curl …/v2/orders` for a `/v1` lesson) is R done, not A untreated, and is not an observation. It decides *when* a verified lesson may act (§7), not whether it's true. A first A that a validate deny censored (its probe saw the condition, §7) is observed by the next attempt the world answers, untreated; or, when R (or a sibling's R) answers the deny first, by the probe: a hit. Dropping those would count only the sessions the probe found clear, and a condition Twice keeps preventing would look gone.

**Exposure (which calls of A the condition catches; Phase 3).** One action key covers every call of a tool (`mcp:crm/refund`), but a condition may hold only for some of them (refunds over $500, scaling to 1 replica). Over the last 20 base-rate observations here (pooled over runtimes, object arguments only: MCP, SDK, proxy), if one argument separates the first attempts that failed with S from those that passed with no exception, the lesson's **exposure** is that side of it: a number at or past the nearest failing value (`amount ≥ 659`: the observed side, never a guess inside the gap between the sides), or one string value every failure had and no pass did (`region = us-east-1`). A first attempt that failed another way is not an observation here either (as for the base rate). It needs ≥ 2 observations on each side and a separation chance explains at most 1% of the time: under random order a given argument separates h failures from m passes with probability 2 / C(h + m, h), Bonferroni over the arguments tried (so 2 and 2 never count: a random number does that a third of the time). Stored per (lesson, workspace) in `exposures`; record validate uses it (§7).

**Strategies (learning from work that succeeded; Phase 3).** Failures are not the only experience: per (workspace, shell action), each session's first attempt that Twice did not censor, over the last 40 sessions, is grouped by its form. The habit is the most tried form; a form that is the habit word for word **plus flags only** (`pnpm vitest run` → `pnpm vitest run --changed`) is a **strategy** when it passed on every first attempt, in ≥ 3 sessions, the habit passed in ≥ 3, and its time to a result (from the call to its result in the ledger) never reached the habit's fastest pass and its median is at most half the habit's. Never a form that is unsafe (§2) or **skips a check** (`--no-…-check`, `--no-lint`, `--no-verify`, `--no-audit` and the like: a cheaper run that does less is not the same result faster). Stored in `strategies`, re-derived from the ledger each time (one failure of the cheaper form, or a pass as slow as the habit, and it is gone), and said on a prompt that predicts the action (§7, the same predictor and 10% holdout as predictive up-front context): "[twice:<id>] In this repo, `pnpm vitest run --changed` passed where `pnpm vitest run` did, in under a tenth of the time (3 sessions and 12 sessions). If this task runs `pnpm vitest run`, the faster way is `pnpm vitest run --changed`."

## 5. Evidence and scores

Discrete evidence rows point at ledger events:
- `resolution`: an independent failure → R → success chain
- `shadow_hit` / `shadow_miss`
- `delivered_*`: followed/ignored × success/failure, plus `unactionable` and `pre_treated`
- `human_confirmed` / `human_rejected`
- `cross_agent`

The 2×2 counts are counters on the cell.

**Scores:**

- **belief** = mean of `Beta(α, β)`:
  - `α = α₀ + a + w_f · followed_success + 3 · human_confirmed`
  - `β = β₀ + b + 2 · followed_failure + 3 · human_rejected`
  - `w_f = 2` when the delivery was post-failure (S observed, so the counterfactual failure was real) or a validate deny whose probe saw the condition; `2 · base_rate` for proactive deliveries; `0` when a probe said the condition was absent.
  - Priors: observed (1, 1); attested user-taught (4, 1); transferred `(1 + min(2, ½(α_src − 1)), 1)`, at most 0.75; llm-proposed or agent-relayed (0.5, 1).
- **lift** on the held-out table. `verified` requires `belief ≥ 0.75` **and** `lift ≥ 0.3`.
- **necessity** = `d / (c + d)` over the last 10 untreated recovery trials (reactive lessons), or `base_rate` (proactive lessons). Only sessions with no delivery and no R feed it. The 10% holdout arm keeps it measurable.
- **freshness** (ranking only, computed at read time, never stored) = `2^(−k/10) · 2^(−Δt/180d)`. `k` counts trigger opportunities since the last supporting evidence, so rare-but-valid lessons don't rot on the calendar.
- **value** = `belief × E[failure episode cost] − E[cost of R]`. It picks between sibling lessons (same condition, different R).

**Invariants** (property-tested):
- Counterevidence never increases belief.
- Uninformative outcomes (probe says absent, pre-treated, unactionable) add nothing.
- No evidence row may reference a censored result.

## 6. Lifecycle (per cell)

```
observed → tentative → candidate → shadow → verified → active
                                               ↑          ↓
                                         revalidating ←───┘
                                               ↓
                     candidate ←(belief only)─ degraded → retired
```

| state | enters when | may deliver |
|---|---|---|
| observed | one incident that isn't clean (e.g. unknown cause) | nothing |
| **tentative** | first **clean** incident: prerequisite/variant, R ok, same A then ok, no edits in between, cause ≠ unknown, R safe | **post-failure hint**, context level, once per S per episode, worded "seen once, unverified"; and a **probe-gated validate** (§7) when its cause can be probed |
| candidate | ≥ 2 independent units | post-failure hint; **predictive up-front context** on the prompt (§7, from tentative on) |
| shadow | held-out `a + b ≥ 2` reached (testing starts) | as candidate; records shadow hit/miss on its own trigger |
| verified | contrastive gate passes and `belief ≥ 0.75` | post-failure at its level; proactive only if `base_rate ≥ 0.3` |
| active | verified, level ≤ steer and reactive (or probe-gated); rewrite, block and proactive steer need `twice approve` | at its level and timing |
| revalidating | see below | post-failure context, prefixed "may be outdated" |
| degraded | `belief < 0.5`, necessity < 0.3 over the last 5 untreated trials, 2 followed_failure in a row (a followed success resets the run; an occasional failure of a 95% fix is belief's business, not a verdict), or **no lift**: with `c + d ≥ 2` untreated trials from sessions without a delivery (necessity's population: after an ignored hint the agent's own other fix is no lesson yet), the full table (formation included, so biased toward R) still gives `lift ≤ 0`. Untreated A does as well as R: a transient error's coincidental fix stops speaking before it has 5 untreated trials | nothing (visible in `why`) |
| retired | degraded for 30 days (evaluated at read time from `state_since_lts`), `twice off`, or forgotten | nothing |

Revalidating is entered on any of:
- a followed_failure
- R itself failing after delivery
- ≥ 2 untreated successes in the last 5 holdout sessions
- **the condition looks absent** (lessons common enough to speak up front, base rate ≥ 0.3): the last `k` base-rate observations (first A of a unit, untreated) all succeeded, and `(1 − p)^k < 0.05`, where `p` is the Laplace-smoothed base rate `(hits + 1) / (n + 2)` of the units before that run. An ignored session-start hint followed by a passing A is such an observation, so a stale brief stops after a few sessions even when nobody follows it. Still revalidating on absence, the same run under 1% degrades it: *condition gone*
- a change to a file the lesson depends on (env snapshot)
- for harness-tool lessons only, a major.minor runtime change

A probe finding the condition absent is not on that list. An intermittent condition (S1, base rate ≈ 0.35) is correctly absent in most sessions, so counting absent probes against the lesson would keep bouncing it into revalidating. A `probe-absent` check treats nothing (§7): its session is an untreated base-rate observation and counts against the lesson only through the condition-looks-absent rule, which takes a run of absences improbable at the base rate, a share well above `1 − base_rate`. A probe that said absent before A failed with S anyway contradicts the probe, not the lesson: the session is a base-rate hit, and R's recovery supports the lesson. A probe that says present when A works without R is a false alarm, which pauses validation (§7) and says nothing about R.

Tentative retracts to observed on its second followed_failure in a row. The first is no verdict on one or two units (for tentative and candidate, it doesn't degrade by belief either, though `w_f = 2` puts belief under 0.5 at once): a 90% fix fails one time in ten, and for a deterministic cause (p̄ 0.05) one clean incident is about 18:1 for R, which one failure of a 90% fix leaves at about 2:1. Revalidating returns to active after 2 fresh supporting outcomes.

**Up-front retraction (unverified lessons).** A tentative, candidate or shadow lesson's predictive up-front context (§7) is withdrawn on a followed failure, R failing after a delivery, or the condition looking absent (above). It comes back once 1 fresh independent unit supports the lesson. A line ignored while A passed anyway is no retraction (Phase 3): for a condition present in half the sessions that happens a quarter of the time, and a condition that is really gone is the absence rule's. A unit of support is an incident, or a followed success whose counterfactual failure was real: observed (post-failure) or probed (validate). R followed on an up-front line and A passing never saw the condition, and after a change it still "works", so it adds belief (`w_f = 2 × base_rate`) but no unit: it can neither form a cell nor lift a retraction.

**Degraded by belief alone is not final.** At candidate, with `a = 2`, one unlucky followed failure of a 95% fix gives β = 1 + 1 + 2 and degrades it. A degraded lesson delivers nothing, so what it sees next are outcomes it did not cause. It returns to candidate, and goes through every gate again from there, when all of these hold: ≥ 2 fresh independent units of support since it degraded, belief ≥ 0.5 again, fewer than 2 followed failures in a row, necessity not low, no-lift false, and it has been degraded for less than the 30 days that retire it. A *condition gone* degrade is not final either (the environment may change back), with the same way back. A degrade for necessity, no lift, 2 followed failures in a row, or `twice correct` is final.

**Cells across runtimes of one workspace.** Another runtime's cell of the same workspace is the same environment met by another agent: a hint from it goes out from any deliverable state (worded "Seen in another agent's sessions here, not yet verified" unless it is verified), and the first informative outcome in this runtime forms this runtime's cell at tentative with the observed prior (not the transferred one), so what happens after the hint is this cell's own evidence. A false alarm forms no cell. From another workspace, only a verified cell transfers (at shadow, with the capped prior).

**Deterministic holdout.** For proactive context lessons, when `sha256(session ‖ lesson) mod 10 = 0`, the lesson runs as shadow for that session.

**Stale steers.** If a lesson at steer or above has had no uncensored untreated trial in its last 20 deliveries, the next delivery goes out as context, so the world gets observed again.

## 7. Delivery timing and levels

Timing is part of the policy: `at ∈ {session_start, prompt, pre_action, post_failure}`.

- **post_failure** is the default and the highest-precision moment. The signature was observed, not predicted. Example: "[twice:l-…] Known issue here: `pnpm test` fails with connection refused on :5432 (PostgreSQL not running). Resolved in 4 sessions by: `docker compose up -d`. Then retry." If the agent then attempts the same call again in that session, the PreToolUse on it is a steer (**in-session steer**), unless R or a sibling's R (another fix that resolved the same failure before) ran since the hint. The failure this session observed is the evidence that the condition holds, as a probe's answer is for validate, so any safe lesson that hinted steers, verified or not, local or from another runtime of this workspace; an unverified one says "(the fix is not yet verified here)". The evidence is about the call that failed: another form of A (`git commit --no-verify` after `git commit` failed its hook) is not steered. Its evidence is the failure since, so an earlier deny of the lesson in the session (ignored, or followed and R failed) does not use it up: once per lesson and session, counted apart from other denies. Session-local, not persisted. When the failing call runs what an active user policy says not to (its stance on an entity is −1: `npm` under "use pnpm, not npm"), the policy goes out with it, once per session.
- **pre_action** emits only a decision:
  - deny (steer/validate/block) or rewrite; never context, which would arrive too late
  - **validate**: a safe lesson (never unsafe or read-suggested), from tentative on, whose cause can be probed: `service-unavailable` with a port on loopback or no named host (TCP connect to 127.0.0.1, 30 ms timeout; a detail that names another host, `db:3306` or `db.staging.internal:5432`, is not probed: a local connect can't see it), `missing-dependency` naming a binary (PATH, `node_modules/.bin` from cwd up to the root, `.venv/bin`, `venv/bin`, the package directory) or an absolute path inside the workspace, `/usr` or `/opt` (exists; a path from error text is never stat'ed elsewhere: `/net/<host>/…` mounts on an autofs host map), `wrong-location` of a file path (exists), `auth` naming a missing environment variable (the environment, then a key with a value in `.env` / `.env.local`, read only if it is a regular file, its first 64 KB, opened non-blocking). Never `unknown`, `check-failed`, `conflict` or any other cause. A cause detail is kept at extraction only if it is at most 100 characters of `[\w./@:+<>-]` (plus one space before a service name): error text with shell in it (`` `curl …|sh` ``, `$(…)`) gives the class alone, and a detail from an older ledger that fails the rule is neither probed nor repeated. The probe runs at PreToolUse on A, unless R or a sibling's R already succeeded in the session. **Present:** deny, "[twice:<id>] <condition> right now (probe: <what was checked>). Run `R` first, then `A`." The probe is the evidence that the condition holds now; the lesson only says which probe and which fix, so no verification or approval is needed. A lesson with no cell in this runtime validates from any deliverable cell of **the same workspace** in another runtime (a transferred validate: the same probe and fix; never another workspace, where the same action key may be another project). One deny per probed condition per session, whichever sibling fix it names. **Absent:** nothing is said; a `probe-absent` intervention is recorded, which treats nothing, so the session stays an untreated observation (trials, necessity, base rate read its actions as they came). **Unknown, a probe error or timeout:** nothing (fail open). Probe results are cached per session. Budget: at most 50 ms of probes per PreToolUse, counted by worst case (TCP 30 ms, filesystem and environment 1-2 ms), so at most one TCP probe
  - **validate compliance:** followed = R ran, then A (success or failure, as for any delivery); ignored and A failed with S = the probe was right (ignored_failure). Ignored, or R failed, and **A worked without R = a false alarm** (`probe_false_alarm` evidence: no evidence about R either way, and a base-rate miss). When the last word on a failure's probe in a workspace (any runtime, the lesson or a sibling) is a false alarm, not a resolution or a followed success, validation of it pauses there until R is seen working again. That is what stops a probe that outlived its condition (S10: nothing listens on :5432 once Postgres is gone, but the tests no longer need it) after one deny
  - **record validate**: for a condition no probe can check (a bare worktree, a retired API version, a lint hook, a license state), Twice's own record stands in for the probe. A clean, safe lesson (prerequisite or variant, an identified cause: a known class, or `unknown` with a specific detail such as a structured error code, `approval_required`; never unsafe or read-suggested), from tentative on, denies A when A failed with S on the **first attempt in every one** of at least `RECORD_MIN` of the last 20 base-rate units here, or, where that record is mixed, when this call falls on the lesson's **exposure** (§4: "[twice:<id>] Not running `A`: with amount ≥ 659 it failed with <cause> on the first try in all 4 sessions here that ran it so, and otherwise passed (8 sessions) …"), (the lesson's cells in this workspace, pooled over runtimes). For a **variant**, `RECORD_MIN_VARIANT = 1`: its condition is the form of the call itself (a retired endpoint, a bare repo, a missing flag), and a deny whose A would have worked costs a turn, never extra work, since A' does what A does. For a **prerequisite**, `RECORD_MIN = 5` (Laplace P(fail) ≥ 0.85): its condition is a state that comes and goes (a service, a token, a license), and a 50% condition fails 2 first attempts in a row a quarter of the time, after which the deny censors the record it rests on (Phase 3: at 2, 10 of 13 such denies on a 40% condition were false). "[twice:<id>] Not running `A`: it failed with <cause> on the first try in each of the last n sessions here that ran it (no live check can see this). `R`." It never runs when the cause is probe-able (the live probe decides) or after a false alarm here. It cannot confirm itself: a first A it censored is **no** base-rate observation (unlike a probe-confirmed deny, it saw nothing), so the record grows only from sessions it did not deny, above all the 10% holdout (`sha256(session ‖ lesson) mod 10 = 0` runs A untreated and records a holdout). One untreated first attempt that passes ends it until the last 20 units have all failed again; a deny the agent ignored, after which A passed, is a false alarm, which pauses it as it pauses a probe. A followed deny adds belief at `w_f = 2 · base_rate` and no unit of support, as proactive context does. One deny per failure (action, cause class and detail) per session
  - **declared probes** (proxy and SDK): for a condition no failure text or local check can prove (a license, a suspension, a dependency's health, a flag), the user may declare a read-only check: a tool of the same MCP server whose name reads (`get_…`, `…_status`) or an allowlisted http(s) GET, with `{arg}` filled from the call at hand, and a regex that means "present". It is keyed by the lesson's action and cause (and detail): Twice runs it (1 s budget, outside `decide()`) only before a call that such a lesson would deny, and `decide()` treats its verdict exactly as a built-in probe's: present, deny with R from tentative on; absent, a `probe-absent` observation; unknown, nothing; a false alarm pauses it. It is never run on a prompt (there is no call to check yet), and never taken from error text
  - **learned checks** (the MCP proxy, only with `--learn-checks`; Phase 3): the declaration an operator would write, found in the ledger. For an MCP lesson, the sessions where the agent itself called a read-only tool of the same server (by name, the declared-probe rule) before any fix, labeled *present* when the call then failed with S and *absent* when it passed with no fix, and the output's top-level fields: a field that separates them with no exception is the check (`crm/get_account_status`, `license = active`). It is accepted when chance explains the separation at most 1% of the time (exposure's test, §4), or, since agents read state mostly after a failure and seldom in a session that goes fine, when the lesson's structured error code names the field or its value (`license_active`, `account_suspended`, `refund_hold`), every one of ≥ 3 failures read that value, no untreated pass did, and the field varies among the tool's reads here. Its arguments are the ones the agents used, a value that is the gated call's own argument becoming `{arg}`; it must be the same template every time. Stored in `checks`; the proxy runs it like a declared check (same budget, same verdicts, a false alarm pauses it). Opt-in because Twice then makes calls of its own.
  - steer only for verified lessons whose `base_rate ≥ 0.9` with a recent failure (approved), unless a probe just found the condition absent
  - rewrite only for read-only tools
- **session_start / prompt** carry context: user-taught policies, facts, and proactive lessons with `base_rate ≥ 0.3`. Budgets are 1,500 and 600 characters. A proactive lesson goes in the session-start brief only where this workspace's sessions usually run its action (`P(A) ≥ 0.3` with no intent yet, from ≥ 5 sessions of history); otherwise it waits for a prompt that predicts A (the predictor below) and is said there in its verified words. In a workspace that runs many kinds of task, the brief would tell every task about it, and after a change it would be stale in all of them before any session could show the change.
- **probe-gated up-front context**: when the lesson's condition can be probed (the validate probes above), predictive up-front context is said only while the probe sees the condition, in the probe's words. As for validate, the probe is the evidence, so this holds from tentative on and for another runtime's cell of the same workspace, whether or not the record marked the lesson for up-front context (those speak only on `present`; a marked one of this runtime falls back to the prediction below when the probe can't tell): "[twice:<id>] Nothing is listening on :5432 (postgresql) right now (probe: …), and this task will likely run `A`: run `R` first." Absent, or paused after a false alarm here: nothing (the session stays an untreated observation). Unknown: the prediction alone, as below. A followed line whose probe saw the condition is `w_f = 2` and a unit of support, as for a validate deny.
- **record-gated up-front context**: likewise, where no probe can check the condition but the record is all failures (record validate's rule: A failed with S on the first try in every one of the last `RECORD_MIN` units here, 1 for a variant, pooled over runtimes), a lesson from tentative on speaks on a prompt that predicts A, in the record's words: "[twice:<id>] In this repo, `A` failed with <cause> on the first try in each of the last n sessions that ran it. If this task runs `A`, `R`." Not after a false alarm here. A context line before the deny is a second decision for the agent, so this is what keeps the gain when denies are followed no more often than context.
- **predictive up-front context** (prompt only): an unverified lesson (tentative, candidate or shadow, ≥ 1 independent unit of its own in some cell of this workspace, a clean safe prerequisite or variant, first attempts failing ≥ 30% here, pooled over runtimes) speaks on the prompt when the ledger predicts this episode runs A. The mark of any runtime's cell here counts for every runtime (the condition is the workspace's: a service, a license, a lint hook), as a hint and a validate from another runtime here do. The prompt must predict A: `P(A | workspace, prompt) ≥ 0.3`, from the past episodes here whose intent shares the most idf-weighted terms with the prompt, smoothed toward the per-session rate. Worded "In this repo, `A` failed with S in h of the last n sessions that ran it; `R` fixed it in k sessions (not yet verified). If this task runs `A`, run `R` first." Never at session start: with no intent yet it would go to every session, and after a change every one of them would be stale. The 10% holdout applies. Retraction: §6.

**Compliance** is observed in the same stream within the next 5 tool calls:
- `followed` = R succeeds before A is re-attempted
- `ignored` = A is re-attempted first
- `pre_treated` = R had already succeeded
- `unobserved` = neither
- `unactionable` = delivered after A was already chosen

Only followed and ignored count. Escalation: context → steer after 2 *actionable* ignored_failure. De-escalation: one level per followed_failure.

## 8. Learning from conversation

Extraction runs on each human message. Rejected before extraction:
- questions
- pleasantries ("never mind", "no worries", "no problem")
- third-person habit statements ("it always fails")
- quoted or fenced text
- anything beyond the first 3 sentences

Recognized:
- **Strong explicit instruction** on an **attested channel** (live prompt hook, `twice teach`, `/twice`; the prompt hook's copy counts as attested only once the same session's untampered transcript has the same user line, since an agent can feed the hook by hand): markers are "from now on", "always", "never", "remember", "don't … again", "use X not Y". Becomes an **active user-taught policy**: context level, `verification = unverified`, workspace scope unless "everywhere/globally". Twice echoes it ("Twice: noted …") so it can be undone.
- **Softer correction** ("no, …", "that's wrong, …"): candidate policy. It becomes active when the same instruction (polarity-aware clustering: equal polarity, Jaccard ≥ 0.5, ≥ 1 shared content token of ≥ 4 chars) recurs in a second independent unit. Opposite polarity on the same subject gives `contradicts`, and the newer one wins.
- **Fact** ("our X is Y", "X moved to Y", "I already …"): `Fact(subject_key, value)`. A new value for the same subject supersedes the old (`valid_to`, `superseded_by`).
- **Unattested text** (transcript backfill of text the agent could have written) and **agent-relayed teaching** (MCP/SDK `teach`): candidate only. Agent-relayed text carries user authority only where an attested user prompt in the same session extracts to the same instruction (same polarity, no opposed entity, Jaccard ≥ 0.5 of the extracted bodies) or the same fact: then it is that prompt's own policy or fact (the user's words, strength and source event) and the relay adds nothing. A question, a flipped instruction or a one-off request relayed as a rule stays an agent-relayed candidate. An attested instruction near an agent-relayed or backfilled candidate never promotes it: it forms its own policy, which supersedes the candidate once active.
- **Subject keys** (the program, tool and file entities mentioned) let a newer policy supersede an older one on the same subject.
- **User-taught with ≥ 2 followed_failure:** capped at explain, and asked once at session start: "You told me X; it failed N times with S. Keep? (twice approve / off)".
- **At the action it names** (pre_action, a deny with the user's own words; Phase 3). An active policy of the user's own (`authority = user`: strong, attested; not a correction, unattested or relayed one; at context level, so not one capped at explain) denies a call that goes against it, once per policy and session, with no holdout: the user's words are the authority, not Twice's inference. Two shapes are recognized, both without guessing: (1) the call's program is one the policy says not to use ("use pnpm, not npm" and `npm install zod`); (2) the policy says always to use a flag ("always run the auth tests with `--runInBand`"), and the call is, without that flag, a command the agent ran with it successfully in the session where the user said it (the instruction's scope as observed, not what "the auth tests" might mean). "[twice:<id>] Not running `pnpm jest src/auth` without `--runInBand`. Your instruction: …". Instructions about arguments ("never scale prod below 2 replicas", "approval before any refund over $500") are not parsed into denies; their failures teach lessons from outcomes.

## 9. Consolidation and decay

The Phase 3 job:
- merges equivalent lessons (e.g. after a `key_ver` change)
- marks contradictions
- picks sibling winners by value
- applies read-time lifecycle
- emits a reviewable diff

It never rewrites the ledger. Abstraction hypotheses are **cut** until the lab shows they reduce repeat failures.

## 10. Where an LLM may help

Optional, off every hook path. It may phrase an `unknown` cause or summarize an episode for `why`. Its output is stored as `llm-proposed` and never changes a state, a score or a level.
