# Codex actor readiness on this Mac

Checked 2026-10-01 using the OpenAI Docs skill and the actual installed CLI.
**No Codex generation, task trial or cross-agent transfer ran.** Authentication
status is a local readiness observation, not proof of access to a particular model.

`codex` is absent from the shell PATH, but the desktop bundle contains
`/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex`. Its `--version`
reports `codex-cli 0.159.2`. `login status` exits zero and identifies ChatGPT
authentication. Raw authentication output was suppressed; no credentials were read,
printed, copied into containers or exported as API keys. The CLI emits a warning
that it cannot create PATH aliases inside the application sandbox. No aliases were
created or installation attempted.

The actual `exec --help` exposes `--json`, `--output-schema`, `--ephemeral`,
`--ignore-user-config`, `--sandbox read-only`, `--cd` and `--skip-git-repo-check`.
The installed feature inventory includes shell, apps, plugins, hooks, multi-agent,
goals, browser/computer use and memory flags. These observations identify controls
to test; they do not prove every capability has been disabled in an actor process.

Official documentation distinguishes ChatGPT subscription authentication from
usage-billed API-key authentication. Noninteractive execution reuses saved CLI
authentication, can emit JSONL events and supports a final-response JSON schema.
`--ignore-user-config` suppresses the user config while retaining authentication.
[Authentication](https://learn.chatgpt.com/docs/auth),
[Noninteractive execution](https://learn.chatgpt.com/docs/non-interactive-mode)

For a controlled local structured actor, independently test a fresh empty workspace,
explicit model/configuration, ephemeral sessions, schema-constrained final responses,
disabled unrelated capabilities and absence of tool executions. Do not substitute a
model catalog or successful login for a completed inference turn. Keep CLI usage
events and errors; aggregate turn usage does not prove one underlying HTTP send,
especially when the client retries internally. A timeout with no complete usage
must retain unknown consumption. Subscription use is not a Google-cloud invoice or
a verified marginal dollar price. Do not price these calls as free API requests.

The [feature configuration documentation](https://learn.chatgpt.com/docs/config-file/config-basic)
describes invocation/config controls. A future adapter must verify their effect
against this exact installed binary and archive all settings. `--ignore-user-config`
alone does not prove no managed settings, skill discovery or other context remains.
Never reassign `CODEX_HOME`, copy `auth.json` into a public task image, or expose an
authenticated process to untrusted benchmark code as a shortcut.

SkillLearnBench's pinned native Codex container consumes `OPENAI_API_KEY`; it does
not directly use this desktop subscription authentication. Its actor-facing verifier
mount also needs isolation. See [SKILLLEARN_READINESS.md](SKILLLEARN_READINESS.md).
A host Codex process with explicitly mediated container tools would be a separately
registered actor/harness extension, with the unchanged native grader and measured
tool/usage costs. It must not be called the unchanged native Codex baseline.

Useful future tests are held-out procedure execution by a second actor from a frozen
Gemini-acquired learner, and within-Codex no-memory/notes/Twice comparisons. Compare
learning arms within the same model/harness; changing the actor is not itself a
learning gain. Record requested model, actual returned model/version where available,
source hashes, all inherited context, completed turns, token/cache/reasoning fields,
tool invocations, failures and the limits of dollar accounting before any result.
