# Research: Phase 1 study

The study the architecture redesign rests on. Read in this order:

1. [AUDIT.md](AUDIT.md): what Twice actually does today, subsystem by subsystem, with evidence.
2. [COMPARISON.md](COMPARISON.md): Supermemory, Mem0 and RELAI from their real code, at pinned commits.
3. [LIMITS.md](LIMITS.md): the fundamental limits of each approach, Twice included.
4. [LEARNING_DEFINITION.md](LEARNING_DEFINITION.md): genuine agent learning as ten measurable properties, with fair measurement and pass bars.
5. [ARCHITECTURE_V2.md](ARCHITECTURE_V2.md): the proposed architecture, each part tagged with the hypothesis it tests.
6. [HYPOTHESES.md](HYPOTHESES.md): ranked, falsifiable changes for Phase 3.
7. [BENCHMARKS.md](BENCHMARKS.md): industry memory and agent-learning benchmarks, what vendors report, and which to run first.

No `src/` or `test/` changes were made. No benchmark was re-run; every number is quoted from a committed BENCHMARK.md table (both `claude/twice-study` and `claude/twice-any-agent`).

Later: [PHASE3_RESEARCH.md](PHASE3_RESEARCH.md) (published learners, the lab's ceiling) and [V2_CORE.md](V2_CORE.md) (the verified-playbook learning core: design, new ideas, where 3-10× can and can't come from).
