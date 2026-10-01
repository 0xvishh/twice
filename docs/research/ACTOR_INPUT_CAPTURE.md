# Exact private actor-input capture

`scripts/clbench_capture.py` instruments a newly constructed native system using
`wrap_system(instance, capture_dir=PRIVATE_FRESH_DIRECTORY)`. It is a future-run
measurement extension, not a retrofit of the completed database or failed spectrum
studies. Register the capturer source and configuration before model requests.

The wrapper saves the exact JSON body passed to the actor transport, its canonical
hash, the returned response and a byte-hashed file reference. It forwards the
original request and response, adds trace metadata, and leaves native actions,
grading, prompts, generation limits and usage accounting unchanged. Provider
creation is lazy; wrapping and import make no model requests. Every transport
invocation has its own request file, including auxiliary writer invocations.
Capture overhead belongs in measured experiment wall time.

For acting, the actual last user prompt must exactly match the native prompt or
the actor's declared experience-prefix construction. The wrapper captures that
direct context and the prior conversation separately. Frozen ICL history must
exactly match the beginning of the sent conversation. An empty direct advice
list does not mean no memory: ICL history remains a separate input. Native query
metadata and hidden evaluator outcomes are not added to the model request.

Retrieval results are captured after the real bridge returns, and their context
must match what was actually sent. For the experimental belief learner, explicit
delivered identities bind to the actual stored revisions and source quotes,
native learning instance IDs, source span indices and ordinary-source hashes.
These links establish chronology/provenance, not truth, semantic applicability,
successful strategy reuse or causal benefit. The wrapper does not invent a source
relation for notes, conversation history or native Mem0 records.

The response metadata contains `ordinary_interventions`, exact request-file/hash
references, captured mechanical belief origins and frozen-history message count.
A future runner must copy the explicit intervention field into its private trace
before behavioral export. Map learning sources only when a source inventory
actually contains the corresponding earlier native instance/span and matching
ordinary text; missing origin remains unavailable. Do not turn retrieval flags or
similar actions into observed delivery. The annotation instrument still requires
independent judgments, precise evidence and causal uncertainty.

Captures live outside the learned store and any Git checkout in fresh directories
with mode 700 and files with mode 600. They contain ordinary trajectories and model
responses and must remain private. Authentication headers, credentials and user
configuration are outside the accepted request envelope. Do not publish raw capture
files. Snapshot equality tests verify that this logging does not alter learned
state; this is measurement validity, not a task-performance result.

Transport invocations are **not actual HTTP-send counts**. The capturer neither
retries requests nor changes an underlying retry policy. Record actual provider
attempts independently when using a registered measured transport. A failure
retains the input and sanitized exception type; it does not imply known zero cost.
Initialization failures distinguish whether the delegate generation method was
invoked. If the provider returns a payload but response-file persistence fails,
the payload remains in `actor_input_capture.completed_responses` for terminal
failure accounting. Reconcile it with the actor's placeholder unknown event;
do not count an extra generation, silently discard known usage, or proceed with
an experiment whose required capture failed.

`reconcile_capture_usage(instance)` returns copied native usage collections,
failure records and the last ordinary query without changing the original meter
or learned state. Each response carries its native collection/index binding. If
post-response capture persistence failed, the helper replaces only that exact
unknown placeholder with the known returned usage; it does not add another
generation. A missing native row can be reconstructed when its provider usage is
valid. Unnormalizable counts remain a diagnostic supplement with unknown cost.
Actual-send retry ledgers remain authoritative; reconciled terminal rows are
alternative accounting and must not be added to them. The last query preserves
an interrupted final submission without rebuilding or resetting the native task.

Run the synthetic forwarding, privacy and frozen-state checks with the pinned
native environment:

```sh
PYTHONDONTWRITEBYTECODE=1 /private/tmp/twice-clbench-source/.venv/bin/python \
  -m unittest scripts.test_clbench_capture
```
