# SkillLearnBench native transfer readiness

The official author repository is pinned to
[`a0da045a8bf64b8a8ff20730c4d6ef10dc4e2c5b`](https://github.com/cxcscmu/SkillLearnBench/tree/a0da045a8bf64b8a8ff20730c4d6ef10dc4e2c5b).
No `AGENTS.md` was present. README, CONTRIBUTING and BASELINES were read first.
This is an unpaid integration review, not a benchmark score. The independently frozen
CL-Bench studies and their adapters/core/data remain unchanged.

The source contains exactly 20 task families and 100 instances. Its extension contract
uses each family's instance 1 to produce skill files, excluding its verifier. The remaining
80 instances can test within-family procedure transfer with unchanged native graders.
This is a useful external transfer benchmark; its basic one-experience design does not
establish a 0/1/2/5/10 online learning curve, drift, or retention. Those need declared separate
tracks. [Native method contract](https://github.com/cxcscmu/SkillLearnBench/blob/a0da045a8bf64b8a8ff20730c4d6ef10dc4e2c5b/README.md#2-evaluate-other-continual-learning-methods)

## Actual adapter and full admission

`scripts/skilllearn_transfer.py` verifies the exact Git commit and rejects tracked changes.
`prepare` archives every tracked native source/data file, materializes only instance-1
instructions and ordinary environment files for all 20 families, and writes the native
JSON job-config shape for all 80 later instances. No task is selected based on Twice results.
Missing native files remain in admission metadata; they are not silently removed.

Learner bundles omit the native verifier directory, reference trajectories, author oracle
skills, task metadata/solution sections and sibling-instance instructions. Ordinary project
tests distributed inside the task environment remain available. Empty skill directories
and specific COPY stubs follow the native base-image construction policy. External symlinks
fail closed. The full private archive is evaluator-only and must never be mounted for an actor.

| Family | Total instances | Additional native grader/tool requirements |
| --- | ---: | --- |
| anthropic-poster-design | 5 | Pillow, NumPy, image outputs |
| chinese-poem-generator | 5 | pypinyin |
| court-form-filling | 6 | PDF/office tools, pypdf |
| dbscan-parameter-tuning | 5 | pandas, pytest |
| dependency-vulnerability-check | 5 | package/database acquisition, CSV validation |
| earthquake-plate-calculation | 6 | geographical data, unittest |
| enterprise-information-search | 6 | supplied search tool, pytest |
| financial-analysis | 6 | financial archives, JSON validation |
| fix-security-bug | 3 | repository/build tools, requests, declared 8 CPUs/24 GiB |
| github-repo-analytics | 5 | GitHub tool, declared GH_TOKEN |
| nlp-paper-reproduction | 3 | scientific/PyTorch tooling; declared GPUs=0 |
| offer-letter-generator | 6 | python-docx, office artifacts |
| organize-messy-files | 6 | PDF/ZIP tooling, PyPDF2 |
| python-scala-translation | 2 | Java/Scala/coursier, architecture-specific installer |
| schedule-planning | 5 | task tool, process-based checks |
| stock-data-visualization | 5 | Playwright, browser/HTTP-server grading |
| temperature-simulation | 5 | netCDF4, NumPy, pandas |
| travel-planning | 5 | supplied data/tool, CSV/JSON checks |
| video-object-counting | 5 | OpenCV, pandas, video artifacts |
| weighted-gdp-calculation | 6 | spreadsheet tooling, openpyxl/ZIP checks |

These are source requirements, not successful image builds. Host imports do not prove a
Linux task can run. The registry launches Docker without applying the resource fields as
Docker limits, and no GPU is requested by its native command. No GPU compatibility or full
workload duration is established by this review. Actual task configs and Dockerfiles, rather
than the table, remain authoritative. [Native tasks](https://github.com/cxcscmu/SkillLearnBench/tree/a0da045a8bf64b8a8ff20730c4d6ef10dc4e2c5b/tasks)

## Runner findings that affect credible execution

The native core registry includes Claude Code, Gemini CLI and Codex. Codex needs an
OpenAI API key; desktop Pro authorization is not automatically passed into its container.
Gemini requires `GEMINI_API_KEY`; the pinned runner does not pass Vertex ADC/project/location
configuration. The generation CLI's model routing recognizes Claude/Gemini, while its core
runner can accept Codex explicitly. An unsupported provider must not be silently substituted.
[Registry](https://github.com/cxcscmu/SkillLearnBench/blob/a0da045a8bf64b8a8ff20730c4d6ef10dc4e2c5b/agents/__init__.py),
[Generation routing](https://github.com/cxcscmu/SkillLearnBench/blob/a0da045a8bf64b8a8ff20730c4d6ef10dc4e2c5b/generate_skills.py)

The evaluation CLI defaults to every instance, including training instance 1; use the
generated exact 80-instance job config or an explicit 2+ range. `main()` authenticates with
Anthropic and requires Docker before parsing `--dry-run`, `--agent` or `--skip-metrics`.
Thus its advertised dry-run is not an unconditional offline path at this commit. Its
optional trajectory/skill metrics invoke a separate paid judge. Native pass/fail is read
from `reward.txt`; infrastructure failures can become zero reward in the original wrapper.
Preserve infrastructure status and unknown costs separately in a derived comparison.
[Evaluation entry point](https://github.com/cxcscmu/SkillLearnBench/blob/a0da045a8bf64b8a8ff20730c4d6ef10dc4e2c5b/evaluate_skills.py)

Both generation and evaluation mount `/tests:ro` before the actor runs. Read-only protects
integrity, not confidentiality: an actor with shell/file tools can inspect gold answers or
verifier code. Native timeout/step enforcement also differs by actor: the Codex/Gemini
templates omit the max-step placeholder, and core evaluation uses a fixed 1800-second
timeout. Do not describe them as an identical enforced 100-step budget.
[Generation core](https://github.com/cxcscmu/SkillLearnBench/blob/a0da045a8bf64b8a8ff20730c4d6ef10dc4e2c5b/core/skill_runner.py),
[Evaluation core](https://github.com/cxcscmu/SkillLearnBench/blob/a0da045a8bf64b8a8ff20730c4d6ef10dc4e2c5b/core/eval_runner.py)

Consequently this adapter's `run` fails closed. It does not claim that staging is a completed
actor backend. A real execution path needs isolated actor and evaluator containers: omit
verifiers, oracle/reference trees and evaluator archives while learning/acting; stop actors
before grading; execute the unchanged native verifier on captured artifacts in a separate
credential-free evaluator. A late mount alone is insufficient if actor background processes
remain alive. Register the isolation extension, actor/config/runtime/image digests, budgets
and full per-task admission before calls. Keep native grader definitions unchanged.

## Unpaid native plumbing completed on this Mac

The Docker CLI exists. A read-only daemon query initially hit the application sandbox;
the authorized read outside it confirmed that the configured Colima daemon is unavailable.
No Docker service, container or package installer was started. Host Python has pytest/rich,
but the complete native CLI dependencies are absent, including json-repair and Anthropic.

An OS sandbox denied all networking and writes except `/dev/null` plus a fresh private
output directory. A denied socket connection demonstrated enforcement. The original
`financial-analysis-2` pure-stdlib grader functions then rejected both a missing output and
an empty JSON object. Its grader source was unchanged; only the two host filesystem globals
were mapped to the original evaluator-only reference file and a private candidate path.
The Linux `test.sh` dependency-install/report/reward wrapper was **not** executed. These are
**TEST ONLY** grading-plumbing results, not agent performance or full native readiness.

Sandbox setup first failed inside the application sandbox; subsequent Git preflight attempts
failed under the deny-write profile. Using the real Git executable and permitting the
`/dev/null` sink resolved that setup issue. No grader/model executed during failed setup
attempts. The terminal diagnostic is private:
`/private/tmp/twice-skilllearnbench-negative-probe-sandbox-revision-2-20261001/negative-grader.json`.

## Concrete next transfer gate

Before a paid pilot, freeze genuine no-skill, ordinary notes and learned-procedure artifacts
from instance 1 only, with the same actor, ordinary information and measured acquisition
budgets. Keep zero-skill tasks, failed acquisition and every infrastructure admission in
the full denominator. Native author/oracle skills may be a clearly labeled privileged
ceiling; they are not a learned-memory competitor. Do not reuse pregenerated author outputs
as if they were freshly measured Twice learning.

Verify that the selected actor actually reads the frozen skill directory; restore the same
immutable artifacts for each independent instance 2+ trial. Forbid evaluation learning and
check fingerprints. Measure native task success/reward and acting/tool/token/time costs,
including acquisition/extraction, retries, setup and optional judge costs. Report each family
and a family-level aggregate; instance count is not independent environment replication.
This gate can establish external procedure transfer. An online multi-experience or drift
claim needs another stream design rather than repurposing protected evaluation instances.

```sh
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest scripts.test_skilllearn_transfer -v
python3 scripts/skilllearn_transfer.py doctor --upstream /private/tmp/twice-skilllearnbench-source
python3 scripts/skilllearn_transfer.py prepare --upstream /private/tmp/twice-skilllearnbench-source --output /private/tmp/NEW_PRIVATE_DIRECTORY
python3 scripts/skilllearn_transfer.py verify --upstream /private/tmp/twice-skilllearnbench-source --output /private/tmp/NEW_PRIVATE_DIRECTORY
```
