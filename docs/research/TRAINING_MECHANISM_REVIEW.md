# Completed-training mechanism review

This cut diagnoses representation and learning gates, not efficacy. It includes
six committed `phase=learn,status=ok` records from
`twice-native-checkpoints-seven-wrapper-revision-1-20261001`: exposure 1,
ordinary instance `3`, for none, v2, Mem0 procedural, H2 experience, ICL and Mem0
fact. Reset had no completed record in this cut. Every included episode ended
with explicit ordinary `CORRECT!` feedback. No frozen-panel answers, future
questions, in-flight training artifacts or learned-memory contents were used to
tune a learner. Imported live and drift sources were unchanged.

The reproducible safe counts are
[`completed_training_mechanism_cut_20261001.json`](../../results/research/completed_training_mechanism_cut_20261001.json)
(SHA-256 `945075213011eacadf5799f17a23182b91596ec1ae374602abdd1b269d8cabc5`).
Per-file hashes fix the actual training inputs; later study appends are outside
this cut. Cumulative artifact audits contain earlier frozen retrievals, so this
review uses record-local delivery and training `observe`/`observe_episode`
audits, excluding those cumulative retrievals.

| Arm | Native actions / SQL errors | Stored learning after this episode | Learning requests | Explicit retrieved context during episode |
| --- | --- | --- | --- | --- |
| none | 11 / 1 | None; state unchanged | 0 | 0 actions |
| v2 | 14 / 0 | 42 events; 0 playbooks | 0 | 0 of 14 retrievals |
| Mem0 procedural | 15 / 1 | 1 native result; readonly history corroborates 1 `ADD` | 1 generation + 1 embedding | 0 of 15 retrievals |
| H2 experience | 10 / 0 | 4 accepted cards; 0 rejected | 1 generation | 0 of 10 retrievals |
| ICL | 11 / 0 | Raw interaction history; state changes | 0 extraction | No explicit injected context; this flag does not measure ICL history |
| Mem0 fact | 15 / 0 | 3 native results; readonly history corroborates 3 `ADD`s | 1 generation + 17 embeddings | 0 of 15 retrievals |

These are different first-episode trajectories before extracted memory could
help a later task. Their action-count differences cannot establish a learning
benefit. State change is also insufficient: v2 stores observations without
producing a deliverable strategy.

## Where v2 stops

[`diagnose_training_v2.mjs`](../../scripts/diagnose_training_v2.mjs) reconstructs
only the completed v2 episode's ordinary events and runs the **actual frozen
pure compiler**, without opening or mutating a ledger. Its 14 steps are all
`ok`; 13 distinct raw SQL hashes map to **one normalized query form**, with zero
SQL input-token features or input-flow features. Goal identities are 13
`mcp:clbench/query` and one `mcp:clbench/answer`. There are zero verifier steps,
failed goal identities, attempts, episodes and compiled playbooks. This exactly
matches the training audit's zero-playbook result.

The bridge passes native `{action,content}` into `callFeatures`. `content` is
absent from the primary-argument vocabulary, and multiword MCP arguments become
`<text>` (`twice-source-frozen/src/features.ts:91,127,181`). Non-shell goal identity
is the coarse action key (`src/core/trace.ts:91`). The compiler accepts a goal
only when it is verifier-like or previously failed (`src/core/compile.ts:234`).
Ordinary final correctness is not represented as a task goal by this bridge
(`source-frozen/clbench_bridge.mjs:51,95,125`). Thus this successful, error-free
SQL episode has no eligible learning endpoint.

There are two additional representation limits. Prompts have provenance
`user-said-unattested`, while intent-word extraction accepts `user-said`, giving
this replay zero attested intent words (`src/core/trace.ts:317`). Retrieval in
this bridge ranks workspace cards without using the request prompt
(`source-frozen/clbench_bridge.mjs:54`). Neither limit caused a missed delivery
here: there were no cards to deliver. A future SQL error could activate the
coarse query goal, but a later different query's successful execution would
still require careful interpretation as recovery, not proof the task was solved.

## Whole-task evidence versus stored advice

H2 labels nine query turns `unknown` and the final explicit ordinary feedback
`success`; it does not equate completion or successful SQL execution with task
correctness (`source-frozen/clbench_experience.py:80,311`). Its four stored
observational cards have 2, 1, 1 and 1 procedure steps. Each cites the **same one
terminal success**, plus its own earlier unknown-outcome action evidence. This
supports provenance and chronology, not four independent validations or proof
every suggested substep is necessary. All four remain observational candidates;
none is retired. The validator enforces references, action order and declared
answer-literal exclusion, but semantic relatedness depends on the proposal
model (`source-frozen/experience_memory.py:206,217,244`).

H2's fixed eight-card cap rejects additions when full; the host never calls its
available `refute` method. Retrieval uses lexical overlap of the full prompt and
applicability text (`experience_memory.py:187,252,271`). Saturation,
contradiction handling and relevance are **structural hypotheses**, not observed
failures in this one-episode cut.

Both Mem0 modes ingest the entire ordinary trajectory at completion, including
feedback; completion triggers ingestion but is not itself a correctness label
(`source-frozen/clbench_mem0_system.py:88`). Procedural mode requests the native
procedural summary and stores one memory; fact mode uses native inferred memory
extraction (`source-frozen/clbench_mem0.py:419`). The installed native version is
2.2.1, source `94c3fe9f238f3dbf29c9ce98643bd71eb13077cd`. Mutation counts do not
establish those memories' utility or abstraction quality.

The procedural embedding response reports `truncated=true` for a 2,996-token
input. Fact mode's whole-history embedding reports truncation for a 6,816-token
input; its other 16 embeddings report no truncation. This is observed transport
behavior, not proof that retrieval failed or which content was omitted. A
single long procedural memory also faces the wrapper's 6,000-character context
cap (`clbench_mem0.py:429`). This review did not inspect memory text or later
retrievals to select a fix.

## Separate future tests

1. **Task-level goals:** introduce an observable episode-outcome contract with
   separate completed/correct/incorrect/unknown states. Compare task-level
   strategy candidates against the present tool-recovery compiler on a new
   preregistered data split, including incorrect and abandoned episodes.
2. **Typed action representation:** preserve SQL structure, stable schema names
   and parameter slots through an adapter. Use unseen-query counterexamples to
   test whether goal matching distinguishes executing a query from recovering
   the same intended operation. Do not make every query a verifier.
3. **Bounded strategy memory:** test evidence-linked modular cards against
   whole-episode summaries, measuring truncation, candidate coverage, delivery
   relevance and total learning/retrieval cost on separate data. Treat native
   Mem0 unchanged as a comparator; an altered algorithm is a distinct arm.
4. **Revision and delivery:** preregister card merging/retirement and contextual
   retrieval, then measure acceptance, rejection, saturation and actual use.
   Require later contradictions and paired frozen evaluations before promoting
   observational candidates or claiming savings.

None of these tests authorizes changing the current frozen run. The current
evidence establishes specific mechanism activity and limitations; it does not
establish generalization, causal advantage or a superior learning system.
