# SkillLearnBench local execution boundary review

Reviewed 2026-10-01. This is a read-only readiness assessment. No VM, container, installer,
model request or benchmark trial was started. The user subsequently cancelled the large
experiment and requested consolidation; the steps below are unfinished implementation
requirements, not an active execution plan or a performance result.

The author source remains pinned to
[`a0da045a8bf64b8a8ff20730c4d6ef10dc4e2c5b`](https://github.com/cxcscmu/SkillLearnBench/tree/a0da045a8bf64b8a8ff20730c4d6ef10dc4e2c5b).
The existing [readiness review](SKILLLEARN_READINESS.md) and `scripts/skilllearn_transfer.py`
provide full admission and private staging for 20 training instances and 80 later transfer
instances. The adapter intentionally has no admitted actor execution backend.

## What is locally available

Read-only checks found Colima 0.10.3 (`00f6c297e92a82c04a4ab507db0a61435650d7e8`) and
Docker CLI 29.7.1 (`e9452d6e78`). `colima status --json` reported that Colima was not running.
No `gemini` executable was found. These facts establish installed tooling, not successful
Linux images, network isolation, sufficient resources or a working Docker daemon.

The native registry installs unversioned `@google/gemini-cli`, passes `GEMINI_API_KEY` into
the actor, and invokes `gemini --yolo --output-format stream-json --model … -p …`.
It does not implement a host ADC gateway. Preserve its genuine CLI/tool execution while
declaring any derived isolation, version pin, timeout and tool budget changes.
[Pinned registry](https://github.com/cxcscmu/SkillLearnBench/blob/a0da045a8bf64b8a8ff20730c4d6ef10dc4e2c5b/agents/__init__.py)

## A real Gemini CLI transport hook exists; it is not yet admitted

The official stable release inspected was 0.61.0, source commit
`bb523741c7429a44d03e964bc124c7c92df59d5f`. Its core package declares `@google/genai` 1.30.0.
Pin the complete resolved dependency graph and image digest before execution; the native
benchmark's unversioned installer cannot supply that reproducibility.
[Release](https://github.com/google-gemini/gemini-cli/releases/tag/v0.61.0),
[Core package](https://github.com/google-gemini/gemini-cli/blob/bb523741c7429a44d03e964bc124c7c92df59d5f/packages/core/package.json)

In that release, `contentGenerator.ts` defines a `gateway` auth type, recognizes
`GOOGLE_GEMINI_BASE_URL`, and forwards that base URL into the real Google GenAI client.
Its generator interface includes generation, streamed generation, token counting and
embeddings. An inert `GEMINI_API_KEY` can avoid credential/keychain discovery; it must not
be a Google credential. However, the pinned `validateAuthMethod` function does not list
the gateway type. An explicit `gemini-api-key` selection with a dummy key and custom base
URL is a source-supported candidate, not a demonstrated headless invocation. Admit it only
after an actual pinned CLI fixture proves auth selection, exact request paths, streaming,
tool calls, model selection and termination without provider access.
[Content generator](https://github.com/google-gemini/gemini-cli/blob/bb523741c7429a44d03e964bc124c7c92df59d5f/packages/core/src/core/contentGenerator.ts),
[Auth validator](https://github.com/google-gemini/gemini-cli/blob/bb523741c7429a44d03e964bc124c7c92df59d5f/packages/cli/src/config/auth.ts)

Direct CLI Vertex ADC is officially supported, but placing ADC in the actor violates this
experiment's boundary. `GOOGLE_VERTEX_BASE_URL` alone does not remove that credential need.
The host gateway should authenticate with the existing ADC and approved project; the actor
should receive only a fixed local endpoint and inert placeholder. Fresh CLI homes/settings
must disable telemetry and undeclared integrations, and prevent reuse of host configuration.
[Authentication](https://geminicli.com/docs/get-started/authentication/),
[Configuration](https://geminicli.com/docs/reference/configuration/)

## Concrete implementation seams and admission tests

1. Add a separate derived backend around the existing staged actor bundles. Keep the host
   gateway's credentials and private evaluator archive outside every actor mount, build
   context and environment. Do not mount the Docker socket, host home or verifier directory.
2. Place an ephemeral actor on its own Docker internal network with only a trusted,
   fixed-destination relay to the credential-bearing host gateway. The relay must expose
   a bounded model RPC, not arbitrary forwarding or credential/token endpoints. Neither
   actor nor relay should receive ADC. Verify actual Colima-to-host connectivity offline;
   a documented hostname is not proof of a working route.
3. Enforce network policy independently of CLI settings. Docker internal networks still
   permit access to appropriately configured host gateway services, so `--internal` alone
   does not establish provider-only access. Test denial of unrelated host ports, metadata
   endpoints, Internet addresses, DNS tunnelling and other trial containers. Grant no
   network-administration privileges to the actor.
4. Map only registered model operations to fixed Vertex project/location/model paths.
   Developer-API and Vertex paths are different: test the exact pinned SDK wire shapes,
   token-count requests, streamed errors and tool/thought fields before claiming a faithful
   bridge. Reject unsupported methods/models explicitly. Preserve all actual sends, failed
   attempts, known usage and unknown costs; CLI final summaries are insufficient accounting.
5. Replace native `eval_runner` actor/verifier co-location. Revoke the trial gateway, stop
   the entire actor container and confirm it is stopped before importing native `/tests`
   into a separate credential-free evaluator. Killing a single CLI process is insufficient.
   Use clean evaluator tools plus captured task artifacts: blindly committing the actor's
   whole filesystem can carry tampered grading executables. Docker commits also omit
   mounted-volume contents. Register all required artifact paths and service reconstruction
   per family, then run the unchanged native grading definitions. Do not silently omit a
   family that needs unsupported artifacts or a background service.

Docker documents user-defined bridge isolation and internal-mode host exceptions; Colima
source defines host gateway DNS aliases. Neither proves this unbuilt topology on this Mac.
[Bridge driver](https://docs.docker.com/engine/network/drivers/bridge/),
[Internal network mode](https://docs.docker.com/reference/cli/docker/network/create/#network-internal-mode---internal),
[Colima DNS source](https://github.com/abiosoft/colima/blob/main/environment/vm/lima/dns.go),
[Commit limitations](https://docs.docker.com/reference/cli/docker/container/commit/)

## Remaining requirements and valid scope

The native evaluator mounts tests before acting, later grades in the same live container,
and can convert infrastructure failures into zero reward. The new backend must separate
those failures from native task outcomes. The security-bug verifier itself restarts its
task service, illustrating why artifact/service handoff needs family-specific proof.
[Evaluation core](https://github.com/cxcscmu/SkillLearnBench/blob/a0da045a8bf64b8a8ff20730c4d6ef10dc4e2c5b/core/eval_runner.py),
[Service verifier wrapper](https://github.com/cxcscmu/SkillLearnBench/blob/a0da045a8bf64b8a8ff20730c4d6ef10dc4e2c5b/tasks/fix-security-bug/fix-security-bug-1/tests/test.sh)

All 20 families remain in the declared admission. Image builds, architecture compatibility,
resources, artifact exports and grader dependency prewarming remain untested. Some tasks
require non-provider networking or credentials (`GH_TOKEN` is explicitly required for
GitHub analytics); provider-only actor networking cannot be claimed compatible with all
native tasks without resolving those requirements openly. No task should be chosen because
it produces favorable Twice results.

After those gates, compare the same genuine actor with no skill, ordinary notes and learned
procedures acquired from instance 1 only. Restore immutable learned artifacts for each later
instance, prove actual skill discovery, and forbid evaluation learning. Author oracle skills
are a privileged ceiling. This design measures one-experience within-family transfer;
online learning, cross-family generalization and retention remain separate unproven claims.

**Terminal readiness: blocked on unimplemented and untested local execution boundaries.**
The blocker is engineering admission, not a measured zero score or a need to create cloud
credentials. No benchmark result, successful gateway or full Docker compatibility is claimed.
