# Security policy

Twice reads agent transcripts, which can contain source code, credentials and private conversations, and it will install hooks that run on every agent tool call. We take both seriously.

## Reporting a vulnerability

Please **do not open a public issue**. Report privately through GitHub: **Security → Report a vulnerability** on this repository. Include steps to reproduce and the versions involved.

You'll get an acknowledgement within 72 hours. We'll keep you updated and credit you in the fix unless you prefer otherwise.

## Scope

In scope, for example:

- transcript content leaking anywhere (output, files, network)
- `--share` output exposing data it claims to mask
- a hook that can be made to block, rewrite or run something the user didn't approve
- lessons that can be created from untrusted content (web pages, files the agent read)

## Supported versions

Twice is pre-alpha; only the latest `main` is supported.
