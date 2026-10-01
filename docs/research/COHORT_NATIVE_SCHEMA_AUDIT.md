# Native cohort schema audit after the terminal primary pilot

Read-only review, 2026-10-01. The preserved primary registration is `07d821e2f7e90730582e6dd53c23774295ffd3016811b0e44c21ba60f8914189`, with native CL-Bench source `5f8c50eb1e84b2eda2ef4faff757dfc812a0ea26`. This review made no model requests and changed no held source or original study artifact.

## Observed terminal result

The primary completed **0 of 165 declared trials**: one failed first cold evaluation, 164 unattempted, zero completed learning episodes. All three recorded actor HTTP sends returned 200, valid JSON, `STOP`, and model version `gemini-3.8-flash`. The first two actions were natively valid zero-argument tools. The third named `predict_cohort_survival` but lacked its required `group_expression`; native Pydantic validation raised `InvalidActorAction`. No population grade had been computed. These were three consecutive actor turns, not three attempts to repair the same malformed answer. There were zero infrastructure retries.

The independent safe analyzer recovered 5,429 input tokens, 151 candidate tokens, 157 reasoning tokens, 308 billed output tokens, 5,737 total tokens, zero cached input, and **$0.00522675** at the registered introductory rate (an estimate, not an invoice). There were three unique measured generation sends, no embedding/writer sends, no unknown usage rows, and no unmatched capture/attempt inventory. Missing reward remains null; no complete panel, checkpoint mean, or learning gain exists.

The sole evaluated notes checkpoint remained empty: zero notes and zero episodes. Its persisted `notes.json` bytes exactly equal the base64-decoded registered checkpoint file after termination. This establishes that file's persistence identity, not completion of an evaluation. All three request captures had empty direct memory context and zero learning-origin records. No evaluator outcome entered learning.

The registered Gemini 3.7 standby stays inactive. This was a native action/schema failure, not exhausted provider infrastructure. Future experiments must preserve this pilot and explicitly declare reuse of its exposed development panel; that panel is no longer wholly unseen.

## What the native schema actually expresses

`ToolCallResponse.tool_call` is an `anyOf` over six referenced Pydantic models. Every branch defines a string `tool` using a singleton `const` and a `default`; **none requires the `tool` property**. The metadata, summary, and submit branches have no required arguments. The SQL branch requires `sql`; the estimate and predict branches require `group_expression`. Native `_ToolBase` ignores extra fields. The before-validator also tolerates missing thought and certain nested envelopes.

All three archived request `responseJsonSchema` values exactly equal the current pinned native `ToolCallResponse.model_json_schema()`. Its canonical JSON SHA-256 is `a2db3617ae443426664867c1b18af9a3a009dba108b50e516b6fdc3b6741e960`. The actor retained native response validation; it did not execute the invalid action.

Google's official **responseJsonSchema** client reference explicitly lists `$defs`, `$ref`, `enum`, `anyOf`, properties, required fields, and related keywords, but neither `const` nor `default`. It says, “only the following properties are supported.” This is a distinct API field from the narrower OpenAPI-style `responseSchema`; conflating their supported lists would incorrectly reject supported references or unions. [Official GenerationConfigOrBuilder reference](https://docs.cloud.google.com/java/docs/reference/google-cloud-vertexai/latest/com.google.cloud.vertexai.api.GenerationConfigOrBuilder)

If the provider does not enforce `const`, each zero-argument branch permits an arbitrary string tool tag. Consequently `{"thought":"","tool_call":{"tool":"predict_cohort_survival"}}` satisfies those branches' supported structural constraints despite lacking the argument required by the actual predict branch. Native validation rejects this exact public synthetic object. This explains a concrete schema weakening consistent with the observed failure; it does **not** establish the provider's internal decoder implementation or prove that keyword handling was the sole cause.

## Conditions for a future compatibility revision

Converting a singleton string `const` to a singleton string `enum` preserves the literal discriminator for an explicitly supplied tag using a documented keyword. Requiring `tool` additionally would be a stricter generation subset and must be disclosed: native validation really accepts an empty `tool_call` and defaults it to `get_database_metadata`. A compiler must not describe that restriction as exact equivalence with every native normalization/default case.

A future public static gate should cover **all six tool branches**, requiring each expected native tool type and its required arguments, followed by the actual flat 108-number submission contract. Passing one known submit action proves neither the union's discriminator enforcement nor argument-bearing branch compatibility. Offline negative cases should include missing required group/query arguments, wrong branch tags with otherwise valid arguments, and malformed/default/envelope cases. Preserve the unchanged native schema and validator alongside any separately hashed provider representation. Do not repair or retry the failed pilot, alter the native task, expose panel answers, or adapt learner instructions to its scores.

The prior two-phase public submit/zero-vector gates established acceptance of those specific requests. They did not establish all six exploration branches. Any revised gate remains provider-contract evidence, not cohort competence or continual-learning efficacy.
