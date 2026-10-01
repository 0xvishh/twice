# Fallback provider compatibility, 2026-10-01

The user authorized fallback models. Global Vertex `gemini-3.7-flash` returned
HTTP 200 for both prescribed public synthetic cohort response schemas, with native
validation: the six-tool exploratory union's submission signal and all 108 required
final submission fields set to zero. There were exactly two actual generation
sends, no automatic retries, and **zero native task trials**. These tests establish
these requests' compatibility, not learned performance or ongoing availability.

[Google's model specification](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/gemini/3-7-flash)
lists the model as generally available, with structured output, a 1,048,576-token
context window and default MEDIUM thinking. Both requests kept maximum output 8192,
temperature 0 and omitted thinking configuration. The authenticated publisher
metadata GET independently returned 200; that GET alone was not entitlement proof.
The subsequent measured generation responses supply the actual access evidence.

Measured totals were 9,535 input, 2,290 candidate output and 100 reasoning tokens,
2,390 billed output and11,925 total tokens, with zero reported cached input.
Both responses finished STOP and reported model version `gemini-3.7-flash`.
Known rate-estimated generation cost was **US$0.01611375**, using the current
[Standard global pricing](https://cloud.google.com/gemini-enterprise-agent-platform/generative-ai/pricing)
of $0.75/million uncached input, $0.075/million cached input and $3.75/million
candidate-plus-reasoning output. Both input-length columns have these same rates
through December 31, 2026. This is not an invoice or a task-performance comparison.
Generation HTTP times were 3.364 and 18.283 seconds; complete phase times including
native offline validation were 7.952 and 22.452 seconds. No embedding request occurred.

The safe [capability aggregate](../../results/research/fallback_provider_capability_20261001.json)
retains counts, hashes and measured usage. Raw public-schema requests and model
responses stay private in `/private/tmp/twice-fallback-schema-gate-20261001`.
Preflight hash: `dad3cf14cc982c64a924ad09c0d4e24c968d732b6ef8f7e6421c3be86c380a8d`.
Terminal byte hash: `f07dc1789f3ac1cd92519d21f38c6c221bb92da93b76f987d8712e057ffa6289`.
The older primary-model gate and failed studies remain unchanged.

The prospective fallback is a **separate fixed-model companion study**. Prepare
both registrations before primary-model task requests. Only exhausted provider
infrastructure failures may activate the companion, with fresh learner states and
one actor/extractor model across all arms and checkpoints. Keep original failures
and costs, and report model strata separately. Poor scores, invalid actions or
learner-contract failures cannot select a fallback. No within-run model mixing is
implemented or inferred from the user's permission. Activation and full study
execution are separate evidence from this static compatibility gate.
