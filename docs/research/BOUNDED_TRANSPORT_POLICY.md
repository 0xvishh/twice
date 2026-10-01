# Bounded infrastructure retries for a new cohort

`scripts/clbench_transport.py` is a separate transport for a future registered
cohort. New `clbench_resilient_mem0*.py` modules integrate the genuine native SDK.
Existing checkpoint, actor, notes, beliefs and native Mem0 modules are unchanged. Neither
failed study is resumed, repaired or relabeled. This proposal makes no claim
that more retries would have improved task reward or produced a learning curve.
Its tests use synthetic responses and actual pinned native provider classes,
and deny real sockets and HTTP adapter sends. Offline verification contains no
live provider requests or scored tasks.

## Policy to freeze before any new paid cohort

The proposed default is **at most three actual generation sends per transport
invocation**, with fixed backoffs of 2 seconds and 5 seconds. Eligible response
codes are exactly 429, 500, 502, 503 and 504. ReadTimeout and ConnectTimeout are
explicitly enabled; other transport exceptions stop the invocation. Timeout
retries can be disabled in the frozen policy. Retries do not depend on arm,
task score, reward, extracted memory quality or whether an action looks useful.

The same body is JSON-encoded once, then identical bytes are sent on every
attempt. Temperature, prompts, schema, tool declarations/order, token budget,
model, service tier and other inference options are preserved. A successful
HTTP 200 object is returned unchanged; action validation, task outcomes and
memory extraction semantics remain outside the transport. A malformed JSON or
non-object HTTP 200 response stops. There is no 400/schema/action/grade retry,
401 authentication replay, redirect follow, or fallback model.

Safe Google RPC RetryInfo string durations and seconds/nanos objects can extend
the fixed backoff. Multiple valid hints use the largest delay. Delay cannot
exceed the frozen 30-second bound; malformed or excessive hints stop rather
than silently retry early. HTTP Retry-After headers and HTTP dates are not part
of this proposed policy. If they are required for another provider, add and
freeze a tested policy before that cohort rather than changing it mid-run.

Each request has a 120-second requests timeout. Before the first and each later
send, admission requires the remaining 400-second invocation budget to cover
the next timeout and any backoff. Auth time is included in admission elapsed
time, while its HTTP requests are counted separately. The budget is an
**admission guard**, not a hard wall-time or dollar cap: requests timeouts govern
socket inactivity and a send can exceed nominal elapsed time. Once a request
returns, the measured clock determines whether any further attempt is allowed.
The timeout and wall-budget policy must be declared identically for all arms.

Requests use a plain Session, zero adapter retries, `trust_env=false`, and
`allow_redirects=false`. The optional injected session is an offline test seam,
not permission to use an unaudited SDK or AuthorizedSession in production.
Credential discovery happens explicitly outside this module. BoundedADC accepts
preconstructed credentials, refreshes once before the generation retry loop,
and permits at most one auth HTTP send using PlainAuthRequest. Credentials
requiring a multi-exchange refresh fail before a second auth send. Invalid auth
or a generation 401 terminates; no automatic credential replay creates hidden
model requests. The optional explicit `quota_project_id` preserves the required
`x-goog-user-project` header. The adapter must declare its exact value or absence
and pin credential/endpoint configuration before use; quota identity is hashed
in receipts, not logged as header content.

The lazy factory distinguishes omitted `quota_project_id` (convenience default
inherits ADC's quota) from explicit `None` (declares absence). A cohort must pass
its exact registered project or `None`; explicit absence cannot inherit a header.
Actual ADC quota must equal that declaration and be the approved target project
or absent. Native SDK headers are checked against the same declaration before
any send. BoundedADC uses `credentials.apply` before the retry loop, allowing
only Bearer and quota headers. Other application headers fail closed. Headers
never appear in receipts.

## Receipts and accounting

Each actual send receives an invocation-linked receipt with its attempt number,
payload SHA-256, HTTP status or safe exception class, elapsed time, retry
eligibility, selected next decision and backoff, whitelisted provider
status/reason, numeric usage fields, and optionally normalized usage. Preparation
failures are recorded but counted as zero actual sends. Auth refresh invocation,
auth request invocation and actual auth HTTP send counts are separate.

Neither headers, token, endpoint, payload text, model output, backend message
nor response body appears in receipts. Endpoint and body commitments are hashes.
Original exceptions are retained internally as exception causes; serialized
receipts contain only class names. Callers must log the safe TransportFailure
category and receipts rather than serializing its original traceback/messages.
The receipt sink persists a finalized attempt **before** backoff, retry or
return. Persistence failure stops immediately. A caller must also persist the
invocation's final audit/failure receipt so admission, auth, or backoff failures
without another generation send are not lost.

Native attempts are retained in memory before fsynced journal persistence. A
failed write after a measured response stops the invocation while preserving
known usage once in its in-memory reply/audit. A later journal failure cannot
replace the original transport category. If the process dies before that reply
is delivered, an unpersisted receipt can remain unavailable: worker failure
retains an unknown remainder, never zero cost.

Known numeric `usageMetadata` is retained on every parsed response, including
failed HTTP responses. Missing, invalid, timeout and response-unavailable usage
remains unknown. Token/cost normalization is injected by the cohort's pinned
normalizer and explicit pricing manifest; this module supplies no production
token estimate or price. Normalizer errors stop while preserving raw measured
counts. A successful retry cannot erase unknown billable usage from an earlier
failure. Reports expose known subtotals, unknown attempt counts, and a null
complete total whenever any attempt lacks that field.

**Sum attempts exactly once.** Invocation summaries are references to those
same attempts, not additional usage rows. Do not add the successful response's
old actor/SDK usage row to its attempt-normalized usage a second time. Raw usage
counts are diagnostics, not additional tokens alongside normalized counts.
`transport_invocations` differs from `actual_generation_sends`. SDK/native
invocation count is unknown for the plain transport. The native meter supplies
SDK IDs qualified by a fresh meter UUID, including after closed snapshot
reopening; local integer indices alone cannot group a study. Backoff, auth and total invocation time are auditable overhead;
product retrieval latency must not quietly include or omit them across arms.

## Symmetric actor, notes, beliefs and genuine Mem0 integration

Actor generation and notes/beliefs extraction should use the same factory,
RetryPolicy, admission/timeouts, plain transport, attempt ledger, pricing
normalizer and failure handling. An adapter can translate TransportFailure to
the runner's provider-error contract while preserving all receipts, known
usage and unknown flags. This is a transport change for a fresh cohort; it does
not justify modifying or continuing an already failed source-frozen study.

The new native adapter is **offline verified, not live-provider verified**.
The old strict single-send RequestMeter remains unchanged. The new
`ResilientRequestMeter` instruments each actual pinned google-genai 2.26.0
instance, including request retry dispatch and synchronous HTTPX sends. It
rejects per-call retry overrides, AuthorizedSession, streaming, nonzero HTTPX
connection retries, unaudited auth/hooks and unsupported send shapes. Native
bytes, headers and SDK result/error conversion are preserved. ReadTimeout and
ConnectTimeout map explicitly to the same policy; bounded local ADC refresh
precedes the send loop without credential replay. Native Mem0 prompts,
fact/procedural algorithms, tools, top_p, output cap, model and storage retain
their declared native values. There is no global package patch or replacement
memory algorithm.

Every SDK attempt retains operation-specific measured quantities: generation
candidate/billed/uncached counts, safe model version, finish reasons and text
lengths; embedding token statistics, truncation flags and billable character
counts. No model text or vectors are logged. Generation primary token/cost
normalization uses the same pinned `clbench_vertex` normalizer and explicit
pricing manifest as actor/writers, including tier bounds. Final SDK summaries
are non-additive diagnostics; they cannot replace failed-attempt quantities or
be added to attempt events again.

`ResilientSDKWorker` uses one explicit whole-RPC deadline covering nonblocking
stdin delivery and the complete JSON response line. Partial output does not
extend it. Protocol/EOF errors stop the child before cleanup can issue another
RPC. Termination/kill cleanup has separate bounded shutdown overhead. Startup
and operation failures recover completed, fsynced private attempt receipts by
UUID and retain an unknown remainder for unavailable or in-flight sends. A
killed request may still be billed. The journal is outside cloned learned
storage; instrumentation overhead is reported separately.

The native factory requires a predeclared `sdk_rpc_timeout` at least as large
as the common invocation admission budget. Several SDK calls in one operation
can exhaust that outer deadline even if each could legally retry individually.
Increasing transport/RPC admission does not remove native action deadlines. A
benchmark with a native 90-second late-action rule can still grade a recovered
response late; do not introduce that rule into another benchmark lacking it.

Offline fixtures cover actual Mem0 Gemini generation/embeddings via Google SDK
HTTPX, 500 and 429 recovery, timeout recovery/exhaustion, terminal 400/401,
per-call retry denial, embedding batches and failed-response statistics, actual
google-auth quota application and explicit absence rejection, safe actor
metadata, UUID grouping, failed auth/journal receipts, startup/operation worker
death recovery, complete-line RPC timeout and native closed-clone/frozen-search
invariance. State tests use native `infer=False` fixture insertion; they do not
prove procedural extraction efficacy or live auth/network readiness. A fresh
registered capability/cohort run must retain all actual attempts, unknown usage,
measured overhead and coverage.

Factory interfaces (import/construction do not create providers or send requests):

```python
from clbench_transport import RetryPolicy, make_transport_factory
transport_factory = make_transport_factory(
    policy=RetryPolicy(), pricing=registered_quote, receipt_sink=private_sink,
    quota_project_id=registered_quota_project_id,
)
transport = transport_factory(project, model, location, timeout)

from clbench_resilient_mem0_system import make_resilient_mem0_system_class
Mem0System = make_resilient_mem0_system_class(pinned_source)
system = Mem0System(
    retry_policy=registered_policy, sdk_rpc_timeout=registered_rpc_timeout,
    adc_quota_project_id=registered_quota_project_id, **native_registered_config,
)
```

The cohort supplies its actual composite System factory and reconciles old actor
and writer terminal usage rows with authoritative attempts. This module exposes
no fictitious `clbench_transport:system_factory`.

Freeze all new source hashes, dependencies, policy, payload configuration,
normalizer/pricing configuration and adapter capabilities before registration.
Preserve both original failed archives and separately report the new cohort's
coverage. This change addresses infrastructure continuity; efficacy still needs
actual training and untouched evaluation evidence.

Model fallback is excluded from this policy. A fallback study needs a separately
registered fixed model and fresh learner states for all arms, with its own paired
blocks/stratum. Preserve failed primary attempts and spend; do not splice
opportunistic arm/task model switches into an existing learning curve.

Offline verification:

```sh
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest scripts.test_clbench_transport
PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=scripts /private/tmp/twice-memory-sdk-venv/bin/python -m unittest scripts.test_clbench_transport scripts.test_clbench_resilient_mem0
```

The native suite needs the pinned provider environment, approved prewarmed local
encoder cache and pinned task runtime. Missing SDK fixtures are skipped by the
portable test; a skip is not native verification. Native ONNX/Qdrant/SQLite
warnings appeared; these checks do not establish a full repository test pass.
