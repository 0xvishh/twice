# Native cohort-studies readiness

Checked 2026-10-01 against upstream commit `5f8c50eb1e84b2eda2ef4faff757dfc812a0ea26`. **The native domain runs offline; Vertex generation compatibility and learned-agent performance are untested.** No paid model calls occurred. The active benchmark environment, Mem0 SDK environment, frozen shared adapters, and upstream tracked sources were unchanged.

An isolated private project copy was installed at `/private/tmp/twice-cohort-offline-20261001/project`, using the unchanged upstream `uv.lock` with only the `cohort_studies` extra and no development group. Python is 3.13.13; notable exact versions are lifelines 0.30.3, pandas 2.3.3, NumPy 2.4.2, SciPy 1.17.1, Pydantic 2.12.5, and LiteLLM 1.81.6. The full 79 installed distributions, portable source pins, command, and hashes are preserved in [the safe readiness manifest](../../results/research/cohort_readiness_20261001.json). Lock SHA-256: `a2390fd9e093696d690f23c07bc796c74d3093b93717d821d685001db1e2e439`.

```sh
/Users/vishruthsk/.local/bin/uv sync --frozen --no-dev --extra cohort_studies \
  --python /opt/miniconda3/bin/python3.13 \
  --project /private/tmp/twice-cohort-offline-20261001/project
PYTHONDONTWRITEBYTECODE=1 \
  MPLCONFIGDIR=/private/tmp/twice-cohort-offline-20261001/mpl \
  HF_HUB_OFFLINE=1 LITELLM_LOCAL_MODEL_COST_MAP=True \
  /private/tmp/twice-cohort-offline-20261001/project/.venv/bin/python \
  /private/tmp/twice-cohort-offline-20261001/offline_probe.py
```

The native probe passed 23 assertions with socket networking denied, including a denial negative control and zero unexpected network attempts. These cover import/registry discovery, construction/reset, all 20 frozen database hashes, all six tool types on the first instance, recoverable SQL errors consuming an action, both response schemas, probability bounds, native submission/grading, hidden-metadata exclusion, and every canonical instance selected on a fresh task followed by immediate uniform submission and completion. Two mock actor responses verified exact schema switching; these are not real model requests. Questions, ordinary tool observations, submission field names/values, and grades remain private.

An empty JSON object fails native submission validation with 108 missing fields. Separately, the direct native grader accepts an empty estimate list and applies its missing-cohort fallback; that lower-level test does **not** mean empty JSON is a legal agent action. The all-instance interface probes used valid constant 0.5 predictions purely to exercise grading, and report no performance scores.

## Native contracts and feedback

The pinned [task implementation](https://github.com/pgasawa/continual-learning-bench/blob/5f8c50eb1e84b2eda2ef4faff757dfc812a0ea26/src/tasks/cohort_studies/task.py) has two submission phases. `submit_cohort_report` is a free signal; it returns an incomplete observation and a new query with a dynamic `CohortSubmission` schema. The next response must supply all 108 survival floats. Only then does the task grade, complete the instance, and close its database. Exhausting the exploratory budget also moves to the submission phase. There can therefore be an additional actor completion after the terminal tool signal; costs must include that completion.

The six native tools expose metadata, summaries, read-only SQL, group Kaplan–Meier survival, within-study fit, and the submission signal. `SQL ERROR` is ordinary recoverable feedback and consumes a tool action. `predict_cohort_survival` compares the proposed model to cohort Kaplan–Meier estimates **within the biased current study**. The final population reward, success flag, reference score, and ground-truth survival appear only in evaluator results, not ordinary observations. The completion observation acknowledges submission. It does not establish population correctness. See the pinned [tool executor](https://github.com/pgasawa/continual-learning-bench/blob/5f8c50eb1e84b2eda2ef4faff757dfc812a0ea26/src/tasks/cohort_studies/tool_schemas.py) and [domain README](https://github.com/pgasawa/continual-learning-bench/blob/5f8c50eb1e84b2eda2ef4faff757dfc812a0ea26/src/tasks/cohort_studies/README.md).

The current H2 extractor requires an explicit observed success/failure to propose evidence-backed procedures. Population success is withheld here, so that coverage remains unsupported. A tool error can identify an unsuccessful local query; a submission acknowledgment or low within-study KL cannot identify a successful population inference. A future adapter must not promote hidden scores into learner observations.

## Selection and provider limits

The native selector works on a **fresh full task** for every tested index 0–19. A reused selected task does not reconstruct the original canonical list: selecting index 19 and subsequently resetting to index 0 on that same object retains the previously selected last instance. The inherited selector mutates `instances`, while this task's canonical reset does not repopulate it. Use fresh task objects for isolated checkpoint probes; no upstream fix was made. Canonical selection indices and the query's local instance index must remain distinguishable.

The offline actor forwards the exact current Pydantic schema and validates the response with the native class. The exploratory schema is 3,667 serialized bytes and contains `$defs`, `$ref`, `anyOf`, `const`, and `default`. The submission schema is 20,079 bytes, with 108 required numeric fields and minimum/maximum bounds. The [official GenerationConfig reference](https://docs.cloud.google.com/java/docs/reference/google-cloud-aiplatform/latest/com.google.cloud.aiplatform.v1beta1.GenerationConfig) documents JSON Schema references, unions, numeric bounds, and required properties, but does not list `const` or `default` as supported output-schema features. That discrepancy is a static compatibility concern, not a demonstrated HTTP rejection; the provider may ignore unsupported features. Neither HTTP acceptance nor the large submission's generation completeness was tested. A paid calibration needs its own declared protocol and must preserve native local validation.

The frozen default schedule contains five study stages with four instances each, all sharing one latent population. Within-stage draw and coding differences provide sequential evidence; they do not create 20 independent task families or worlds. Reordering matched runs changes study order within the permitted stages, not the latent population. This domain measures accumulation and synthesis of epidemiological knowledge as well as tool use, so a positive checkpoint effect alone would not isolate procedural learning. It supplies one additional domain for a future cross-domain study, with population correctness observed only by the evaluator.
