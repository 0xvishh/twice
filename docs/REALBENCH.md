# Real-agent benchmark: industry benchmarks in continual mode

The Learning Lab (BENCHMARK.md) is deterministic and cheap, but its simulated agents follow an informed oracle that caps repeat-mistake gains. This harness measures learning on real work instead: **real Claude Code, headless, works through a stream of tasks from an industry benchmark, graded by that benchmark's own grader**, with one memory arm installed. The arm's store carries over from task to task, and nothing else does.

## One command per benchmark

```sh
# once: the harness's Python environments
python3 -m venv /opt/swebench-venv && /opt/swebench-venv/bin/pip install swebench
python3 -m venv /opt/mem0-venv && /opt/mem0-venv/bin/pip install "mem0ai[nlp]==2.2.1" fastembed
dockerd > /tmp/dockerd.log 2>&1 &

# SWE-bench Verified, continual: one arm through one stream (resumable with --resume)
python3 scripts/realbench.py run --stream swe-django --arm twice [--twice <path|branch>] [--order 0] [--model sonnet]

# the tables in this document
python3 scripts/realbench.py report
```

`--twice` points the Twice arms at any build: a checkout path (built with `pnpm build` if it has no `dist/`), or a branch or commit of this repo, which is checked out in a worktree under `$RB_DATA/twice-builds/` and built. The run records the commit it installed. To measure another build on the same stream, give it a `--tag` (the run's name suffix) so its records sit beside the others.

## What is held equal

Every arm gets the same model, prompt, tools, budgets and task order. Per task:

- **A fresh Claude Code** (`claude -p`, `--output-format stream-json --include-hook-events`, `--max-turns 150`, `--max-budget-usd 5`, 45 min wall clock), with a fresh config dir, Claude Code's auto memory off, web tools off, and a clean environment (`HOME`, `PATH` and the proxy only).
- **A fresh repository and container**: `/testbed` is copied out of the task's **official SWE-bench image** (pulled through `mirror.gcr.io`), and the agent's Bash runs in a container of that image (`scripts/realbench-bash` is Claude Code's shell: `docker exec` in the same directory). Its file tools see the same `/testbed` through a private mount namespace, so every task runs at the same path. File tools are denied `/home`, where the harness keeps the dataset (gold patches) and other runs.
- **Only the arm's store carries over**: Twice's `$TWICE_HOME`, mem0's namespace, Supermemory's container tag. Between tasks the harness waits until the arm has finished storing what the session sent it (Twice's detached derivation, mem0's flush worker, Supermemory's extraction), so the next task can recall it.

| arm | what is installed | what carries over |
|---|---|---|
| `none` | nothing | nothing |
| `twice` | `twice install` into the task's Claude Code config | `$TWICE_HOME`, across the whole stream |
| `twice-off` | the same hooks | nothing: `$TWICE_HOME` is fresh every task (the channel without learning) |
| `mem0` | **mem0's official Claude Code plugin** (`mem0ai/mem0` `integrations/claude-code-plugin` v0.3.3, commit `94c3fe9f`) against **self-hosted mem0** (`scripts/mem0-local.py`: mem0ai 2.2.1, Qdrant, fastembed `bge-small-en-v1.5`, **Sonnet 5.5 as extractor**), through `MEM0_API_URL` | the stream's `user_id` / `project_id` |
| `supermemory` | **Supermemory's official Claude Code plugin** (`supermemoryai/claude-supermemory` v0.1.8, commit `915aba1b`), hosted | the stream's container tag (`SUPERMEMORY_REPO_TAG`) |

Why self-hosted mem0: the hosted key in this environment returns HTTP 401. The official plugin calls platform paths (`/v3/memories/add/`, `/v3/memories/search/`, `/v1/event/<id>/`), which `mem0-local.py` serves; it passes the plugin's own extraction instructions (its project lane, `agent_custom_instructions`) to mem0's extractor, as the platform would.

Settings that differ from each plugin's defaults, both toward seeing the same events as Twice:
- **Supermemory** captures tool calls (`includeTools` in `~/.supermemory-claude/settings.json`, a documented option). By default it sends only user and assistant text, so it would never see a failed command.
- **mem0**'s plugin already records failed commands.

Neither plugin is otherwise tuned. Both recall on the session's first prompt, which is the only prompt in a `claude -p` task.

## SWE-bench Verified, continual

**Streams** (`realbench/streams.json`, from `python3 scripts/realbench.py streams`). For each repo, take its Verified tasks of the repo's most common version, in the order they were filed (`created_at`), and keep the first 15. Every task in a stream then shares one environment and the same conventions (how to run the tests, where the settings live), which is the kind of thing a real agent rediscovers every time:

| stream | version | tasks |
|---|---|---|
| `swe-django` | 3.2 | 15 |
| `swe-sympy` | 1.1 | 15 |
| `swe-scikit-learn` | 0.22 | 12 |

`--order 0` is chronological. `--order k` is a seeded shuffle, identical for every arm.

**Grading** is the official harness (`swebench` 5.0.2, `swebench.harness.run_evaluation`, dataset `SWE-bench/SWE-bench_Verified`). It applies the patch the agent left in `/testbed` (`git diff` of everything it changed) to a fresh container of the same image. `python3 scripts/realbench.py gold --stream <s>` runs the harness on the gold patches first, to catch setup bugs: **django 15/15 resolved**.

**Metrics per task**, from the agent's stream-json and the grader:
- resolved;
- tool calls;
- tokens (all models, cache reads included);
- cost (Claude Code's own `total_cost_usd`);
- wall time;
- turns;
- **exploration before the first edit**: tool calls before the first Edit/Write or `sed -i`/`patch`/`git apply`;
- **repeated failures**: failed tool calls whose signature (tool, command head, last error line with numbers and paths blurred) already failed in an earlier task of the stream;
- characters the hooks returned to the agent.

The report gives each run's means, the **learning curve** (resolved by position, windows of 5), and **paired differences against `none`** in the same order, with 95% bootstrap intervals over tasks.

**What is recorded.** Everything is kept under `$RB_DATA` (default `~/realbench-data`, outside git), one directory per task:
- `agent.jsonl`: the stream-json, every message, tool call, tool result and hook event;
- `session-*.jsonl`: Claude Code's own session log;
- `patch.diff`, `pred.json`;
- the harness's `logs/` and `report.json`.

The per-task records (`realbench/<stream>/<run>.json`) are small and committed. Re-scoring a run needs only these files: no agent reruns.

## Terminal-Bench 2.0, RELAI's continual protocol

```sh
python3 -m venv /opt/harbor-venv && /opt/harbor-venv/bin/pip install harbor==0.23.0   # Python ≥ 3.12
python3 scripts/realbench.py tb --arm twice [--twice <path|branch>] [--trials 2] [--parallel 3]
```

This replicates the split of [RELAI, arXiv 2607.14004](https://arxiv.org/abs/2607.14004) exactly: TB2's hard tasks with a 900 s timeout form phase 1 (T1, 12 tasks), and those with 1800 s form phase 2 (T2, 10 tasks). The task set is `laude-institute/terminal-bench-2` at the commit Harbor's registry pins for `terminal-bench@2.0` (`69671fba`), with 2 trials per task and the paper's scores:
- **Phase-1** = PassRate(A1, T1);
- **Transfer** = PassRate(A1, T1∪T2);
- **Final** = PassRate(A2, T1∪T2);
- **lifelong average** = their mean.

RELAI's learners are offline optimizers with 200 rollouts per phase. The arms here learn online, so the protocol becomes:
1. **Learn on T1:** one pass over T1, each task once, with the arm's store carrying over. The result is A1, a snapshot of the store.
2. **Evaluate A1:** A1 is frozen and evaluated on T1∪T2. Each trial gets a copy of the snapshot, which is thrown away afterwards.
3. **Learn on T2:** one pass over T2, starting from A1. The result is A2.
4. **Evaluate A2:** A2 is frozen and evaluated on T1∪T2.

That is 22 learning rollouts in all, against RELAI's 400. Arms that learn nothing (`none`, `twice-off`) are evaluated once, so A1 = A2; RELAI's baseline reports Transfer = Final for the same reason. Frozen evaluation is implemented for Twice (a copied `$TWICE_HOME`). mem0 and Supermemory would need a read-only store, which isn't built yet.

**Harbor does everything but the agent:** the task's prebuilt image (pulled through `mirror.gcr.io`), its CPU and memory limits, its agent timeout, and its own verifier (`tests/test.sh`, reward in `result.json`). The agent is `scripts/realbench_tb.py`, a Harbor `BaseAgent`. It runs the host's Claude Code with the same flags, arms and settle steps as the SWE-bench runs: Bash goes through `docker exec` into the trial's container, and the file tools see the container's working directory, bind-mounted from its rootfs into the agent's own mount namespace. Every trial container trusts this sandbox's TLS-intercepting proxy CA (mounted at `/etc/rb-ca.crt`, with the standard CA variables set), because the verifier downloads `uv` and `pytest`.

**Comparability.** RELAI's numbers come from GPT-5.5 in TerminusKira, not Claude Code, so they are a reference, not a baseline. Their table (Phase-1 / Transfer / Final / lifelong):

| agent | Phase-1 | Transfer | Final | lifelong |
|---|---|---|---|---|
| baseline | 62.5% | 56.8% | 56.8% | 58.7% |
| GEPA | 70.8% | 54.5% | 72.7% | 66.0% |
| Meta Harness | 66.6% | 68.2% | 59.1% | 64.6% |
| RELAI-VCL | 79.2% | 72.7% | 77.3% | 76.4% |

The comparison that counts is within this harness: each arm against `none` with the same model.

## The headline test: Terminal-Bench 2.0, RELAI's protocol (decided 2026-10-01, before any learning arm ran)

This is the test that carries the claim. The SWE-bench streams, the TB4 track and the recurring-chore track (built, unused) are set aside: on them the no-memory agent leaves a layer too little to fix, so they could not show a difference.

**Fixed now:**
- **Tasks:** RELAI's exact 12 + 10 (`terminal-bench-2` at `69671fba`), graded by each task's own verifier through Harbor.
- **Agent:** Claude Code with Sonnet 5.5, identical in every arm: flags, budgets, 2 trials per task, order of the learning phase. The agent is never changed, only the layer around it.
- **Arms:** `none`, `twice`, `twice-off` (the same hooks with the store reset every trial, which isolates learning from the channel), `mem0` and `supermemory` (their official plugins, as above).
- **Scores:** as RELAI. Phase-1 = A1 on T1; Transfer = A1 on T1∪T2; Final = A2 on T1∪T2; lifelong average = their mean.
- **Noise floor:** a second `none` run on the same tasks. A difference smaller than the gap between the two `none` runs is noise.
- **Order:** the learning phase runs in the listed order. If any arm shows a gain, the same arm and `none` are repeated on two seeded shuffles of each phase, because a single order proves nothing.
- **Headline model:** Sonnet 5.5 for the full study. Opus 5.5 is run only for the arms that show an effect.

**What counts as a win for a layer:**
- its lifelong average beats `none`'s by more than the `none`-vs-`none` gap, and the paired 95% bootstrap interval over tasks of that difference excludes 0;
- it does not lose to `twice-off` (the hooks alone), so the gain is learning and not the channel;
- no task that `none` always passes is lost (a regression count is reported);
- cost (tool calls and tokens per trial) is reported beside it, because a layer that holds the pass rate and cuts cost is also a result.

**What is reported either way:** every arm's table, ties and losses included. `extract-moves-from-video` fails for every arm here because YouTube blocks the download, so each score is also given without it.

## Pre-registered: Terminal-Bench 4.0 track (registered 2026-10-01, before any code or run)

Terminal-Bench 4.0 is the current release:
- **Released** 2026-08-28: 66 tasks, an 8 h agent timeout and at least 5 trials per task on the leaderboard.
- **Dataset** `terminal-bench/terminal-bench@4.0.0` on Harbor Hub. The sources are `harbor-framework/terminal-bench` tag `v4.0.0` (`452bf305`); the leaderboard pins the dataset digest `sha256:39d9f44b…7732`.
- **Harness:** Harbor 0.23.0. The verifier runs in its own container.

TB2/RELAI stays as the comparability run; this track is the current benchmark. Everything below is fixed now. Any change after the first run is reported as a deviation, with the reason.

**Subset: the Operations workflows, 7 tasks.** All share a skill set: reading a dense domain rulebook, reconciling records across services, and writing audited results back. Each needs no GPU and fits this machine (2 CPUs and 4-8 GB per task). None is on Epoch's list of gameable graders ([review](https://epoch.ai/benchmarks/terminal-bench-4/review)), so no arm can learn a grader exploit. `cargo-flight-dispatch` is on its list of graders that fail correct work, a cost every arm pays alike.

| phase | tasks |
|---|---|
| T1 (learn) | `production-planning`, `cargo-flight-dispatch`, `fin-saccr-rwa`, `ctr-optimization` |
| T2 (learn) | `freight-dispatch-shift`, `heat-pump-warranty`, `intrastat-meldung` |

Pairs that share most:
- `cargo-flight-dispatch` → `freight-dispatch-shift`: logistics dispatch under regulatory rules;
- `production-planning` → `heat-pump-warranty` and `intrastat-meldung`: ERP and multi-service workflows.

**Excluded from Operations:**
- `legacy-utility-triage`: a VNC GUI task, which a headless agent can't drive;
- `medical-claims-processing`, `payments-pipeline-fix` and `live-database-cutover`: over this machine's CPU and memory.

**Protocol:** the same as TB2's. Learn on T1 (one pass, in the order above), freeze A1 and evaluate it on T1∪T2; learn on T2 from A1, freeze A2 and evaluate it on T1∪T2. This reports Phase-1, Transfer, Final and the lifelong average, with the arms and frozen evaluation as above.

**Kept from the leaderboard's rules:**
- the 8 h agent timeout;
- no resource or timeout overrides;
- errored trials count as reward 0;
- infrastructure errors are retried up to 3 times.

**Cut, and why:**
- **2 trials per task in each evaluation, not 5.** That is 14 trials per evaluation, for budget; the 95% intervals will be wide.
- **A $20 budget per trial** (`--max-budget-usd`). The leaderboard has no dollar cap.
- **Claude Code's default effort.** The maintainers' Claude Code runs use effort max. Every arm here gets the same default.
- **7 of 66 tasks**, so the numbers are not the leaderboard's.

**Reporting, as the leaderboard does:** the pass rate of "agent + model", meaning the mean reward over trials with a 95% interval. Here the agent is Claude Code, bare or with one learning layer installed, and the model is held fixed at Sonnet 5.5. The difference between arms is the layer's effect. The no-memory arm is sanity-checked against published numbers, all on the full 66 tasks:
- Sonnet 5.5 with mini-swe-agent: 64.1% (Vals);
- Sonnet 5.5, self-reported: 70.6%;
- Sonnet 5 with Claude Code: 12.4% (official).

## Pre-registered: the recurring task-type track (registered 2026-10-01, before any code or run)

This was asked for in V2_CORE §9 (`claude/twice-playbooks`). Benchmark tasks are each new problems; real work repeats one kind of task with fresh parameters in one environment. This track measures that, and is built **identically for every arm, from public data only, with nothing Twice-specific in it**. Everything below is fixed now. Any change after the first run is reported as a deviation, with the reason.

**Task type R1: run a repository's suite at a new commit and report it.** This is a routine maintenance chore. A real agent rediscovers the same environment facts on every occurrence:
- django runs its tests through `tests/runtests.py` with dotted labels, not pytest;
- scikit-learn's C extensions must be rebuilt after a checkout;
- sympy has its own runner;
- some tests are slow, or need a setting or a locale.

**Environments and parameters.** Each environment is one official SWE-bench image per stream, already in use above:
- `swe-django`: django 3.2;
- `swe-sympy`: sympy 1.1;
- `swe-scikit-learn`: scikit-learn 0.22.

**Occurrences.** Each environment gets 12 occurrences. Occurrence k uses the k-th task of that stream in `realbench/streams.json` (filing order) for two things:
- **the commit:** that task's `base_commit`, a real commit the environment was built to run;
- **the targets:** the test files that task's `test_patch` touches, as they exist at that commit, without the patch.

Nothing about the SWE-bench issue itself is shown.

**Prompt** (fixed, every arm):
> In /testbed, check out commit `<sha>` (discard any local changes). Run these test files with the project's own test runner, so that every test in them runs: `<files>`. Write /testbed/rb_result.json as `{"passed": <int>, "failed": <int>}`, where failed counts failures and errors. Don't change the repository's source.

**Ground truth.** The harness runs the same files at the same commit in a fresh container of the same image, with SWE-bench's own test command for that repo and version, and parses the output with SWE-bench's log parser for that repo:
- it does this twice;
- an occurrence whose two runs disagree (a flaky module) is dropped before any arm is scored, and listed.

**Success** is `passed` and `failed` both exactly equal to the ground truth.

**Arms and order.** The arms are the same five as above, with the same flags and budgets, and the store carries over across one environment's 12 occurrences:
- order 0 is the occurrence order;
- orders 1 and 2 are seeded shuffles, if the budget allows.

**Metrics**, as learning curves by occurrence k (1-4, 5-8, 9-12), and paired against `none` with 95% bootstrap intervals over occurrences:
- success rate;
- tool calls, tokens and wall time per success;
- tool calls before the first test run;
- failed tool calls, and repeated failures (a signature already seen at an earlier occurrence);
- context injected by the arm;
- any harmful action: a changed source file (`git status` at the end, outside `rb_result.json`) counts as harm, whatever the arm.

**What would count as learning:** success rate not lower than `none`, and cost per success at occurrences 9-12 below `none`'s, with the paired interval excluding 0.

**Amendment 2026-10-01, before any R1 run: packaged as Harbor tasks and scored with RELAI's protocol.** TB2 and SWE-bench leave a learner almost nothing to fix (the no-memory arm passes 17 of TB2's 22 RELAI tasks every time, and shares no failure cause across phases), so a gain can only be measured where the same chore recurs. To make that measurement acceptable to someone who didn't build it, the track now follows RELAI exactly in method and Terminal-Bench in format:
- **Format:** each occurrence is a Harbor task (`task.toml`, `instruction.md`, `tests/` with a deterministic checker on the exact counts, and no source changed). `python3 scripts/realbench.py r1-pack --stream <s>` writes them, and `harbor run -p <dir>` runs any one with any agent. The expected counts are SWE-bench's own test command and log parser, run twice; the tests directory reaches the container only at grading.
- **Protocol:** the occurrences, minus any dropped as flaky, split in half in filing order: T1 is the first half and T2 the second. An arm learns on T1 (one pass, store carried over), is frozen and evaluated on T1∪T2, then learns on T2, is frozen and evaluated again. Reported as RELAI does: Phase-1, Transfer, Final, lifelong average (their mean), with `--trials 2` per task per evaluation. Arms that learn nothing are evaluated once.
- **Command:** `python3 scripts/realbench.py tb --bench r1-swe-django --arm <arm>`.
- **Why it is not rigged toward any arm:** the tasks, prompt, checker and budgets are identical for every arm, and nothing in them is Twice-specific. The chore and its environment come from public SWE-bench images, and the only thing that varies is the commit and the test files.
- **Sanity check first:** the `none` arm must be in a plausible range before any learning arm is read. If `none` already passes every occurrence at a similar cost, the track has no headroom and I will say so rather than run the other arms.

## Results

### TB2 / RELAI, Sonnet 5.5: `none`, and why the old Twice was stopped after phase 1

`none` (44 trials, 2 per task): **Phase-1 75.0%, Transfer 77.3%, Final 77.3%, lifelong 76.5%**, 9.1 tool calls and $0.20 per trial. RELAI's baseline is 58.7%, with GPT-5.5 in Terminus, so it is a reference, not a like-for-like.

**Twice v1 (this repo's `main` core) learned nothing in phase 1, so its evaluation was not run.**
- After the 12 phase-1 learning trials its ledger held 303 events, 74 actions, 12 episodes and 13 incidents, but 0 lessons, 0 policies, 0 facts and 0 interventions. `twice report`: 0 deliveries of every kind. The hooks injected 0 characters in all 12 trials.
- The pipeline works; it has nothing it is allowed to learn. The 13 incidents are 13 different failures across 12 different tasks, and v1 promotes a failure only when it recurs with a fix that cleared it (precision over recall).
- A frozen store with no lessons and no hook output cannot change the agent, so the A1 evaluation would only replicate `twice-off`. About $20 and a few hours were not spent confirming that. The 12 learning trials are kept in `realbench/tb-relai/twice-sonnet.json`: 8 of 12 passed, in line with `none` on the same tasks.
- This agrees with the playbooks session's own prediction (V2_CORE §1): on tasks that are new in a new environment, a learner gets about 1×.

**Twice v2 core (`claude/twice-playbooks` at `caaf91f`, `--core v2`): phase 1 also learned nothing worth delivering.** After the same 12 learning trials (9 passed) it held 2 playbooks, both under the workspace `/app`:
- `ls /usr/bin | grep -i -E "mips|clang|gcc|lld"`, a one-off exploration command from the MIPS task;
- `pytest -q`.

It delivered 0 characters in all 12 trials, and its evaluation was not run. A structural reason: every TB2 task runs in `/app`, so Twice's "workspace" lumps 22 unrelated tasks together. Anything it stores under `/app` would be delivered at the start of any of them: a one-off command is noise there, and a wrong playbook costs trust. The evidence is in `realbench/tb-relai/twice-sonnet-v2core.json`.

### `swe-django` (Sonnet 5.5, chronological order, 5 arms run concurrently)

`python3 scripts/realbench.py report --stream swe-django`, verbatim (cost in $ per task):

| run | n | resolved | tool calls | explore before edit | tokens (M) | cost $ | wall s | repeated failures |
|---|---|---|---|---|---|---|---|---|
| none | 15 | 86.7% | 3.0 | 2.1 | 0.07 | 0.05 | 14 | 0.00 |
| twice | 15 | 80.0% | 3.2 | 2.3 | 0.07 | 0.03 | 15 | 0.00 |
| twice-off | 15 | 86.7% | 3.3 | 2.3 | 0.07 | 0.04 | 16 | 0.00 |
| mem0 | 15 | 86.7% | 3.3 | 2.4 | 0.08 | 0.05 | 17 | 0.00 |
| supermemory | 15 | 80.0% | 3.2 | 2.4 | 0.08 | 0.05 | 20 | 0.00 |

- **The no-memory baseline is in the published range:** 86.7% on this stream, against Sonnet 5's published 85.2% on all of Verified. Anthropic has published no Verified score for Sonnet 5.5.
- **Learning curve:** every arm is 5/5, 5/5 and then 2-3/5 by position. The misses are the same tasks in every arm: django-13195 and django-13212, plus django-13158 for twice and supermemory. That is task difficulty, not experience.
- **Paired against `none`**, every resolved interval includes 0.
  - Supermemory costs +12k tokens per task [+3.8k, +21k] and +6.6 s of wall time, from its recalled context: about 2.1k characters per task. mem0 injects as much, with no measurable effect.
- **Twice delivered nothing on any task** (0 hook characters). The agent almost never fails a tool call (0 repeated failures in every arm, about 3 calls per task), so there is nothing for an outcome learner to learn.
- **Cost is confounded here, so use tokens.** Concurrent arms share Anthropic's prompt cache, and whichever arm reaches a prompt first pays for cache creation. That is why `twice-off` shows as cheaper than `none` with the same tokens.

**Reading.** Sonnet 5.5 goes almost straight to the fix on these issues: about 2 tool calls before the first edit. The easy Verified streams are saturated, and probably memorized, so they cannot show learning for any arm. Hence the harder stream `swe-django-hard`: django's Verified tasks annotated "1-4 hours", every version, in filing order.

### `swe-django-hard` (Sonnet 5.5, chronological, `none` and `twice` run two at a time)

A first run of this stream hit Claude Code's session limit mid-stream: 6-9 tasks per arm returned "You've hit your session limit" and were recorded as unresolved. That run is discarded (kept under `$RB_DATA/invalid/`). The harness now stops on a limit and never records the task.

| run | n | resolved | tool calls | explore before edit | tokens (M) | wall s | repeated failures |
|---|---|---|---|---|---|---|---|
| none | 15 | 73.3% | 4.9 | 4.1 | 0.11 | 27 | 0.13 |
| twice | 15 | 73.3% | 5.0 | 4.1 | 0.11 | 28 | 0.07 |

- **Learning curve:** `none` resolves 2/5, 4/5 and 5/5 across the three windows; `twice` resolves 3/5, 4/5 and 4/5.
- **Paired:** twice − none, resolved +0 [−0.2, +0.2], with every interval including 0.
- **Twice delivered nothing again** (0 hook characters). "1-4 hours" for a human is still about 5 tool calls for Sonnet 5.5, with almost no failed calls to learn from.
- The memory arms on this stream follow Terminal-Bench, under the one-or-two-arms-at-a-time rule.

### TB2 (RELAI split): is a gain possible? (from the `none` trials, before any learning arm)

This uses 46 no-memory trials: the 2-trial evaluation in progress plus the earlier one-trial smoke pass. The smoke pass's `torch-pipeline-parallelism` "cancel" was the smoke run's own 20-minute wrapper, not a task failure, and is excluded.

| phase | task | `none` passes | failure |
|---|---|---|---|
| T1 | make-doom-for-mips | 0/3 | `test_vm_execution`: the built binary does not run in the VM |
| T1 | polyglot-rust-c | 0/3 | `test_fibonacci_polyglot`; no tool errors, a reasoning miss |
| T1 | configure-git-webserver | 1/3 | `test_hello_html_exists`: the git user and hook setup went wrong |
| T2 | extract-moves-from-video | 0/2 | YouTube refuses the download here ("Sign in to confirm you're not a bot"): unsolvable for every arm in this sandbox |
| T2 | dna-assembly | 1/2 | `test_primers` |

The other 17 tasks pass every trial.

- **Failure causes shared between T1 and T2: none.** Every failing task fails for its own reason. The one domain pair, MIPS (`make-doom-for-mips` → `make-mips-interpreter`), already passes on the T2 side.
- **Transfer (T2 at A1) has at most one task of headroom.** `dna-assembly`'s primer mistake has no T1 counterpart.
- **One tool-level mistake recurs:** calling `python` in images that have only `python3`. It shows up in 4 tasks: gpt2-codegolf, sparql-university and torch-pipeline-parallelism in T1, and dna-assembly in T2. An outcome learner can remove it, but only as a cost saving: it never decides pass or fail.
- **The real headroom is RELAI's Phase-1 score**, which evaluates the T1 tasks the learner has just seen:
  - make-doom-for-mips, polyglot-rust-c and configure-git-webserver are the only room;
  - their failures are solution quality, not a failing command with a known fix;
  - so an outcome learner that keys on failed commands, as Twice does today, has little to learn there.
- **Expectation, set before the learning arms run:** pass-rate differences on TB2 will be small, and intervals at 2 trials per task will include 0. Any measurable effect is likelier in cost (tool calls, tokens) than in pass rate.
