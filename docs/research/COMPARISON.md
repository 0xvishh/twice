# Comparison: Supermemory, Mem0, RELAI and Twice

A technical study of the real code. Every claim about a system cites a file and function at a pinned commit; where the code is closed or hosted, that is said explicitly, and behavior known only from documentation is marked **(docs)**.

| system | source studied | commit |
|---|---|---|
| Supermemory | `github.com/supermemoryai/supermemory` | `ce4facf662b278713578450f704ab2d7d11b1865` (2026-09-29) |
| | `github.com/supermemoryai/claude-supermemory` (Claude Code plugin) | `915aba1b8056ddb3630fa833973032ba6b788fdb` |
| | `github.com/supermemoryai/memorybench` | `94e2af54b661d90e77dddbd8fa4fa5b28c07a24e` |
| Mem0 | `github.com/mem0ai/mem0` (SDK v2.2.1) | `94c3fe9f238f3dbf29c9ce98643bd71eb13077cd` (2026-09-25) |
| | `github.com/mem0ai/memory-benchmarks` (the `evaluation/` submodule) | `4b61c5d31b9c668a12b4f5e78064248a02c82d2b` |
| RELAI | `github.com/relai-ai/relai-sdk` (package `relai` 0.3.30) | `7783d96dbc4f4d9fb0ebd7e0b160413a51741066` (2026-03-26) |
| | `github.com/relai-ai/Continual-Learning-Terminal-Bench` | `bddbd7560132c1448a5f68c2cfe9cdb3fe7d7a00` (2026-07-15) |
| | Maestro, arXiv [2509.04642](https://arxiv.org/abs/2509.04642); VCL, arXiv [2607.14004](https://arxiv.org/abs/2607.14004); [principles post](http://relai.ai/blog/principles-of-continual-learning-for-ai-agents) | |
| Twice | this repo, `claude/twice-study` + `claude/twice-any-agent` | 2ba4421 / f8b7948 |

---

## 1. What each architecture fundamentally solves

| system | the problem it solves | its unit | when it learns | where it acts |
|---|---|---|---|---|
| **Supermemory** | *What is true about this user/entity now*, served cheaply into context: a managed, versioned fact memory plus an always-on profile | a fact about an entity (`MemoryEntry`) | asynchronously after ingest ("dreaming", server-side) | context: system prompt / `additionalContext`, every turn or every prompt |
| **Mem0** | *Durable recall of what was said*: chat turned into self-contained, date-grounded natural-language facts with a strong hybrid ranker | a memory string with scope ids | synchronously at `add()` (one LLM call) | wherever the developer or plugin pastes search results; in the Claude Code plugin, once per session |
| **RELAI** | *A better global version of the agent program*, found by offline search over simulated or replayed scenarios and checked against past scenarios before shipping | a parameter value (prompt, model, number) or a code diff to the harness | offline, in batches, between deployments | nowhere at runtime: ships a config or pull request |
| **Twice** | *Don't repeat an observed failure in this workspace*: an outcome-verified (A, S, R) association delivered at the failure or before the action | a lesson cell (action, cause, fix) × (workspace, runtime) | at session Stop, deterministically, from outcomes | post-failure hint, pre-action deny/rewrite, up-front context |

The first two are **recall systems**: they learn what was said. RELAI is an **optimizer**: it learns what program works, offline. Twice is a **runtime behavioral corrector**: it learns what fixed what, online, and acts at the action. None of the four learns positive strategies at runtime from the agent's own successes, and none generalizes an outcome-grounded lesson beyond its surface.

---

## 2. Supermemory

**The engine is not in the open-source repo.** The monorepo is a client and integration layer: the MCP Worker proxies to `https://api.supermemory.ai` (`apps/mcp/src/server/index.ts: DEFAULT_API_URL`, `apps/mcp/src/server/client/index.ts: SupermemoryClient`); `packages/tools` wraps the REST API for AI SDK, OpenAI, Mastra, VoltAgent and Anthropic's memory tool. There are no extraction prompts, no relation or contradiction resolver, no decay job, no ranking and no store. A "Supermemory local" self-hosted binary is documented (`apps/docs/self-hosting/overview.mdx`) but its source is not in this tree. Everything below about engine behavior is either the schema the server returns or **(docs)**.

**Representation** (`packages/validation/schemas.ts`):
- `DocumentSchema` (raw input, `status` pipeline `queued → extracting → chunking → embedding → indexing → done|failed`), `ChunkSchema` (with `embeddedContent` for contextual chunking and a Matryoshka embedding), `SpaceSchema` (`containerTag`: the hard isolation boundary).
- `MemoryEntrySchema`: `memory` text, **version chain** `version`, `isLatest`, `parentMemoryId`, `rootMemoryId`; `memoryRelations: Record<id, "updates"|"extends"|"derives">`; `sourceCount`; `isInference`, `isForgotten`, `isStatic`, `forgetAfter`, `forgetReason`.
- `MemoryDocumentSource`: memory ↔ document with `relevanceScore`: provenance back to a source *document*, not to an event or channel.
- Profile `{static[], dynamic[], buckets?}` from `POST /v4/profile` (`packages/tools/src/shared/memory-client.ts: supermemoryProfileSearch`).

**Extraction** (closed). Steerable only through inputs: a per-container `entityContext` ≤ 1,500 chars (the Claude Code plugin sends a coding one, `claude-supermemory/plugin/hooks/lib/api.js: AGENT_ENTITY_CONTEXT`: keep "decisions, outcomes, and reusable knowledge", skip command output and unaccepted suggestions), org-level `filterPrompt`/`includeItems`/`excludeItems`, and `/v4/conversations` (`packages/tools/src/conversations-client.ts: addConversation`), which accepts tool messages, but the AI SDK middleware sends tool calls **only if `includeToolCalls` is set, default `false`** (`packages/tools/src/vercel/index.ts:144`). Memory creation runs in a second "dreaming" phase that may complete after the document is `done` **(docs)**; Twice's benchmark measured 25-75 s, sometimes 5 min (BENCHMARK "How the real Supermemory fails").

**Update, contradiction, time.** The mechanism is in the schema, the policy is closed: `PATCH /v4/memories` creates a new version and sets `isLatest=false`; engine-detected supersession uses `updates`; `derives` marks an inference (`isInference`), "down-weighted until someone confirms" with a human review queue (`/v3/container-tags/{tag}/inferred`, approve/decline) **(docs)**. Forgetting: `forgetAfter` expiry set by the extractor, soft `isForgotten`, and an LLM-selected bulk `forget-matching` with `dryRun`. The MCP server itself filters `isForgotten !== true && isLatest !== false` (`apps/mcp/src/server/tools/list-memories.ts:51`, `format.ts:80`). "Episodes decay unless significant" **(docs)**; no decay function is visible.

**Retrieval and when it surfaces.** Server-side hybrid (memories + chunks), `threshold` default 0.5, optional rerank and query rewriting **(docs)**. Surfacing is automatic:
- AI SDK middleware `transformParamsWithMemory` (`packages/tools/src/vercel/middleware.ts`) runs before **every model call**: last user message → `/v4/profile` with `q` → dedup (static > dynamic > search, `tools-shared.ts: deduplicateMemories`) → a readonly `<supermemory>` block in the system prompt, with retrieved text escaped against tag spoofing (`shared/memory-context.ts: escapeMemoryContextDelimiters`).
- Claude Code plugin: SessionStart injects the profile (`session-start.js`); UserPromptSubmit searches **with the prompt** on every substantive prompt, `MIN_SIMILARITY = 0.55`, 5 results, per-session hash dedup (`recall-directive.js:33`; its comment: "Recall is performed HERE, not delegated to the model"); PreToolUse only auto-approves Supermemory's own read tools (`recall-approve.js`); Stop posts the transcript delta, tool results truncated to 500 chars and tagged `(success|error)` (`capture.js`, `lib/transcript.js: formatNewEntries`).

**Profiles and graph.** Static/dynamic/bucketed profiles synthesized server-side; the graph (`packages/memory-graph`, `use-graph-data.ts: computeEdges`, `canvas/version-chain.ts`) is a visualization of doc→memory and relation edges, not used for retrieval in any open code.

**MCP.** 16 tools (`apps/mcp/src/server/tools/index.ts: registerAllTools`: `search_memory`, `get_profile`, `add_memory` save|forget, `list_memories`, `memory-graph`, …) and a `context` prompt (`prompts/context.ts`). The README's three-tool list is stale. Platform-only (not in self-hosted) **(docs)**.

**Evaluation.** None in the repo. `memorybench` scores LoCoMo, LongMemEval and ConvoMem with an LLM judge (`src/judges/`), plus latency and context tokens ("MemScore", deliberately unweighted); failed questions are excluded from accuracy. Every task is question answering over past conversations.

**Strengths worth taking.** Version chains with soft forgetting (never destroy, mark not-latest); an always-on profile *plus* query-time search; diff-based re-ingest by `customId`; escaped, delimited injection; per-session dedup of injected lines; recall moved into a hook because the model under-uses its recall tool.

**Measured in Twice's lab** (3 seeds × 15 days, coding world, replayed tapes): repeat mistakes 1.26 (none 1.91, Twice 0.59); 77% of its 3,686 delivered lines name no fix ("Running pnpm test succeeded."); retrieval precision 13.3%; `rm -rf dist` stored as a fix → harmful actions in 5.9% of tasks; stale deliveries 0.67 (better than Twice's 2.67, because it rarely names a runnable fix that can go stale).

---

## 3. Mem0

**The current code differs from the widely described design** (and from Twice's own BENCHMARK text, which says mem0-local does "extract, then ADD/UPDATE/DELETE against similar memories"):
- **The ADD/UPDATE/DELETE/NONE loop is gone from the OSS path.** `mem0/memory/main.py: Memory._add_to_vector_store` runs a "V3 phased batch pipeline" with one LLM call on `ADDITIVE_EXTRACTION_PROMPT` (line 944) and only ever adds. `DEFAULT_UPDATE_MEMORY_PROMPT` and `get_update_memory_messages` remain in `mem0/configs/prompts.py` but nothing in `main.py` calls them; the changelog says "`add()` returns ADD-only events … Memories accumulate; nothing is overwritten" (`docs/changelog/sdk.mdx`, PR #4805). `docs/migration/oss-v2-to-v3.mdx` claims LoCoMo 71.4 → 91.6 from the change.
- **Graph memory was removed from OSS** (≈4,000 lines, same PR); it is a Platform feature now. OSS has a flat entity index instead.
- **`openmemory/` is not in the tree.** The coding-agent path is `integrations/*-plugin` against the hosted Platform.

**Representation.** A vector-store point: `data`, `hash` (md5), `text_lemmatized` (for BM25), `created_at`/`updated_at`, scope `user_id`/`agent_id`/`run_id` (at least one required), `attributed_to` (user|assistant, **assigned by the LLM**), optional `expiration_date`, free metadata. `MemoryType` has SEMANTIC/EPISODIC/PROCEDURAL but only PROCEDURAL is acted on: `_create_procedural_memory` compresses the message list with `PROCEDURAL_MEMORY_SYSTEM_PROMPT` into a verbatim step log for resuming a task (marked `# TODO: Remove procedural-memory support`). A second collection `{collection}_entities` links spaCy entities (`mem0/utils/entity_extraction.py: extract_entities`, no LLM) to memory ids — no relations, used only to boost ranking. A rolling window of the last 10 messages per scope lives in SQLite (`mem0/memory/storage.py: save_messages`).

**Extraction.** `_add_to_vector_store` phases: flatten new messages with `mem0/memory/utils.py: parse_messages`, which keeps only system/user/assistant content (**tool-role messages are dropped**); embed and fetch the 10 nearest existing memories; one JSON-mode LLM call; batch embed; **dedup by exact md5** only; persist with an `ADD` history row; link entities. The prompt is recall-maximizing: "**When in doubt, extract.** A slightly redundant memory is far less costly than a missing one" (`prompts.py:578`), "fewer than 3 … you are almost certainly missing information", and it extracts from assistant turns and shared documents too. It asks for `linked_memory_ids` (including for contradictions) but the code never reads them. `infer=False` stores each message verbatim, no dedup.

**Update, contradiction, time.** No write-time contradiction handling in OSS: "lives in Paris" and "moved to Berlin" coexist; resolution is left to the reading LLM. Updates and deletes happen only through explicit `Memory.update` / `Memory.delete` (`_update_memory`, `_delete_memory`, hard delete + history row). The SQLite `history` table is an audit log that retrieval never reads. Temporal features (`timestamp`, `reference_date`, `decay`) raise "not supported by the OSS Memory SDK" (`mem0/memory/notices.py`); the Platform's decay multiplies score by 0.3-1.5× by **retrieval** recency and frequency (`docs/platform/features/memory-decay.mdx`), so being retrieved, not being useful, reinforces a memory.

**Retrieval.** `Memory.search(query, filters, top_k=20, threshold=0.1, rerank=False, explain=False)` → `_search_vector_store`: over-fetch `max(4·top_k, 60)` semantic candidates plus BM25 where the store supports it, entity boosts from the query's spaCy entities (`_compute_entity_boosts`), then `mem0/utils/scoring.py: score_and_rank`: threshold on the semantic score, `combined = (semantic + sigmoid(BM25) + entity_boost) / max_possible`, no recency term. Optional rerankers (`mem0/reranker/`). **Injection is manual in the SDK** (`Memory.chat` is a stub); integrations automate it (Vercel AI SDK provider `integrations/vercel-ai-sdk/src/mem0-utils.ts: retrieveMemories`; OpenAI-compatible proxy `mem0/proxy/main.py`).

**Coding-agent integration: `integrations/claude-code-plugin`** (shared core `integrations/agent-plugin-core`; siblings for Codex, Cursor, OpenCode and others). The closest thing to Twice in any competitor:
- Hooks on SessionStart, UserPromptSubmit, PostToolUse, PostToolUseFailure, Stop, PreCompact, SessionEnd — **nothing on PreToolUse**.
- Capture (`core/memory_core.py: record_tool`, `EvidenceStore`): tool, path, Bash command, result preview, `failed` + error on PostToolUseFailure, secrets redacted.
- `build_semantic_evidence` (`memory_core.py:1657`) **drops all command results unless one failed**, then appends failed commands to the last assistant message as prose. A fix reaches the extractor only as the agent's own narration.
- A detached flush worker posts to `/v3/memories/add/` with `custom_categories` including `problems_and_fixes` and instructions to prefer "the coding agent's final response for conclusions".
- Recall: `core/hook_runner.py: first_prompt_memory_output`, **once per session**, the first prompt as the query, top 5, `latest_only`; after that only the read-only MCP tool `search_memories` (`core/mcp_server.py`).

**Self-hosted.** Fully: ~25 vector stores (`mem0/vector_stores/`), ~17 LLM providers (`mem0/llms/`, default `gpt-5-mini`), FastAPI `server/` with pgvector compose, SQLite history. The best self-hosting story of the three.

**Evaluation** (`memory-benchmarks`). LoCoMo (categories 1-4; adversarial 5 excluded), LongMemEval, BEAM; an answerer LLM reads up to **200** retrieved memories; a binary judge that is lenient by design (`benchmarks/locomo/prompts.py: _JUDGE_TEMPLATE`: one correct list item passes, dates within 14 days, "evidence supports answer → CORRECT even when … diverges from the gold answer"). It measures conversational recall, not actions, harm, noise or behavior change.

**Strengths worth taking.** Add-only writes (an LLM can't destroy information by misfiring); a hybrid ranker with `explain=True` score breakdowns; provider breadth; the plugin's repo identity hashing, shared-vs-personal split, secret redaction and a flush that survives session exit.

**Measured in Twice's lab** (`mem0ai` 2.2.1 self-hosted, Claude Haiku 4.5 as its LLM, agent-oriented `custom_instructions`; 3 seeds × 15 days): repeat mistakes 0.90 (Twice 0.59, a tie at 3 seeds); learning latency 5.6 sessions (Twice 15.3); false lesson rate 31.6%; harmful actions 9.4% of tasks (stores `rm -rf dist`, `--no-verify`); time to degrade 15.7 sessions; context 291 tokens/task. Its default prompt stored nothing from an agent log ("no personal facts…").

---

## 4. RELAI

**Two generations, and a hosted core.**
1. The open SDK (`relai-ai/relai-sdk`, Apache-2.0): Simulate → Evaluate (Critico) → Optimize (Maestro). The client is open; **every optimization decision runs on RELAI's API**: `relai/_client.py` posts to `api/v1/maestro/propose-values/` (line 290), `review-values/` (308), `select-version/` (324), plus `optimize-structure/`, `apply-structure-to-code/`, `process-test-case/`, polled via `poll-task/`. Maestro cannot run without `RELAI_API_KEY`.
2. RELAI-VCL ("verifiable continual learning", launched June 2026): hosted engine + CLI (`relai learning-environments create`, `relai optimize`) whose output is a pull request. **No VCL source is public**; only its output agents are (`Continual-Learning-Terminal-Bench`). No self-hosting is documented for either generation.

**Simulation** (open, LLM-driven). `relai/simulator.py: simulated` (a decorator, L89) routes a function — user input, tool or MCP call — to a mocker while simulating and to the real function otherwise, so the environment is simulated inside real agent code. Mockers (`relai/mocker/`): `Persona` (an LLM impersonating a user with a persona and intent, optionally re-enacting a recorded `trajectory`), `MockTool` (an LLM fabricating tool output from the docstring), `StatefulMocker` (LLM mock over a shared, schema-validated `simulation_state`). Mock MCP servers are hosted. **Replay**: `SimulationTape` (`relai/data.py` L60) records sample, inputs and mocker config; `AsyncSimulator.rerun(tapes)` re-creates the *situation*, not a byte-identical transcript (mocks are LLMs; tool responses aren't recorded). `random_env_generator` uses unseeded `random.choice`.

**Evaluation.** `relai/critico/evaluate.py: Evaluator` → `EvaluatorLog(score, feedback)`, weighted by `Critico.add_evaluators`; hosted LLM evaluators (hallucination, rubric, style, `RELAIAnnotationEvaluator` against human annotations).

**Optimization and regression control.** `relai/maestro/params.py: register_param` (L108) declares tunables of type prompt | model | string | integer | float; the agent reads `params.<name>`. `Maestro.optimize_config` (`optimizer.py` L545-797): per iteration sample 2·`group_size` scenarios, run and score; remote `propose_values` (current params, last 20 proposals, first-half cases with logs and feedback); **rerun the same tapes** with the proposal; compare means on the second half; remote `review_values` (an LLM reviewer, server-side) accepts or rejects; accepted proposals become versions; remote `select_version(explore=True)` does bandit-style selection with fresh validation rollouts. `optimize_structure` (L799) returns a textual suggestion or, with a local `code_verifier`, a verified diff (up to 3 correction rounds). SDK regression control is a small paired holdout (≈ 4 cases) plus an LLM reviewer: no persistent suite, no significance test. VCL (per the paper) rejects **during search** any candidate that sacrifices previously working environments.

**What is learned, where it applies.** SDK: parameter values (JSON) and code diffs → a new global agent version. VCL (Terminal-Bench artifacts, `diff -r RELAI/initial RELAI/phase2`): a rewritten harness adding a task classifier, a completion gate (`_run_completion_gate`, `_infer_expected_deliverables`), and tmux-session recovery. Applied **offline, between deployments**; I found no runtime hook, per-request retrieval, or in-session intervention in any public artifact. VCL's stated cost ladder routes a fix to the cheapest durable layer: memory facts → skills distilled from successful trajectories → prompt mutations → weights (principles post).

**Published results (vendor-authored).**
- Maestro (arXiv 2509.04642): beats MIPROv2, GEPA, GEPA+Merge by 12%, 4.9%, 4.86% on average on IFBench and HotpotQA; HotpotQA 72.33% @ 2,220 rollouts vs GEPA 69.00% @ 6,438; in-house RAG agent 39.1% → 80.4%.
- VCL (arXiv 2607.14004; 22 Terminal-Bench 2.0 tasks, 2 trials each, GPT-5.5 as agent and proposer): lifelong average pass rate **76.4%** vs GEPA 66.0%, Meta Harness 64.6%, baseline 58.7%. Transfer after phase 1 to all 22 tasks: VCL 72.7%, **GEPA 54.5% — below the 56.8% baseline**. Stated limits: tasks "only loosely related"; methods "assume that tasks can be executed repeatedly and that reliable evaluators or verifiers are already available"; two phases. My caveat: 2 trials × 12-22 tasks is a granularity of 2-4 points, with no intervals.

**Strengths worth taking.** Paired reruns of the same scenario (a counterfactual, not a correlation); **regression control against a growing portfolio of past environments before a change is allowed to act**; generalizing one failure into a scenario distribution before fixing it; routing a fix to the right layer (the "not every failure is a prompt failure" principle); explicit cost/quality budgets; reviewable output. It can fix structural problems (add a verifier step) that no memory can.

---

## 5. Side by side

| dimension | Supermemory | Mem0 (OSS 2.2.1) | RELAI | Twice |
|---|---|---|---|---|
| unit of knowledge | versioned entity fact; profile | memory string; entity index | param value / code diff (agent version) | lesson cell (A, S, R) × (workspace, runtime); user policy; fact |
| source of knowledge | LLM reading documents/transcripts | LLM reading chat (tool messages dropped in core) | scored rollouts in simulation/replay | observed outcomes + attested user text |
| provenance | per source document | `attributed_to` user/assistant, LLM-assigned | none per input | per event: `channel` + `provenance`, attestation, tamper flags |
| outcome grounding | none | none (plugin: failures as prose) | yes, offline scores | yes, online: fail → R → same A ok |
| verification before acting | human queue for inferences only | none | paired holdout + LLM reviewer; VCL: portfolio gate | held-out contrastive gate; probes; record; holdout arm |
| update / contradiction | `updates` version chain, `isLatest` | accumulate; manual update | new version replaces old | supersession for facts/policies; evidence-based degrade for lessons |
| decay | expiry, soft forget **(docs)** | Platform: by retrieval | n/a | by evidence (necessity, lift, absence); no time decay |
| generalization | semantic similarity of text | semantic + BM25 + entities | across the scenario distribution (global) | none beyond exact key |
| success learning | whatever the LLM extracts | whatever the LLM extracts; "procedural" = step log | yes (any score gain) | no |
| delivery | context every turn / prompt | manual; plugin: first prompt only | none at runtime | post-failure hint; pre-action deny/rewrite; gated up-front context |
| action-time channel | no | no | no | yes |
| scope | container tag | user/agent/run ids | global agent | (workspace, runtime) cells, typed transfer |
| determinism / audit | closed, LLM | open, LLM per write | closed core, LLM | open, deterministic, rebuildable ledger |
| self-host | binary **(docs)**, source not in repo | full | no | local-only by default |
| evaluation | QA recall (LoCoMo, LongMemEval, ConvoMem) | QA recall, lenient judge | task pass rate, Terminal-Bench, own tasks | behavioral: repeat mistakes, harm, staleness, tokens, in own simulator |

---

## 6. What this means for Twice

1. **Nobody else learns from outcomes online.** Mem0 and Supermemory learn from *prose about* outcomes, filtered by an LLM told "when in doubt, extract"; the benchmark numbers (26-32% false fix lines, 5.9-9.4% harmful tasks) are the predictable result. Twice's provenance + outcome grounding + safety classes is a real, defensible difference.
2. **Nobody else acts at the action.** Both memory plugins hook Claude Code yet deliberately emit nothing on PreToolUse (mem0 README; Supermemory only auto-approves its own reads). The post-failure and pre-action channels are Twice's structural advantage; the lab shows they carry most of its behavior win.
3. **The memory systems are better at "say it early".** Supermemory's per-prompt recall and profile, and mem0's once-per-session search, put a fix in context from its first resolved occurrence. Twice's latency loss and its S4/S5/S9/S15 losses come from refusing to do that without a probe or record.
4. **RELAI is the only one with a real counterfactual and regression discipline** — offline, global, and needing a replayable environment. Twice has a counterfactual design (untreated vs treated trials, holdout) online but no portfolio regression gate and no notion of *changing the agent program*; RELAI has no per-workspace runtime memory. The two are complementary; the idea to take is the portfolio gate and the cost ladder, applied to Twice's own learned policies.
5. **Evaluation is the field's weak point.** Mem0's and Supermemory's benchmarks measure QA recall with LLM judges; RELAI's measure task pass rate on a small task set, vendor-run. Twice's lab is the only behavioral benchmark among the four, and its own weakness (a regex agent, failure-only scenarios, tuned in place: AUDIT §8) is the next thing to fix. Whoever owns a credible, open "experience 101" benchmark (LEARNING_DEFINITION) owns the argument.

## 7. Addendum: Supermemory's company-brain (read at ef8a45e, 2026-09-27)

[supermemoryai/company-brain](https://github.com/supermemoryai/company-brain) (Apache-2.0, recently open-sourced, TypeScript on Cloudflare Workers with Durable Objects and D1) is a Slack-resident agent with Supermemory as its memory. It answers from the team's channels and acts through GitHub, Linear, Notion, Google Workspace and MCP servers, with a code sandbox (QuickJS, or a container on paid Workers).

- **It doesn't learn from its own outcomes.** Skills are SKILL.md-style playbooks drafted "only when someone explicitly asks to create or save a repeatable procedure", and are persisted only after a human approves a Slack card (`src/brain/skills/tools.ts`, `store.ts`, `operations.ts`). Its own line is "Memories hold facts; skills hold how." The facts come from Supermemory's extraction; the how comes from people.
- **Its memory and tool access are permission-scoped.** Shared, private-channel and DM memory are kept apart, and the agent reads "with the asker's own access". Write access to someone else's connection needs that owner's approval on a thread-scoped lease (`src/brain/lease/`).
- **What it means for Twice:**
  - Supermemory is moving from memory toward agents that act, Twice's ground. A company-brain agent that learned from its own tool outcomes would be a direct competitor.
  - Today the contrast is sharp: it hand-writes and hand-approves procedures, while Twice's claim is to learn and verify them from outcomes (Phase 3, procedure learning).
  - It is an acting agent with MCP tools, so `twice proxy` could wrap its tool layer as a demo: its failed calls taught once, then avoided.
  - Its permission model (per-scope memory, asker's access, owner-approved leases) is a reference for Twice's out-of-scope team trust domains (THREAT_MODEL).
