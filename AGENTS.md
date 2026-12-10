# AGENTS.md

`reins` is a zero-dependency, evidence-driven harness engineering CLI for coding agents (`doctor`, `traces`, `recall`, `mcp`, `init`).

## Product Split

- [CLI engine](cli/reins/src/index.ts) (`cli/reins`) is the single source of truth for instruction checks, mechanical enforcement checks, trace mining, and deterministic JSON output.
- [Agent skill](skill/Reins/SKILL.md) (`skill/Reins`) teaches coding agents when to invoke Reins commands and how to act on the JSON output. Never duplicate detection or ranking logic inside the skill.

## Verified Commands

- Install dev types: `cd cli/reins && bun install`
- Tests: `cd cli/reins && bun test`
- Typecheck: `cd cli/reins && bunx tsc --noEmit`
- Lint: `bun run lint`
- Static self-check: `cd cli/reins && bun src/index.ts doctor ../.. --no-traces`

## Architecture & Invariants

- Zero external runtime dependencies — Node/Bun stdlib only (`node:fs`, `node:path`, `node:crypto`, `node:os`, `node:readline`).
- Keep command routing in [index.ts](cli/reins/src/index.ts) and reusable logic in `cli/reins/src/lib/` (`checks/`, `traces/`, `commands/`).
- All CLI commands output deterministic JSON by default (`traces --format markdown` and `--as-skill` are opt-in).
- Always redact home paths (`~`) and recognizable API/GitHub/Slack/Bearer tokens from trace snippets before writing cache or output.
- Resolve all PR review conversations before merging.
