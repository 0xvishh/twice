# Real SDK comparator feasibility and preregistration candidate

Source research and isolated Mem0 SDK setup on 2026-10-01. The pinned SDK and
full native hybrid/NLP dependencies are installed and prewarmed. Twenty-one offline
tests pass after the checkpoint revision, including actual SDK/Qdrant and Google serialized request fixtures.
No Mem0 provider calls have occurred at this preregistration boundary. The next
capability gate is authorized; no competitor efficacy score is established.

## What should be compared

Include **Mem0 OSS native fact extraction** and **Mem0 OSS native procedural
memory** as separate arms. Procedural memory is genuinely implemented in the
current SDK; omitting it and calling Mem0 a fact-only system would misrepresent
the competitor. Its native prompt requests a detailed chronological execution
summary, preserving outputs, errors and recovery, rather than requiring an
abstract reusable skill. Future task improvement must therefore be measured,
not inferred from the name. [Pinned native prompt](https://github.com/mem0ai/mem0/blob/94c3fe9f238f3dbf29c9ce98643bd71eb13077cd/mem0/configs/prompts.py)

These arms evaluate the OSS SDK. Mem0 explicitly attributes its published platform
scores to proprietary optimizations absent from this SDK. Do not equate local
results with the managed product or transplant its reported benchmark scores.
[Pinned Mem0 README](https://github.com/mem0ai/mem0/blob/94c3fe9f238f3dbf29c9ce98643bd71eb13077cd/README.md)

| Candidate | Exact source/package pin | Evidence and remaining work |
| --- | --- | --- |
| Mem0 OSS | `mem0ai==2.2.1`; tag `v2.2.1`; commit `94c3fe9f238f3dbf29c9ce98643bd71eb13077cd` | Installed in an isolated Python 3.13 environment; 12 mock, 7 actual SDK and 2 native wrapper tests pass. No live extraction yet. |
| Google Gen AI | `google-genai==2.26.0`; tag `v2.26.0`; commit `41b1ea6ed0df38dd682398b38521edcc081f0ff0` | Installed; actual serialized provider requests, response metering and transport-send instrumentation verified offline. |
| Google authentication | `google-auth==2.56.0` | Initial requested `2.55.2` was rejected by the resolver: Google Gen AI 2.26.0 requires `google-auth[requests]>=2.56.0`. Minimum-compatible amendment approved before installation or provider calls. |
| Supermemory local | release `server-v0.0.8`; tag commit `5d2b5855fe492a3682a1cde4a255e2db0c4db595` | Official arm64 artifact, isolated native boot and offline native indexing/search/full learned-state guard pass. Live add gate stopped on the ninth provider request's timeout; indexing completion and live frozen search remain unproven. Engine source remains opaque; no efficacy score. |
| Supermemory hosted | Existing account API key required | No usable key supplied. SDK/API design can be prepared; no hosted execution or substitute-score claim. |

Verified package wheel SHA-256 metadata:

- Mem0: `fe91bb91ac8926231993a4aa58df00a60c6c74c709e6a338fe399500776eef4d`.
- Google Gen AI: `a9d963900d12c6dee8fb730c87c64d06b8a29c1e3d649137d4b89560c3424776`.

The complete hash lock is `scripts/requirements/memory-sdk.lock.txt`; the setup
manifest records all installed versions and prewarmed artifacts. Qdrant 1.19.1,
fastembed 0.8.1, spaCy 3.8.16 and en_core_web_sm 3.8.0 are included.
The auth amendment preceded installation and provider calls. [Mem0 package metadata](https://pypi.org/pypi/mem0ai/2.2.1/json),
[Google package metadata](https://pypi.org/pypi/google-genai/2.26.0/json).

## Mem0 provider and native API design

Use the existing authorized Google project `practical-now-504810-c1`, explicit
location `global`, and extraction model `gemini-3.8-flash`, matching the acting
model. Preregister extraction temperature `0`, max output `8192` and default
native thinking; record actual returned model version and reasoning usage.
These are comparison settings, not claims of optimal competitor tuning.
Use Mem0's real `GeminiLLM` with `vertexai=True`, project and location. It
constructs Google's ADC-backed Gen AI client; no OpenAI API key is necessary.
[Native provider](https://github.com/mem0ai/mem0/blob/94c3fe9f238f3dbf29c9ce98643bd71eb13077cd/mem0/llms/gemini.py)

Use native `GoogleGenAIEmbedding` (`provider="gemini"`), explicit
`gemini-embedding-001`, 768 dimensions. Its `Client(api_key=None)` can select
Vertex through Google's documented environment routing. Set
`GOOGLE_GENAI_USE_VERTEXAI=true`, project/location in a dedicated process; reject
conflicting API keys/enterprise routing. Actual ADC routing and returned usage remain to be live-tested; serialized
SDK request shapes and usage fixtures pass offline. Mem0's separate legacy `vertexai` embedder imports the
retired Vertex SDK generative module, so it is not the preferred route here.
[Native embedder](https://github.com/mem0ai/mem0/blob/94c3fe9f238f3dbf29c9ce98643bd71eb13077cd/mem0/embeddings/gemini.py),
[Google environment/auth implementation](https://github.com/googleapis/python-genai/blob/41b1ea6ed0df38dd682398b38521edcc081f0ff0/google/genai/_api_client.py),
[Google SDK retirement notice](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/deprecations/genai-vertexai-sdk).

At each completed training instance, serialize only the actor's actual ordinary
trajectory as `user` prompt, `assistant` native action JSON, `user` ordinary tool
feedback. Retain failure feedback and observed reference answers when the native
task exposes them equally to every arm. Do not append correctness metadata,
`next_query`, reference SQL, task internals, hidden labels, or a post hoc oracle
summary. The pinned CL-Bench feedback contains reference answers, not reference
SQL. Use the same episode boundaries for both Mem0 modes.

Use an opaque unique `agent_id` and `run_id` per independent order/seed/arm stream;
keep both stable across training instances. A per-instance `run_id` would prevent
cross-instance retrieval and would not test continual memory. Call native
`add(messages, agent_id=..., run_id=..., infer=True)` for the fact arm. Add
`memory_type="procedural_memory"` for the procedural arm; `agent_id` is necessary
to select that branch. Query native
`search(query, filters={agent_id,run_id}, top_k=8, threshold=0.1, rerank=False)`.
This version rejects top-level entity parameters for search. Preserve SDK output,
not a manufactured successful-learning result. [Pinned API implementation](https://github.com/mem0ai/mem0/blob/94c3fe9f238f3dbf29c9ce98643bd71eb13077cd/mem0/memory/main.py)

Inject SDK-selected memories in native result order with a declared 6000-character
cap. This cap and top-k must be matched to other compact-memory arms and fixed
before outcome inspection. Record returned/injected sizes and truncation. Native
procedural summaries may preserve considerable instance detail; this is not
evidence that they generalize. Do not replace the SDK's prompts with Twice's
card schema or selectively remove unsuccessful episodes.

**Disclosed compatibility adaptations, fixed before outcomes:** The installed
SDK serializes native `assistant` roles directly to Google's wire format; an
actual mocked HTTP request verified this. The adapter translates only that role
to `model`, preserving every message, text and order, with native prompts intact.
The native batch embedder sends multiple `predict` instances for bare
`gemini-embedding-001`, while the official endpoint accepts one input. Its batch
method now invokes the actual native single-text embedder once per input; every
result and request is metered, without changing texts, model or dimensions.
[Google Content schema](https://github.com/googleapis/python-genai/blob/41b1ea6ed0df38dd682398b38521edcc081f0ff0/google/genai/types.py),
[Embedding request limit and usage](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/embeddings/get-text-embeddings).

FastEmbed's pinned default BM25 artifact validator expects files absent from the
official snapshot and otherwise silently disables keyword retrieval. The adapter
constructs the actual FastEmbed BM25 encoder with `specific_model_path` pointing
to the complete official `Qdrant/bm25` snapshot at revision
`22b8d2af71a76161e18dd432d2cee0eefa66e412`, preserving native English parameters,
stopwords and algorithm. It supplies that encoder to native main/entity stores.
Offline fixtures verify genuine BM25, entities and lemmatization remain active.
These are implementation compatibility fixes, not custom extraction or RAG.

**Retrieval dependencies:** Qdrant BM25 loads `fastembed` lazily and silently
disables keyword search if unavailable. Native entity/lemma code optionally loads
spaCy `en_core_web_sm`, even auto-downloading a missing model. Install and hash
these explicitly during approved setup; prewarm offline and abort unexpected
downloads/fallbacks. A configuration without them must be labelled separately,
not advertised as the complete current native hybrid baseline.
[Qdrant implementation](https://github.com/mem0ai/mem0/blob/94c3fe9f238f3dbf29c9ce98643bd71eb13077cd/mem0/vector_stores/qdrant.py),
[Native NLP loader](https://github.com/mem0ai/mem0/blob/94c3fe9f238f3dbf29c9ce98643bd71eb13077cd/mem0/utils/spacy_models.py)

## Frozen native state and namespace tests

Give each stream a fresh private directory containing its Qdrant store, SQLite
history and `MEM0_DIR`; disable telemetry before importing Mem0. Initialize its
lazy entity collection before the checkpoint. Use synchronous native ingestion
and wait for it to return, then fingerprint all collection vectors/payloads and
all SQLite history rows. Close SQLite and explicitly close Qdrant (the SDK's
`Memory.close()` does not close that client); entity storage shares the client.
Copy the entire closed private directory as the checkpoint. Reingesting an
export of memory text is not an exact snapshot and would add embedding cost.

Open a fresh private clone per evaluation probe. Never reopen the immutable
checkpoint itself. In frozen mode reject observation/add/update/delete/reset,
block Qdrant mutation methods, allow query embeddings as measured retrieval work,
and compare full learned-state fingerprints before/after search. Reject any
mutation, fail the probe, and discard its clone. Separate retrieval request audit
files from the learned-state hash. Do not learn from probe feedback or perform
extraction during evaluation. On restore, compare its logical fingerprint to the
checkpoint before running the actor.

Before paid runs, test two namespaces with native fixture insertion
(`infer=False`, fixed precomputed vectors or provider mocks only). Namespace A
must not retrieve B's sentinel; scoped `delete_all(agent_id=A, run_id=A)` must leave
B untouched. Test clone equality, absence of eval ingestion, write rejection,
before/after read-only equality, and clean shutdown. Actual pinned SDK/Qdrant tests now pass all of these contracts with networking
blocked and mocked provider responses; no paid calls were used.

## Request and cost accounting

Instrument raw Google `models.generate_content` and `models.embed_content`
responses before Mem0 converts them to text or vectors. The SDK calls may run
in threads. Preserve returned usage separately for extraction, entity embedding,
batch embedding and search embedding; every actual HTTP send counts as a request.
Disable SDK retries, retain failed attempts, halt on provider errors, and reject
SDK-swallowed missing-usage errors rather than treating empty memory as free.

The adapter meters synchronous httpx sends and SDK invocations separately;
requires exactly one send per successful SDK invocation; and fails if a different
auth transport or hidden multiple requests would make usage incomplete. Actual pinned SDK offline fixtures verify the private `_httpx_client` and
`_retry` interfaces. This instrumentation changes transport accounting/retries,
not extraction prompts, search or consolidation.

For generation, record prompt, candidate, reasoning, cached prompt, total,
actual model version, latency and explicit quote source. Billed output includes
candidate plus reasoning; subtract cached input from uncached input before
applying distinct rates. Cache-creation counts remain unknown unless returned.
Costs are quote-derived estimates, not invoices.

For embeddings, record each returned `statistics.token_count`, truncation and
request `metadata.billable_character_count` when available. A missing base count
stays null; never substitute local tokenization, character/4, batch size or zero.
Apply a separately sourced embedding quote only to its exact unit (tokens or
characters). Missing usage is fatal in strict mode; missing price means cost is
unknown and no total-cost superiority claim is possible. Never log prompt text,
vectors, authorization headers, tokens or credential paths in public usage data.
[Google response types](https://github.com/googleapis/python-genai/blob/41b1ea6ed0df38dd682398b38521edcc081f0ff0/google/genai/types.py)

## Supermemory: genuine local versus hosted candidates

Official docs describe a local binary with native graph memory, extraction,
hybrid retrieval, API and default local `Xenova/bge-base-en-v1.5` embeddings. The
local product uses a supplied extractor; hosted production uses proprietary
models. Label any future run **Supermemory local / BYOLLM**, specify its extractor
and local embedding stack, and do not claim it reproduces the hosted benchmark
or platform's quality/cost. The docs advertise Vertex project/location environment
variables but do not establish ADC semantics, Vertex model override or usage
exposure; those require a real preflight. [Official overview](https://github.com/supermemoryai/supermemory/blob/5d2b5855fe492a3682a1cde4a255e2db0c4db595/apps/docs/self-hosting/overview.mdx),
[Official configuration](https://github.com/supermemoryai/supermemory/blob/5d2b5855fe492a3682a1cde4a255e2db0c4db595/apps/docs/self-hosting/configuration.mdx)

The pinned public tree contains docs and integrations but no located local engine
or Vertex provider implementation. Thus "open source" is currently a vendor
description, not source-level verification by this audit. The documented API-key
Gemini provider uses a fixed `gemini-3.1-flash-lite-preview`; it is not a verified
matching `gemini-3.8-flash` extractor. If Vertex lacks a matching-model override,
a declared OpenAI-compatible **local transport gateway** to authorized Vertex
could preserve the real server pipeline while measuring its requests. That is a
candidate adaptation implemented in `scripts/clbench_supermemory_gateway.py`,
with offline tests; live Vertex compatibility is not established. Do not route
to an unrelated production OpenAI account. [Provider docs](https://github.com/supermemoryai/supermemory/blob/5d2b5855fe492a3682a1cde4a255e2db0c4db595/apps/docs/self-hosting/providers.mdx)

For this arm64 Mac, official release metadata identifies the candidate binary
`supermemory-server-darwin-arm64`, SHA-256
`12b7817a105ed0a9e70f96c461fb6f8dded5d70eaeb6034e774778c257bed78a`,
published 2026-08-17. That exact artifact was downloaded into a private temporary
directory, verified, and executed under the authorized reversible local setup.
Ephemeral local auth keys stay in private files; no hosted account/key was created.
Its application `version` command reports `0.0.8`; `--version` reports its embedded
Bun runtime and must not be used as application-version proof.
[Official release metadata](https://api.github.com/repos/supermemoryai/supermemory/releases/tags/server-v0.0.8)

**Actual native setup:** the official binary hardcodes `0.0.0.0` and no native bind
override was located. `scripts/clbench_supermemory.py` declares a macOS bind-only
interposer that redirects wildcard listeners to loopback, plus a sandbox denying
all external networking and writes outside the private setup directory. It leaves
the verified vendor binary unchanged. The default native Rivet subprocess failed
under this isolation. The binary's embedded doctor/runtime explicitly supports
`WORKFLOW_ENGINE=direct`; that setting boots the native in-process engine and must
be recorded as comparator configuration. Stable `127.0.0.1` listener observations,
native `/v3/health` and authenticated `/v3/documents/list` HTTP 200 responses were
verified; the process was stopped afterward. Label this configuration
**Supermemory local / BYOLLM / direct workflow**.

The explicit native cache is `SUPERMEMORY_DATA_DIR/models/Xenova/bge-base-en-v1.5`.
The actual default local model was pinned to Hugging Face revision
`4d6cd88e18e51a5e020c2c305726d76ada9c03cf`; each downloaded small file matched its
official Git blob hash, and the quantized ONNX artifact matched official LFS SHA.
Downloads occurred separately from the network-denied native process.

| Native local model artifact | SHA-256 |
| --- | --- |
| `config.json` | `d83c21fa7366994560727112ef0a31d8a2ec1c280c2a3e66326fdb877f64c91e` |
| `tokenizer.json` | `d241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66` |
| `tokenizer_config.json` | `9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3` |
| `onnx/model_quantized.onnx` | `c9729cc84cbd0e9fecc759505d2be65916c9fe05222d7ea26c65fcb3382af38d` |

[Pinned model tree](https://huggingface.co/Xenova/bge-base-en-v1.5/tree/4d6cd88e18e51a5e020c2c305726d76ada9c03cf).
The complete private artifact manifest records exact URLs, sizes and hashes.

**Observed extraction incompatibilities:** an actual native test document was
accepted as queued, embedded using the pinned local model, then reached terminal
`failed` with generation deliberately blocked. Captured native requests show a
tool loop requesting `max_tokens=12000` with seven real memory tools, plus a
separate JSON request using `serviceTier="flex"`. A common extraction cap of 2048
cannot be silently substituted for that native request. Preserve its native
12000 budget in the declared extractor arm; any common cap must be preregistered
before a comparative study. The scheduling-only adaptation from native flex to
Vertex Standard PayGo is declared; no flex discount is attributed to its costs.
Native acceptance HTTP 200 and a log saying "workflow completed" did not establish
success: the uncached-model probe produced an unhandled embedding failure, and
the cached blocked-generation probe had an actual `failed` status. Require
terminal status and background readiness.

Twelve offline gateway tests cover preserved prompts/schema, tool response
identity, frozen/provider blocking, cache/reasoning accounting, unknown usage,
and retained cost on response-conversion failure. Signed tool continuations replay
the exact original Vertex content-part order and signatures after checking native
call identities, arguments and accompanying text. Six captured actual native
requests, including its tool-result continuation, translate offline with all
seven original JSON Schemas intact and the requested 12000 budget preserved.
Unspecified native temperature stays unspecified. These are transport contracts;
the live native capability gate described below must complete before this arm
can enter an efficacy comparison.

**Actual native offline guard:** `scripts/clbench_supermemory_native_fixture.py`
uses two explicitly labelled test fixtures and deterministic local mock generation.
The genuine native engine calls its own `CreateMemory` tool; the pinned local BGE
model performs real embedding/indexing. Both documents reach `status=done` and
`dreamingStatus=done`; v4 native hybrid search retrieves each namespace's sentinel
while namespace B excludes A. The declared search disables reranking and query
rewriting, uses `threshold=0` only for this capability fixture, and returns no
competitor efficacy score. A future study must separately preregister retrieval
settings, context budget and all latency/cost measurements.

The entire closed data directory is copied to a checkpoint and fresh clone;
initial file hashes match. The frozen API wrapper rejects add before sending an
HTTP request, and its generation gateway rejects all frozen extraction. Restored
search results match the original, with zero frozen generation attempts. The
immutable checkpoint's files stay unchanged. Raw clone ciphertext changes, so a
blanket file-hash exception would be invalid.

`scripts/clbench_supermemory_fingerprint.py` authenticates and decrypts only our
private native snapshot, then `scripts/clbench_supermemory_snapshot.mjs` reads all
21 SQL tables, column schemas, index definitions and constraints through a pinned
independent PostgreSQL 17 reader. It captures complete chunk/memory vectors,
graph/source relations, metadata and config. The independent reader is
`@electric-sql/pglite@0.3.14`, official tarball SHA-256
`1e5a4ddec392f7edf604b5db8d679b822fab013c4004bbcb5ff58684d5712e38`;
every extracted package file is checked against that archive before execution.
This reader does not modify or replace the vendor engine.

Before/after equality holds with **only `public.apikey.last_request` excluded**:
the native auth handler updates that timestamp on reads. Every other SQL value
and schema/index/constraint definition participates in the fingerprint. Four
actual vectors (two chunks, two memories) have 768 dimensions. A negative control
updates one memory vector inside the private in-memory reader and the fingerprint
detects it. Private plaintext snapshots/auth rows are never public artifacts.
This establishes the offline learned-state guard for these fixtures; a live
native extractor/add/freeze/search capability gate and full metering still must
pass before including this arm in a comparative study.

The native fixture CLI accepts `--binary`, `--model-cache` (parent of `Xenova`),
`--output` (a new private directory), and the complete optional fingerprint gate:
`--reader-archive`, `--reader-package`, `--node`. All setup processes are stopped
afterward; no hosted service, Docker daemon or unrelated host service is changed.

A future local protocol should ingest one completed ordinary trajectory document
per native instance into a unique opaque container; wait for asynchronous
ingestion to finish, including background work. Stop the server and copy the
entire private data directory for each checkpoint. Reopen fresh clones for probes,
allow only search routes, block ingestion/profile mutations, fingerprint native
contents before/after, measure all extractor calls and local embedding latency.
Exporting/reingesting documents is not an exact frozen snapshot. Native API
compatibility, background quiescence and mutation-free retrieval require both the
offline fixture and a completed live gate; enqueue acceptance alone is insufficient.

**Public donor provenance and live registration:**
`scripts/check_supermemory_donor_provenance.py` independently replays all 15
recorded actions on clean CL-Bench source
`5f8c50eb1e84b2eda2ef4faff757dfc812a0ea26` with pinned public database and question
files. All 15 prompts, ordinary observations and completion flags match exactly;
SQLite is forced into query-only mode and the database hash stays unchanged.
The donor contains only prompt/action/observation and exactly matches the
historical no-memory trace. It contains no hidden query/feedback metadata.
The recorded actor hash exists, but its historical source was not archived;
that limitation is explicit in the proof. The present actor's `none` arm has no
memory bridge, and every transferred task-derived string was reproduced from
public task data. The safe hash/count proof is
`results/research/supermemory_public_donor_provenance_20261001.json`; the proof
itself uses zero provider calls.

Initial automatic approval rejected the live action pending payload provenance.
The direct retry was approved after this public-task replay. Its gateway CLI
then stopped before any model request or native add because it mistook the
private archive's `sources/` parent for a repository. That zero-request terminal
and registration are preserved. The narrow guard amendment checks actual `.git`
ancestors, including worktree files; a fresh v3 source/configuration archive was
frozen before starting the unexecuted gate. The public amendment is
`results/research/supermemory_local_capability_preflight_amendment_20261001.json`.
This is an infrastructure correction before any provider/schema request,
not a retry of failed extraction. The live gate performs one native add of the
public donor, waits for indexing and background completion, closes the full
store, and searches a fresh frozen clone under the complete learned-state guard.
It runs zero scored CL-Bench tasks and cannot establish efficacy. Snapshot-reader
and fingerprint audit overhead must be reported separately from product search
latency in any future comparison.

**Live gate terminal result:**
`results/research/supermemory_local_native_capability_20261001.json` records the
actual v3 gate. Its ninth Vertex HTTP request raised `ReadTimeout` under the
frozen 120-second transport timeout. The first eight requests returned HTTP 200
with measured usage; their subtotal is 65,117 input tokens, 3,139 billed output
tokens (including 2,922 reasoning tokens), and 39,008 cached input tokens already
included in input. Their Standard PayGo generation estimate is **$0.0342786**.
The ninth request's usage and cost remain unknown, so the full generation total
is unknown. Two subsequent native retries were rejected before provider send;
no model regeneration, add retry or paid rerun occurred. All nine actual model
HTTP attempts are retained.

The last observed native state was `status=indexing`, `dreamingStatus=done`,
with two memories visible. That partial state does not prove completed indexing.
The first provider failure ended the gate; live closed-checkpoint restoration,
frozen search and live learned-state equality were not attempted. The gate's
entire wall time was 192.295 seconds, including setup and the timeout; this is
neither successful ingestion latency nor product retrieval latency. Native BGE
performed local embedding work, with zero remote embedding requests; exact local
embedding time, local embedding dollar cost and all-in dollar total remain
unknown. Cleanup blocks generation and stops the isolated gateway/native server.
This is a failed capability result on one public donor, with **zero scored
CL-Bench tasks**. The separately passed offline fixture remains valid; this arm
cannot enter the current efficacy study on the strength of these partial results.

Hosted Supermemory still requires an existing bearer API key. Prepare native
document add/status/search/delete requests, scoped container isolation and a
bounded readiness wait; do not fake the hosted arm with custom RAG. If an existing
key is later supplied, reconcile service billing/usage events separately from
foundation-model usage. Retrieval-only scoped keys cannot access billing, and
hosted background evolution may prevent a provably immutable checkpoint: audit
that explicitly before treating it as frozen. [Hosted authentication](https://supermemory.ai/docs/authentication),
[Document API](https://supermemory.ai/docs/ingestion/document-operations),
[Billing](https://supermemory.ai/docs/overview/billing)

## Installed adapter and next gate

`scripts/clbench_mem0.py` provides native SDK config, add/search, raw metering and
closed-store cloning. `scripts/clbench_mem0_worker.py` is a persistent isolated
JSON-line worker; `scripts/clbench_mem0_system.py` wraps the unchanged native
actor. Factory: `make_mem0_system_class(source)`. Additional constructor keys:
`sdk_python`, `sdk_cache`, `embedding_model`, `embedding_pricing`,
`sdk_rpc_timeout`; arms are `mem0_fact` and `mem0_procedural`. Call `close()` in
runner cleanup. Actor `usage_records` contain only action completions; search
embeddings live in `acting_aux_usage_records`, ingestion/extraction in
`learning_usage_records`. Count actual HTTP sends from event metadata
`model_requests`; unknown transport failures remain unknown. Native SDK logged
errors cause a failed operation with retained partial usage, including swallowed
JSON parser failures. Legitimate empty memory is not invented success.

The setup manifest is `results/research/memory_sdk_setup_20261001.json`; the
source/config/offline gate is `results/research/memory_sdk_offline_gate_20261001.json`.
The completed authorized gate used the first completed 15-action `none` feasibility
episode as an identical ordinary donor for each independent arm, one native add,
a closed checkpoint and a fresh frozen static public query. No hidden metadata,
H2 cards or scored holdout tasks enter extraction. It measures capability only.
All failures are retained and stop the affected branch without outer retries.

The current pricing page lists Gemini Embedding `$0.00015/1,000 count`; its exact
SKU unit has not been confirmed. Returned tokens and billable characters are
recorded separately. The read-only Cloud Billing catalog request was denied
`SERVICE_DISABLED`; no service was enabled or credentials created. The live gate
proceeded with embedding quote `None` and embedding USD null; total cost and
cost superiority remain unproven. Generation estimates use an explicit official
quote and include reasoning. [Current pricing](https://cloud.google.com/gemini-enterprise-agent-platform/generative-ai/pricing).

Portable setup (requires authorized download):

```sh
uv venv --python 3.13 /private/tmp/twice-memory-sdk-venv
uv pip sync --python /private/tmp/twice-memory-sdk-venv/bin/python --require-hashes scripts/requirements/memory-sdk.lock.txt
/private/tmp/twice-memory-sdk-venv/bin/python scripts/prewarm_mem0_sdk.py --cache /private/tmp/twice-memory-sdk-cache --manifest results/research/memory_sdk_setup_20261001.json --lock scripts/requirements/memory-sdk.lock.txt --allow-model-download
```

Offline tests run from `scripts/`; set `FASTEMBED_CACHE_PATH` to the prewarmed
`fastembed` directory and `HF_HUB_OFFLINE=1`, then run the isolated SDK Python
`-m unittest test_clbench_mem0.py test_clbench_mem0_native.py` (19 tests). Native
CL-Bench Python runs `-m unittest test_clbench_mem0_system.py` (2 tests). These
checks prove fixture contracts, not live availability or future behavioral gains.

## Capability gate checkpoint revision

The first live fact add completed (two native memories; 14 HTTP requests), but
its frozen reopen failed the original live-vector fingerprint. The gate stopped
before any search or procedural call; its terminal failure is preserved. All
five closed native files were byte-identical in source and clone. Qdrant 1.19.1
adds dense vectors through float32 normalization but reloads persisted vectors
through a different numeric path; RAM and reloaded vectors are not assumed equal.
The checkpoint identity now hashes exact committed native PointStruct values and
SQLite history rows. A separate exact live-vector hash guards frozen search.
There is no tolerance or rounding.

The stronger nontrivial-float fixture also caught native cosine search normalizing
its vector argument in place. Frozen workers now give the unchanged native cosine
kernel an owned copy. Offline tests assert exact score equality and unchanged
learned arrays, as well as closed restore equality and frozen retrieval equality.
This is a disclosed copy-on-read storage adaptation, fixed before scored tasks.
The revision reuses the existing closed fact snapshot, repeats no ingestion, and
permits only its previously unattempted static frozen search before the untouched
procedural arm. Its preregistration is
`results/research/memory_sdk_checkpoint_revision_20261001.json`.
[Pinned native Qdrant cosine source](https://github.com/qdrant/qdrant-client/blob/v1.19.1/qdrant_client/local/distances.py),
[Pinned local collection load/add](https://github.com/qdrant/qdrant-client/blob/v1.19.1/qdrant_client/local/local_collection.py).

## Completed Mem0 capability gate

Both native arms completed after the declared checkpoint revision. Fact mode
retrieved its two stored memories (400 context characters); procedural mode
retrieved one native summary (context capped at 6000 characters). Exact persisted
and live state guards passed both frozen searches. No task instance was scored,
so neither outcome proves transfer, correctness gains or savings.

| Phase | Actual HTTP requests | Generation input / billed output | Generation USD estimate | Embedding USD |
| --- | ---: | ---: | ---: | --- |
| Fact add; preserved failed initial checkpoint | 14 | 14335 / 1522 | 0.01645875 | unknown |
| Fact frozen search from existing closed snapshot | 4 | 0 / 0 | 0 | unknown |
| Procedural add | 2 | 7072 / 3275 | 0.01758525 | unknown |
| Procedural frozen search | 4 | 0 / 0 | 0 | unknown |

Across 24 requests, generation returned 21407 input, 3451 candidate output and
1346 reasoning tokens, with zero measured cached input. Generation estimate:
$0.034044. Embeddings returned 9096 tokens and 24286 billable characters across
22 requests. Two requests reported native auto-truncation, including the long
procedural summary; this is retained, not hidden by host rechunking. Embedding
USD and total USD remain null. Native extraction preserves Mem0's `top_p=0.1`,
while the actor uses provider-default top_p; neither overrides default thinking.
The safe aggregate is `results/research/mem0_native_capability_20261001.json`,
containing usage and hashes without trajectories, gold answers or memory texts.

Read-only public SKU search now locates Vertex service `C7E2-9256-1C43`, online
SKU `E4FB-7AE2-9CAE`, “Large Text Embedding Model - Predictions”, displayed at
$0.00015 per 1000 count. Its JSON view still omits an explicit underlying unit.
A Google Cloud article dated 2025-09-16 explicitly describes Gemini embedding
`gemini-embedding-001` batch billing per 1000 tokens. This supports token billing
historically but does not independently establish the current online SKU unit.
Gemini API SKU `E211-E01C-0CB3` and Memory Bank SKU `2D07-D52C-A93B` are different
services/use cases and must not be substituted. No Cloud Billing API was enabled.
[Official public SKU search](https://cloud.google.com/__/json/searchskus?currency=USD&filter=embedding),
[Historical Google Cloud token billing](https://cloud.google.com/blog/products/data-analytics/use-gemini-and-open-source-text-embedding-models-in-bigquery).

## Initial seven-arm study setup repair

The first seven-arm study registration stopped at its initial Mem0 snapshot with
`PackageNotFoundError`, before any trials or model calls. The wrapper resolved
the isolated Python symlink to its base interpreter, losing the venv packages.
The direct SDK capability launcher had preserved the invoked path and therefore
did not exercise this constructor bug. The original plan and failure log remain
unchanged; this is a setup failure, not a started benchmark or competitor score.

The wrapper now preserves `Path(sdk_python).expanduser().absolute()` and continues
to resolve the cache directory. A new actual wrapper test covers both arms' real
persistent worker initialization, repeated fingerprints, closed snapshots and
frozen restores. Each spawned SDK child loads a verified network-denial hook;
all SDK/HTTP and actor/learning/retrieval usage lists remain empty. The fixture
uses actual empty native stores and specifically checks initial checkpoint setup.
Pins, extraction prompts, generation settings and learning algorithms are unchanged.
Proof and replacement source hashes are in
`results/research/mem0_wrapper_setup_repair_20261001.json`. A new study manifest
is required before any trials; the initial registration is not overwritten.

The tests require two separate environments; do not run the combined suite in
one environment and mistake missing dependencies for a comparator failure:

```sh
# From scripts/: the isolated SDK environment, 19 tests (core/native).
FASTEMBED_CACHE_PATH=/private/tmp/twice-memory-sdk-cache/fastembed HF_HOME=/private/tmp/twice-memory-sdk-cache/huggingface HF_HUB_OFFLINE=1 HF_HUB_DISABLE_TELEMETRY=1 MEM0_TELEMETRY=false /private/tmp/twice-memory-sdk-venv/bin/python -m unittest test_clbench_mem0.py test_clbench_mem0_native.py
# From scripts/: the native benchmark environment, 3 tests (wrapper).
/private/tmp/twice-clbench-source/.venv/bin/python -m unittest test_clbench_mem0_system.py
```
