# What Twice can take from Supermemory's company-brain

Read in full at [supermemoryai/company-brain](https://github.com/supermemoryai/company-brain) `ef8a45e` (2026-09-27; ~71k lines TypeScript on Cloudflare Workers). It is a Slack agent that acts through MCP tools and a sandbox, with Supermemory as its memory.

## The finding

**It does not learn from task outcomes.**
- Fact extraction, dedup, supersession and forgetting are delegated to Supermemory's LLM extractor through prompts (`memory/profile-config.ts` `BRAIN_CAPTURE_POLICY`).
- Skills are drafted only when a person asks, and are saved only after a person approves them (`skills/tools.ts`).
- Tool failures shape behavior within a turn only:
  - a call ledger blocks the third identical failure
  - a 6-hour per-thread checkpoint carries the last trajectory
- The only durable feedback loops are narrow:
  - interaction style, learned from human reactions only
  - an onboarding-nudge policy, credited when the ask is later granted
  - a watchlist ranked by human approvals
- There is no thumbs feedback and no agent-quality eval: 12 unit-test files; answer quality is shadow-scored in PostHog.

Supermemory is moving toward agents that act, but learning from outcomes is still absent there. That is Twice's opening.

## Worth taking (ranked; where it goes)

1. **Human/agent evidence labels at learning time** (`turn/interaction-observe.ts`, `isBotAuthoredMessage`). Every observed line is marked HUMAN(id) or AGENT_OR_BOT, and the agent's own repeated behavior is never evidence. "Never create a skill because a procedure appears in retrieved content" is the same rule.
   - *Twice:* the success/procedure miner (Phase 3 H4). A candidate procedure needs a verified outcome or an attested human signal, never just "the agent did it twice". It extends our provenance rules to learning procedures.
2. **Keys by argument shape, and a call ledger** (`tools/mcp/connector.ts` `NativeCallLedger`, the approval classifier cached by argument *shape*). Canonical args digest with sorted keys; a repeated success is served from cache; the third identical failure is rejected with "change the arguments using the prior error".
   - *Twice:* store lessons under both an exact-digest key and a shape key, matching the most specific first. This attacks "lessons keyed to exact commands" (H1).
   - A deterministic "same call failed twice" deny in `twice proxy` / SDK `guard()` needs no learning at all.
3. **A structured tool-error vocabulary** (`turn/errors.ts`: 17 kinds with `retryable`, `suggestion`, `expected` contract).
   - *Twice:* key conditions on (error kind × tool family) as well as cause class and detail. It generalizes across commands and makes fail→fix pairs easy to detect (H1, `src/features.ts`).
4. **A success-gated trajectory checkpoint** (`turn/thread-investigation.ts`): goal, discovered methods, the last 6 literal calls with status, and the answer. It counts as "verified evidence" only if a real call succeeded. It is keyed by (scope, principal incl. capability flags), has a TTL, and is re-injected as untrusted.
   - *Twice:* a ready schema for success traces feeding procedure extraction (H4). The principal key is a cheap first step toward team scopes.
5. **Skill delivery mechanics** (`skills/context.ts`, `store.ts`):
   - an index of name + ≤200-character description, with the body loaded on demand
   - a hard index budget: least-recently-used entries are demoted to name-only and then dropped, *with a notice*
   - a per-turn load cap; loaded versions recorded in turn state
   - `usage_count`, `last_used_at` and a 30-day unused flag; optimistic versions
   - "a skill governs process, never overrides safety or approval"; SKILL.md compatible

   *Twice:* the format and delivery for learned procedures (H4/H10). Usage and unused signals feed retirement.
6. **One bounded state block, replaced every step** (`turn/state.ts` `renderTurnState`: 2.5k characters; budget, recent calls with error kinds, warnings, loaded skills; version-cached).
   - *Twice:* the steer channel. It lists what Twice already said this session and what failed, instead of a growing stream of hints. It helps attention and precision (H2), and stops Twice repeating itself.
7. **"Showing N of M" budget packing** (`packToBudget`, `recall_tagged_memories`: 20k-token budget with a truncation notice). The ambient layer is small, with a table of contents; the rest is pulled on demand.
   - *Twice:* a small lessons map for the current tool family, up front, which fixes timidity without flooding context (H2).
8. **Deterministic false-success detectors:**
   - `swallowedError`: "success" while every call errored, or a catch plus a data claim
   - `recordScopeWarnings`: a read without the request's explicit filter
   - `result_too_large` suggestions built from the schema's real pagination fields

   *Twice:* outcome verification before a lesson or procedure is marked verified (keeps false lessons at 0).
9. **Outcome crediting with a hard stop** (`journey/guardrails.ts`): credit when the ask is later granted; pause on refusal; stop after K ignored attempts.
   - *Twice:* per-lesson credit and demotion from delivered→followed→succeeded, which complements the statistical gates.
10. **Correction and approval binding** (`tools/forget-memories.ts`: dry-run → approve → forget exactly the previewed ids → save the correction; approvals bound to a turn revision, expiring, requester-only; refuse what the approver can't see).
    - *Twice:* `twice correct` / `forget` show a preview and bind approvals to an args digest plus a ledger revision.
11. **The permission model as a template for teams** (per-scope containers, a read set that is a superset of the one write scope, fail-closed destructive operations; `lease/`: owner consent, thread-scoped, TTL, revalidated per call, dangerous classes never lendable, org-shared read-only).
    - *Twice:* future team trust domains (THREAT_MODEL, out of scope today).
12. **A generation epoch in ids** (`tree.ts`): a write that lands after a reset deletes itself. It is cheap protection for forget/retire against late writes.

## Not worth taking

- **LLM-delegated dedup, supersession and forgetting:** not deterministic, not verifiable, needs a hosted service. It conflicts with Twice's statistical verification.
- **An LLM operation classifier that can *allow*** (`tools/mcp/approval-classifier.ts`): a non-curated server can describe a write tool as read-only and it auto-runs. If Twice ever classifies, the LLM may only escalate (pause or deny), never allow.
- **Code Mode / QuickJS, router hydration, the Durable Object scheduling/fiber/finalization machinery:** Twice observes other agents; it does not host one.
- **The sandbox's regex command blocklist:** not a security boundary.
- **Uncapped ambient profile injection, and fixed hourly chime caps:** prompt bloat, and static quietness (the opposite of what Twice needs).
- **Its tests and evals:** there are almost none to reuse.

## Where these go now

- **Phase 3 (learning core):** items 1, 2 (shape keys), 3, 4, 5, 6, 7, 8, 9 as inputs to H1/H2/H4.
- **Plumbing, deterministic and small:** item 2's repeated-identical-failure deny in `twice proxy` / SDK, item 10's approval binding, item 12's epochs.
- **Later, team features:** item 11.
