# Twice architecture

Twice is an **experience layer** for AI agents: it observes what agents do, works out what actually caused failures and what actually fixed them, verifies that against the evidence, and changes the next agent's behavior at the weakest intervention level that works. It then measures whether behavior got better.

The unit Twice learns from is not a "memory". It is an **episode**: an intent, the actions taken, what was observed, what failed, who intervened, what resolved it, and what it cost.

> Goal: beat conventional memory systems (store text, retrieve by similarity, inject as context) on **behavioral learning**: fewer repeated mistakes, retries, tokens and human interventions, without learning false or stale lessons. Every claim is measured in the Learning Lab against a no-memory baseline and a conventional-memory baseline on identical task seeds.

## The loop

```
 runtime adapters (Claude Code, Codex, lab, MCP, SDK)
        │  canonical events
        ▼
 L0 LEDGER ── append-only, immutable, provenance on every event
        │  segment
        ▼
 L1 EPISODES ── intent · attempts · failures · interventions · resolutions · outcome · cost
        │  extract incidents (failure → … → resolution)
        ▼
 CANDIDATES ── causal hypotheses: condition · cause · failed action · resolution · outcome · scope
        │  verify: contrastive evidence over the ledger, outcomes after delivery
        ▼
 L2 SEMANTIC (facts, preferences) · L3 PROCEDURAL (procedures) · L4 CAUSAL (lessons, hypotheses)
        │  compile
        ▼
 L5 POLICY ── situation matcher + intervention level + message, with its basis
        │  retrieve for the current situation, smallest useful set
        ▼
 INTERVENE ── observe · explain · context · steer · rewrite · validate · block
        │  observe the next outcome (the loop closes here)
        ▼
 EVIDENCE ── belief, applicability, freshness update; lifecycle transitions; decay
```

Every arrow is deterministic code except where noted in LEARNING_MODEL.md (an optional LLM may *propose* phrasing or causes; it can never promote).

## Layers

| Layer | Question | Objects | Properties |
|---|---|---|---|
| L0 Ledger | What happened, exactly? | `Event` | immutable, append-only; forget/correct are *new* events; derived state rebuilds from it |
| L1 Episodic | What was the agent trying to do, and how did it go? | `Episode`, `Incident` | derived from L0; references event ids; carries cost |
| L2 Semantic | What is true? | `Fact`, `Preference`, `Entity` | bi-temporal (`validFrom/validTo` vs recorded time), scope, supersession, contradiction |
| L3 Procedural | How do we do this? | `Procedure` | ordered steps + preconditions + cost stats + alternatives |
| L4 Causal | What tends to happen when we do X here? | `Lesson`, `Hypothesis` | condition → cause → failed action → resolution → outcome; evidence dimensions; lifecycle |
| L5 Policy | What should the agent do or avoid? | `Policy` | situation matcher, intervention level, basis (user-taught or derived from a lesson) |

A fact is not a lesson, a lesson is not a procedure, a procedure is not a policy. They live in separate tables and connect through typed edges (GRAPH_SCHEMA.md).

## Canonical model (portability)

Runtimes are adapters. Each one normalizes its native trace into canonical `Event`s. An event carries:
- `runtime` (claude-code, codex, gemini, lab, mcp, sdk) and `channel` (how the event reached Twice, which decides authority: `proxy` and `sdk` for calls observed in the call path, `sdk-user` for the host app's attested user input)
- `agent` and `model`
- the `workspace` key
- `actor` (user, agent, tool, environment, twice), `kind` and `provenance`

Tool events carry frozen features:
- `tool_class`: shell, read, edit, write, search, fetch, mcp or agent_internal
- `action_key` such as `shell:pnpm test` or `mcp:browser/navigate`, with commands unwrapped from `bash -lc`
- `outcome`, `exit_code`
- normalized error, `cause_class` and `cause_detail`
- for an MCP (proxy, SDK) call, its arguments as `key=value` tokens in `cmd_norm`, ids masked (so `api_version=v1` → `v2` is a variant, another account id is not)

A lesson learned in Claude Code therefore matches the same situation in Codex. Only shell and MCP lessons transfer across runtimes; harness-internal tools stay runtime-scoped. Nothing downstream of the adapter reads a vendor format.

Delivery is the reverse: a **policy IR** (situation matcher + level + message + optional rewrite) compiled per target: Claude Code hooks at runtime, MCP tools for on-demand experience, and static exports (Agent Skills, AGENTS.md, Cursor rules) for runtimes without interception. The IR carries the evidence summary and basis so every target can explain itself.

## Retrieval: situational, smallest useful set

A `Situation` is what the agent is about to do, or just saw. It includes:
- workspace key (git remote / root commit, so worktrees and re-clones share experience)
- runtime, agent and model
- tool class and action key, plus the current error signature and cause
- intent text
- a timestamp

Retrieval depends on **when** it runs:

| moment | candidates | never |
|---|---|---|
| `post_failure` | exact (action key, cause class, cause detail) lookup | FTS, graph walks |
| `pre_action` | compiled snapshot keyed by (tool class, action key); decisions only (deny / rewrite) | context (it would arrive after the call ran) |
| `prompt` | FTS5 over user policies and facts, with a relevance floor (≥ 2 query terms matched, bm25 below a lab-calibrated cutoff); active proactive lessons for the workspace | anything below the floor |
| `session_start` | active user policies, current facts, proactive lessons (`base_rate ≥ 0.3`) for this workspace and runtime whose action its sessions usually run (else on a predicting prompt) | lessons without proactive evidence |

Results are filtered by lifecycle state, scope and validity, and ranked by `value × belief × freshness × applicability`. They are capped at 3 items and 600 characters per event (1,500 at session start).

No embeddings in the core. The lab measures whether exact situational keys plus FTS meet the precision bar. The retrieval interface accepts a semantic scorer if measurement says it's needed.

## Intervention levels and timing (weakest that works)

Levels, weakest first:
- `observe`: shadow; record would-have-fired
- `explain`: only via `twice why`
- `context`: inject a short lesson
- `steer`: deny with the verified resolution; the agent retries
- `rewrite`: change the action in transit; read-only tools only
- `validate`: probe a precondition, deny only if unmet (safe lessons, from tentative on; the probe is the evidence). Probes check only what they can see locally (a loopback port, a path in the workspace, `/usr` or `/opt`, a project's tool dirs, a regular `.env`), or what the user declared a read-only check for (proxy, SDK: below), and fail open otherwise
- `block`: irreversible danger templates only

Rewrite and block require approval.

**Timing is part of the policy.** The default is **post_failure**: "known issue here; resolved N times by R". It needs no prediction, because the failure was observed. Proactive delivery (session start, prompt, pre_action) requires evidence that the failure is common (`base_rate`) or a live probe that confirms the condition. An unverified lesson (two independent units, common failure) speaks up front only on a prompt from which the ledger predicts the task runs the failing action, worded "not yet verified", and withdraws on the first sign the prediction wasn't needed (LEARNING_MODEL §6, §7). Levels **escalate on evidence**: an actionable context delivery that the agent ignored and then failed on becomes a steer. They never escalate on frequency.

**Closing the loop honestly.** Every hook output carries a `[twice:<id>]` marker. When the transcript is ingested, results carrying that marker are **censored**: they are Twice's own interventions, not observations of the world, and never count as evidence. A deterministic 10% holdout and environment probes keep the "what happens without Twice" side of the comparison alive, so lessons can still go stale.

## Integration tiers: any agent that acts

Twice needs two things from a runtime: to see what the agent's tool calls did (observed outcomes are the only evidence, besides attested user statements) and to be in the path before a call (to deny it). Where it sits decides what it can do:

| tier | how | sees | can deny before a call | post-failure hint | session-start brief | prompt-time context, user authority | verified on |
|---|---|---|---|---|---|---|---|
| **plugin / hook** | `twice install [--agent codex\|gemini\|muse\|cursor\|hermes\|openclaw]`: the agent's own hooks (Hermes, OpenClaw: Twice's small plugin); learning from its own session log at the turn's end | every tool call and result, the user's prompts | **yes** | **yes** | **yes** | **yes** | Claude Code 2.1.285, Codex CLI 0.159.2, Gemini CLI 0.62.0, Muse Code 1.4.1, Hermes Agent 0.19.0, OpenClaw 2026.9.7 (real CLIs, below); Cursor CLI 2026.09.28 against a mock of its backend (below: what reaches its model is the backend's) |
| **proxy** | `twice proxy -- <mcp server>`: an MCP server behind Twice | that server's tool calls and results | **yes** (an `isError` result) | **yes** (appended to the failing result) | **yes** (the initialize `instructions`) | **no**: MCP carries no user prompt, so no prompt-time context and no user authority | the real `twice proxy` CLI in front of the official `@modelcontextprotocol/server-filesystem` 2026.8.31 (a session's output byte-identical to the server's own, its calls recorded as observed outcomes) and in front of a test CRM server (a declared check denying the second session's call); its tests; the support and ops worlds |
| **SDK** | `import { openTwice } from 'twice/sdk'`: the host app wraps its tools in `guard()` | the host's tool calls and results, the user's turns the host passes | **yes** (throws `TwiceDenied`) | **yes** (on the error, or `onHint`) | **yes** (`context()`) | **yes**: `user(text, {attested: true})`; the host app is the trust boundary | its tests and the support and ops worlds |
| **MCP server** | `twice mcp`: tools the agent may call (`recall`, `teach`, …) | only what the agent chooses to tell it | no | no | no | agent-relayed teaching: candidates only | its tests |
| **backfill** | `twice ingest` of Claude Code, Codex, Gemini CLI, Muse Code, Hermes and OpenClaw logs | past sessions | no | no | no | unattested: candidates only | real Claude Code transcripts; Codex, Gemini, Muse Code, Hermes and OpenClaw logs from real runs |

Cursor (CLI 2026.09.28): hooks in `~/.cursor/hooks.json`, run by the real `cursor-agent` against a local mock of Cursor's backend (below). Cursor also loads Claude Code's hooks file, with its own event names (`preToolUse`); Twice's Claude Code entries ignore them (tested), so only `--agent cursor` acts in Cursor.

Other Python agents: through `twice proxy` for their MCP tools; there is no Python SDK yet (Hermes has its plugin, below).

**Declared probes** (LEARNING_MODEL §7): on the proxy and SDK tiers the user can declare a check for a condition no failure text can prove (a license, a suspension, a dependency's health, a flag): a read-only tool of the same MCP server, or an allowlisted HTTP GET, in `$TWICE_HOME/probes.json` (`{"<server>": [{"when": "refund", "cause": "conflict", "call": {"tool": "get_account_status", "args": {"account_id": "{account_id}"}}, "present": "\"license\":\"active\""}]}`); in the SDK, `openTwice({ probes: [{ when, cause, check(args) }] })`. Twice runs it only before a call that a lesson about that action and cause would deny, and only its answer (present, absent, unknown) reaches `decide()`, which treats it as it treats a built-in probe. A check whose tool doesn't read by name (`get`, `list`, `status`, …) or whose URL isn't http(s) is dropped; nothing is ever probed from error text.

## Proxy (`twice proxy`)

A pass-through between an MCP client and the server it spawns, newline-delimited JSON-RPC 2.0 both ways (`src/proxy.ts`). Every `tools/call` goes through the live adapter (`src/adapters/live.ts`): the call and its result become canonical events (runtime `mcp`, channel `proxy`, provenance `agent-action` / `observed-outcome`), `decide()` runs unchanged on a Claude Code-shaped input, and a deny is answered to the client as the tool's result, so the server never sees the call. The workspace is declared (`--workspace`, default the cwd's repo). A session is the client's connection; the proxies one client process spawns at start-up (same parent pid and start time, started within the same 10 s window; Linux) share it, so a fix on one server for a failure on another is one incident, while a proxy started later (a restart, a long-lived client's next conversation) is a session of its own; a call sent before the server answered `initialize` waits for it (its name keys the call); each proxy's brief carries only its own server's lessons. It fails open: a line it can't parse, a ledger that won't open, any error, passes through. Measured (`test/proxy/latency.test.ts`, a lesson naming the tool so `decide()` runs): p50 ~3 ms, p95 ~7 ms added per `tools/call` (budget 30 ms).

## SDK (`twice/sdk`)

`openTwice({ workspace, probes? }).session(id)` gives `context()` (the brief), `user(text, { attested })`, `guard(name, fn, { failed?, onHint? })` and `end()` (`src/sdk.ts`, runtime `sdk`). `guard` gates each call (a deny throws `TwiceDenied` and `fn` never runs) and records its real outcome: a throw is a failure, its message gets the hint appended; `errorText()` gives the cause rules an error's HTTP status, message and explicit code. Learning happens at `end()`.

## Hooks (Codex CLI, Gemini CLI)

Verified by running the real CLIs (npm, Codex 0.159.2 and Gemini CLI 0.62.0) against a local mock model so their hooks fired and their logs were written for real, first with a hook that recorded every payload, then with Twice's own hooks installed by `twice install --agent …`: a lesson learned in session 1 (a missing tool, fixed by an install step) was said on the prompt of session 2 and denied the call before it ran ("Command blocked by PreToolUse hook: [twice:l-…] …" in Codex, "Tool execution blocked: [twice:…]" in Gemini); a flag variant learned in one session got its post-failure hint in the next; `twice lessons` counted each delivery followed. Both CLIs learned the same lesson ids (same features and action keys as Claude Code). `src/adapters/hooks.ts` translates:

- **Codex** (`~/.codex/hooks.json`, the same shape as Claude Code's): SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, Stop; `Bash {command}`, `apply_patch`, `mcp__<server>__<tool>`. There is no PostToolUseFailure: PostToolUse fires for a non-zero exit too, with the output alone, so Twice reads the call's exit code from the session's rollout (`item_completed`, already written when the hook runs); a failing MCP call fires no PostToolUse at all, so it is learned at Stop but gets no hint. Codex runs a new or changed hook only once the user trusts it in `/hooks`; `twice install` says so and does not bypass it.
- **Gemini CLI** (`~/.gemini/settings.json`): SessionStart, BeforeAgent (the prompt), BeforeTool (deny: `{"decision":"deny","reason"}`), AfterTool (a shell failure is `Exit Code: N` in `llmContent`, status stays "success"; context goes back as `hookSpecificOutput.additionalContext`), AfterAgent and SessionEnd (the turn's and session's end: its log is ingested). Tools map to Claude Code's (`run_shell_command` → `Bash`, `mcp_<server>_<tool>` → `mcp__<server>__<tool>` via `mcp_context`); calls carry no id, so Twice derives one from the call. Rewrite is not offered (its `read_file` takes other arguments).

At the turn's end each reads only its own log, of the session's name under its own directory (`$CODEX_HOME/sessions/**/rollout-*-<session_id>.jsonl`, `~/.gemini/tmp/*/chats/session-*-<id8>.jsonl`), whatever the hook input says.

## Hooks (Muse Code)

Verified on the real Muse Code 1.4.1 (`muse-bin-1.4.1-R4503.1`, from Meta's installer at dev.meta.ai/install.sh), `muse exec --base-url` pointed at a local mock of the Meta API it speaks (`GET /muse-code/models`, then the OpenAI Responses API at `POST /responses`, streamed), first with a hook that recorded every payload and then with Twice's own hooks installed by `twice install --agent muse`: session 1 (`mytool --version` exits 127, `sh setup.sh`, the retry succeeds) was learned from Muse's own log at Stop; in session 2 the prompt carried the probe-gated line and the repeat was denied before it ran (the model saw `tool blocked by hook: [twice:l-…] Mytool is not installed right now …`), the agent ran `sh setup.sh` and `twice lessons` counted 1 delivery, 1 followed; a flag variant (`sh lint.sh --fix`) learned in one session got its post-failure hint in the next.

- **Where hooks live:** `~/.config/muse/settings.json` (it must carry `"schema_version": 1`, which the installer adds) and a trusted workspace's `.muse/hooks.json` both fire, in Claude Code's shape (`{"hooks": {"<Event>": [{"hooks": [{"type": "command", "command", "timeout"}]}]}}`, timeout in seconds, the command run by a shell). `~/.config/muse/hooks.json` and `~/.muse/hooks.json` are ignored. The report that project hooks are ignored (agenticcontrolplane.com, on 0.2.1) no longer holds on 1.4.1; plugins (`MUSE_EXPERIMENTAL_PLUGINS`, as supermemory's muse plugin uses) are not needed.
- **Events** (11 of the 15 fired in these runs, PermissionRequest, Pre/PostCompact and Notification having no occasion; Twice registers six): SessionStart, UserPromptSubmit (`prompt`), PreToolUse, PostToolUse, PostToolUseFailure, Stop. Inputs carry `session_id`, `turn_id`, `cwd`, `tool_name`, `tool_input`, `tool_use_id` and `transcript_path: null`. Tools are Muse's own (`bash {command, description, workdir}`, `read_file {path}`, `write_file`, `edit_file {path, find, replace}`, `search`, `web_search`) and map to Claude Code's. A shell result is JSON (`{exit_code, terminal_status, output}`); a failed call fires PostToolUseFailure with that JSON as `error`.
- **Outputs:** Claude Code's. A `permissionDecision: deny` blocks the call (the model sees `tool blocked by hook: <reason>`); `additionalContext` from SessionStart, UserPromptSubmit, PostToolUse and PostToolUseFailure reaches the model in the next request. Rewrite is not offered (`read_file` takes other arguments).
- **The log:** `${XDG_DATA_HOME:-~/.local/share}/muse/sessions/YYYY/MM/DD/<session_id>/session.jsonl` (records, some inside `retained_frame` frames); since the hook input names no path, Stop finds it by session id under that directory only. Hooks run with the environment cleared (only HOME, PATH, SHELL, TERM, PWD reach them), so `TWICE_HOME` and `XDG_DATA_HOME` are not seen: Twice uses `~/.twice` and the default session directory. Not verified: MCP tool names, subagent logs (`<session>/subagent/`), Windows, the interactive TUI.

## Hooks (Hermes Agent)

Verified on the real Hermes Agent 0.19.0 (`pip install hermes-agent`, `hermes chat -q … --yolo`) against a local OpenAI-compatible mock (`/v1/chat/completions`, streamed), first with a plugin recording every hook's arguments, then with Twice's plugin installed by `twice install --agent hermes` and enabled by `hermes plugins enable twice`: session 1 (`mytool --version` exits 127, `sh setup.sh`, the retry succeeds) was learned from state.db at the turn's end; in session 2 the prompt carried the probe-gated line and the repeat was blocked (the model saw `{"error": "[twice:l-…] Mytool is not installed right now …"}`), the agent ran the fix, `twice lessons` counted 1 delivery, 1 followed; a flag variant learned in one session got its hint appended to the failing result in the next. The lesson ids were the same as Muse Code's for the same situations.

- **Why a plugin:** Hermes' hooks are in-process Python (`ctx.register_hook`). It also has shell-command hooks (`hooks:` in config.yaml, approved in `shell-hooks-allowlist.json`), but their output reaches the model only from `pre_tool_call` (a block) and `pre_llm_call` (context), not after a tool call, so a post-failure hint needs the plugin. Twice's plugin (`$HERMES_HOME/plugins/twice/`, `plugin.yaml` + `__init__.py`, `src/plugins.ts`) sends each hook's keyword arguments to `twice hook <hook> hermes` and fails open.
- **Hooks used:** `pre_llm_call` (once per turn, `user_message`; on the first turn the session-start brief rides it too; the returned `{"context"}` is appended to the user message), `pre_tool_call` (`{"action": "block", "message"}` blocks; the model sees `{"error": <message>}`), `transform_tool_result` (a returned string replaces the result: Twice appends its hint), `on_session_end` (fires at every turn's end: the log is ingested). The terminal tool is `terminal {command}`; its result is JSON `{output, exit_code, error}`, and `status` stays "ok" for a non-zero exit, so Twice reads `exit_code`. Other tools map to Claude Code's (`read_file`, `write_file`, `patch` in replace mode, `search_files`, `web_search`); MCP tools (`mcp_<server>_<tool>`, ambiguous) keep their names.
- **The log:** `$HERMES_HOME/state.db` (SQLite, WAL), read only, the session's rows only. Hermes stores the result the model saw, so Twice's appended hint is cut off at ingest; a block is Twice's own text (censored).
- **User authority:** `user_message` is the typed prompt in `-q` mode, but Hermes also puts its own text in the user's place: a background process's notice (`[SYSTEM: …`) and a skill command's expansion (`[IMPORTANT: The user has invoked …`, the skill's text, which the agent may have written). Neither is taken as a prompt or as a user line of the log.
- **Not verified:** MCP tool names; the interactive CLI and the messaging gateways; the memory-provider slot (mem0 and supermemory use only that slot; Twice doesn't take it, as it would displace the user's memory provider and sees no tool calls); `cwd` is Hermes' process directory (a `cd` inside a terminal call is not followed).

## Hooks (OpenClaw)

Verified on the real OpenClaw 2026.9.7 (npm; it requires Node 24.16+, while Twice's hook keeps running on its own node) in embedded mode (`openclaw agent --local --session-key agent:main:<run>`) against a local OpenAI-compatible mock, first with a plugin recording every hook (also through the Gateway's `chat.send`), then with Twice's plugin written by `twice install --agent openclaw` and enabled by the `openclaw config set` it prints: session 1 (`mytool --version` fails, `sh setup.sh`, the retry succeeds) was learned from the agent's store at `agent_end`; in session 2 the prompt carried the probe-gated line and the repeat was blocked (the model saw the reason as the tool's result), the agent ran the fix; a flag variant learned in session 3 got its hint appended to the failing result in session 4; `twice lessons` counted each delivery followed, with the same lesson ids as the other agents.

- **The plugin** (`~/.openclaw/extensions/twice`: `package.json`, `openclaw.plugin.json`, `index.js`; `src/plugins.ts`) is found there on its own, but must be enabled explicitly (`plugins.entries.twice.enabled`: OpenClaw registers a tool-result middleware only then) and granted `hooks.allowConversationAccess` (prompt and turn-end hooks read the conversation). It sends each hook's data to `twice hook <hook> openclaw`, asynchronously (a Gateway's event loop never waits on it), and fails open (`before_tool_call` itself fails closed after 15 s; Twice's call gives up after 5).
- **Hooks used:** `before_prompt_build` (`event.prompt`; only `ctx.trigger === "user"`, as mem0 and supermemory filter: heartbeats, cron and memory turns are not the user; `{prependContext}` reaches the model; `session_start` fires only through the Gateway, so the session-start brief rides a session's first user turn), `before_tool_call` (`{block: true, blockReason}`: the call doesn't run and the model sees the reason as its result), the agent tool-result middleware (`registerAgentToolResultMiddleware`, the only seam whose change the model sees in the same turn; `after_tool_call` is observe-only; Twice appends its hint as a text block), `agent_end` (the turn's end). The shell tool is `exec {command}`; the model sees only the output text, the exit code is in `details.exitCode`. `read`, `write`, `edit`, `ls` map to Claude Code's tools (only `exec` exercised).
- **The log:** `<state>/agents/<agent id>/agent/openclaw-agent.sqlite`, table `transcript_events` (`event_json`, or zstd `event_zstd` for large rows), read only, the session's rows only; the store is found by the agent id under `$OPENCLAW_STATE_DIR` (default `~/.openclaw`) and nowhere else. The user's message is stored as typed (the plugin's prependContext is not), so the prompt hook is attested; a result as the model saw it, so Twice's appended block is cut at ingest. OpenClaw's own `<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>` user messages are not the user.
- **Not verified:** Twice's plugin through the Gateway (the recorder saw the same hooks there); openclaw/openclaw#142783 (non-bundled plugins' per-request hooks stop after migrating to explicit multi-agent ownership; reported on 2026.8.1 to 2026.9.3, not reproduced on 2026.9.7 with a fresh two-agent explicit config, not tested on a migrated one); tools other than `exec`; `ctx.trigger: "user"` on inter-session sends. OpenClaw's memory slot is exclusive and is what mem0 and supermemory use (`before_prompt_build` + `agent_end` only); Twice doesn't take it.

## Hooks (Cursor CLI)

Cursor's model runs on Cursor's backend, which needs an account, so the real `cursor-agent` 2026.09.28 was pointed (`--endpoint`) at a local mock of that backend: its login exchange, the unary `aiserver.v1` calls it makes at start-up, and `agent.v1.AgentService/Run`, the Connect bidi stream over h2c through which the server drives a turn (text, and `shell_args` / `shell_stream_args` exec requests that the client runs and answers). The mock is built on the CLI's own protobuf classes. With Twice installed by `twice install --agent cursor`, in both exec modes: session 1 (`mytool --version` exit 127, `sh setup.sh`, the retry) was learned; in session 2 the prompt line went back to the server as `beforeSubmitPrompt.additionalContext`, the repeat was denied before it ran (the client sent `rejected` with Twice's reason and never ran it), the agent ran the fix; a flag variant got its hint back to the server as a `hookAdditionalContexts` entry after the failing call; `twice lessons` counted each delivery followed. Everything the client does (which hooks run when, their input, what it does with their output) is real; what the server does with what the client sends back, and so what the model sees, was the mock's and is not verified.

- **Hooks used** (`~/.cursor/hooks.json`, `{"version": 1, "hooks": {"<event>": [{"command", "timeout"}]}}`, flat entries): sessionStart, beforeSubmitPrompt (`prompt`; in `-p` mode the server asks the client to run it), preToolUse (`tool_name: "Shell"`, `tool_input {command, cwd}`, `tool_use_id`), postToolUse (`tool_output` JSON `{output, exitCode}`; in the non-streaming exec mode a failing exit is flattened to 1 and still reported here), postToolUseFailure (`error_message`, `failure_type`), stop and sessionEnd (the turn's and session's end; sessionEnd carries `transcript_path`). `session_id` is the conversation id. Outputs: Claude Code's deny (`hookSpecificOutput.permissionDecision`) blocks; context goes back as Cursor's `additional_context`.
- **What Twice learns from:** the transcript (`~/.cursor/projects/<workspace>/agent-transcripts/<id>/<id>.jsonl`, found by conversation id under that directory only) has the prompts and calls but no results and no times. Each post-tool hook's outcome is spooled (`$TWICE_HOME/cursor/<id>.jsonl`) and joined at the turn's end to the calls the transcript has, in order, by tool and input; an outcome with no such call is never an event, so hook input alone creates nothing. The events are placed 1 ms apart ending at the transcript's last write; the workspace is the hooks' cwd only if the transcript's project directory names it. The transcript's content comes from the server's conversation state (here the mock's): its user lines' `<user_query>` wrapper is assumed.
- **Not verified:** anything on Cursor's real backend (which exec mode it uses, whether it asks for beforeSubmitPrompt and stop in `-p`, how it shows hook context to the model); tools other than Shell; the editor (it reads the same hooks file); MCP tools (they can also go through `twice proxy`).

## Hooks (Claude Code)

- **Entry point:** `dist/hook.mjs` (the compiled `src/hook.ts`; not bundled: it loads the other `dist/` modules, and only when a call needs them), no TypeScript at runtime. `twice install` writes `<node> --disable-warning=ExperimentalWarning <dist>/hook.mjs hook <Event> 2>/dev/null || true` for six events (SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, PostToolUseFailure, Stop), timeout 5 s, so a moved checkout or node still fails open in the shell. A symlinked settings file is changed at its target, with its mode kept.
- **Pre-action reads a compiled snapshot** (`$TWICE_HOME/hook-index.json`, written atomically after each derivation): a call no lesson in its workspace could be about returns without loading the pipeline or opening SQLite. Otherwise decide() runs; its only writes are spool rows (per-session bookkeeping), and a spool write that finds the db locked is dropped while the decision stands.
- **Matchers:** not yet generated from the snapshot: `twice install` writes entries with no matcher, and the snapshot path above answers most calls (a missing snapshot falls back to full decide()).
- **Writes:** the transcript is the only writer of observed events. Hooks append intervention events and the prompt (attested only once the session's own transcript has the same line, THREAT_MODEL). A prompt whose event can't be stored (db locked past 250 ms) says nothing, not "noted".
- **Stop:** ingests the new tail of the session's own transcript (`$CLAUDE_CONFIG_DIR/projects/*/<session_id>.jsonl` and its `subagents/`, regular files only, at most 4 MB per Stop) and returns; a detached `hook.mjs derive` process derives it (L1 for the changed sessions, then the L2-L5 fold) and rewrites the snapshot. Derivation computes from a read snapshot outside the write lock and holds it only to write.
- **Budgets:** pre-action p95 ≤ 80 ms on the snapshot path, ≤ 120 ms when decide() runs; other events ≤ 300 ms; Stop ≤ 1 s. Timeout 5 s, fail open (a locked db gives up after 250 ms). Measured (`test/hook/latency.test.ts`: the installed command via `sh -c`, 30 runs each, a 5k-object ledger): PreToolUse snapshot path p50 54-68 / p95 71-83 ms; PreToolUse with decide() p50 112-126 / p95 137-150 ms (over: Node start and module load); PostToolUse p95 122-172; PostToolUseFailure p95 129-159; UserPromptSubmit p95 119-155; SessionStart p95 118-144; Stop (a 2k-line tail) p95 267-690 ms; Stop after one more call in a 4,000-call session p50 191-319, max 408 ms (ranges over several runs on a shared, loaded box). The detached derivation of that session on this ledger takes seconds (O(session) L1 plus the O(ledger) fold); nothing waits for it.
- **Verified against the real Claude Code** (2.1.285, `claude -p` with `CLAUDE_CONFIG_DIR` and `TWICE_HOME` in scratch dirs): all six entries fire; the prompt hook's copy of a typed instruction is corroborated by the real transcript line and becomes an active policy, delivered at the next SessionStart; Stop resolves the real transcript path and ingests it; the detached derivation runs; a failure seen fixed in one session gets a post-failure hint (additionalContext) in the next, the agent followed it, and `twice report` counted it (post-failure hint: 1 delivery, followed 1, A succeeded after). Not yet seen live: a pre-action deny (it needs a verified lesson or a probe-gated one), subagent transcripts, Windows.

## Learning Lab and the three-arm benchmark

The lab simulates multi-domain environments with hidden conditions: coding, databases, APIs, filesystems, deployment, support workflows and generic tools. Simulated agents (different models, strategies and mistake rates, on different runtimes) work tasks across simulated days, with environment changes, transient errors, wrong fixes, expensive workarounds and injected malicious text.

Lab and reality share the pipeline. The simulator writes Claude Code-format transcripts that the **real adapter** ingests at Stop, and it calls **the same decision function the hook wraps**, with the same JSON in and out. It honors real timing: pre-action context is visible only after the call, a deny costs a model turn, and learning happens at Stop. Compliance per level is a parameter, reported at several settings.

The same task seeds run under three arms:
1. **no memory**
2. **conventional memory**: text extracted from the conversation and from observed fixes, top-k by similarity to the prompt, injected at session start and on each prompt, with no verification or decay
3. **Twice**

Twice has to beat arm 2 on behavior (BENCHMARK.md).

## Trust invariants

1. **Provenance tiers are hard, and authority needs a channel.** Every event records its `channel`. User authority requires an attested channel: the live prompt hook, the CLI on a TTY, or an SDK host's `user(text, { attested: true })` (the host app vouches for its own user, as the hook does). Backfilled transcript text and an SDK `user()` the host doesn't attest are `user-said-unattested`, and MCP teaching is `agent-relayed`: candidates only. The proxy never sees a user. Text the agent *read* never creates knowledge. An LLM may propose; only evidence promotes.
2. **Learned policies only narrow.** Resolutions are safety-classified: bypass flags, privilege escalation, destructive commands, remote-code execution and weakened security settings are capped at `explain` forever and never exported. Getting past any denial (permission, classifier, sandbox, proxy, hook) is never a lesson. A rewrite never auto-approves a non-read-only tool.
3. **Other agents' experience is a prior, not an authority.** It gives a capped prior in a new (workspace, runtime) cell and may produce a post-failure hint immediately: from another workspace once verified there, from another runtime of the same workspace (the same environment, another agent) from any deliverable cell, worded as unverified, and then the new cell starts at tentative on its own outcomes. Stronger levels need that cell's own outcomes, with exceptions where something other than the other agent is the evidence (LEARNING_MODEL §7): a validate from another runtime's cell of the same workspace (the live probe or the workspace's own record), predictive up-front context marked by another runtime's cell of the same workspace (the workspace's record), and the in-session steer on a retry of a call that just failed in this session (the observed failure).
4. **Frequency is not truth.** Promotion requires held-out, independent, contrastive evidence on recovery attempts.
5. **The ledger is immutable.** Forget, correct and approve are appended events anchored to immutable event ids; derived state is rebuilt from the ledger. Purge redacts content but keeps a derivation skeleton.
6. **Twice never learns from itself.** Its own interventions are censored from evidence.
7. **Fail open.** Any hook error, timeout or missing store leaves the agent's action unchanged.
8. **Local only by default.** No telemetry. Secrets are redacted before storage.

## Storage

One SQLite file (`node:sqlite`, WAL, FTS5), `$TWICE_HOME/twice.db`. The ledger table is append-only; all other tables are derived and can be dropped and rebuilt (`twice rebuild`), which a property test checks for equivalence. Graph traversal is adjacency tables + recursive CTEs with bounded depth. No server, no runtime dependencies. The `Store` interface isolates SQL so a server backend can replace it for teams.

Performance budgets: pre-action p95 ≤ 80 ms including process start, with no database opened (snapshot), ≤ 120 ms when a lesson matches (see Hooks); post-failure ≤ 300 ms; retrieval < 10 ms at 10k objects; incremental ingest of a session tail < 100 ms; no LLM call on any hook path.

## Code layout

```
src/events.ts            canonical Event (L0 contract)
src/adapters/            claude-code, codex, gemini (logs), hooks (Codex/Gemini hook JSON), live (proxy/SDK core)
src/ledger/              append-only ledger, invalidation events
src/experience/          episode + incident segmentation (L1), costs
src/knowledge/           typed stores for L2–L5, edges, evidence, lifecycle, rebuild
src/learn/               candidate extraction, contrastive verification, evidence model, decay, consolidation
src/retrieve/            situation → candidates → rerank → budget
src/intervene/           policy IR, levels, templates, compile targets (hooks, MCP, exports)
src/lab/                 Learning Lab: environments, simulated agents, arms, benchmark, demo
src/proxy.ts, src/sdk.ts  the MCP proxy and the TypeScript SDK (the live adapter's call paths)
src/cli.ts, src/commands/
```

## Documents

- LEARNING_MODEL.md: how candidates are formed, verified, scored, promoted, decayed.
- GRAPH_SCHEMA.md: tables, edge semantics, rebuild guarantees.
- VERIFICATION.md, BENCHMARK.md (Phase 2): the lab and the three-arm benchmark.
- THREAT_MODEL.md: adversaries, attack surfaces and the defenses that are enforced in code.
