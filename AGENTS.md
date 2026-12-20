# AGENTS.md

`reins` is an evidence-driven harness engineering CLI for coding agents (`doctor`, `traces`, `report`, `fix`, `recall`, `prove`, `propose`, `interventions`, `replay`, `mcp`, `init`).

## Product Split

- [CLI engine](cli/reins/src/index.ts) (`cli/reins`) is the single source of truth for instruction checks, mechanical enforcement checks, trace mining, and deterministic JSON output.
- [Agent skill](skill/Reins/SKILL.md) (`skill/Reins`) teaches coding agents when to invoke Reins commands and how to act on the JSON output. Never duplicate detection or ranking logic inside the skill.

## Verified Commands

- Install dependencies: `bun install && (cd cli/reins && bun install)`
- Tests: `cd cli/reins && bun test`
- Typecheck: `cd cli/reins && bun run typecheck`
- Lint: `bun run lint`
- Static self-check: `cd cli/reins && bun src/index.ts doctor ../.. --no-traces`

- Rule proof: `cd cli/reins && bun src/index.ts prove ../..` or use `reins_prove` with a trusted MCP root.
- Track findings with `reins interventions --action list`. Keep private ledgers and case files out of version control.
- Use `reins replay extract .` then `reins replay run .` to check regressions. Preview scrubbed turns locally with `reins traces . --deep --dry-run --full-preview`.
- Preview `reins propose .` offline. Keep Recurva holdouts sealed. Local CLI drafting needs no Reins API key and requires both `--execute --confirm-send`. Review the preservation guard and separately check the three-arm gate (current, candidate, no instructions) before promotion.
- Check `reins interventions --action measure --id "$ID"` for significance, confounding and clean-window statistics. Inspect the p-value and attribution warning in `reins report` before crediting any change.

## Architecture & Invariants

- Bundle Effect 4 and `@effect/platform-node` for native Node.js and Bun execution. Use the Cloudflare Oxlint preset for linting.
- Keep command routing in [index.ts](cli/reins/src/index.ts) and reusable logic in `cli/reins/src/lib/` (`checks/`, `traces/`, `commands/`).
- All CLI commands output deterministic JSON by default (`traces --format markdown` and `--as-skill` are opt-in).
- Always redact home paths (`~`) and recognizable API/GitHub/Slack/Bearer tokens from trace snippets before writing cache or output.
- Resolve all PR review conversations before merging.
