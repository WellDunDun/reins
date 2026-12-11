---
name: Reins
description: Evidence-driven harness engineering CLI skill for prose-to-lint auditing, lean AGENTS.md links/parity, mechanical hooks & back-pressure, mining Claude Code & Codex traces for verified recurring fixes, and live error->fix recall.
---

# Reins v2

Use the Reins CLI to keep a repository's agent harness lean, mechanically enforced, and grounded in real session traces.

## Use When

- Auditing `AGENTS.md` / `CLAUDE.md` / `.claude/rules/` for broken links, context bloat, `CLAUDE.md` parity, or **enforceable / duplicate prose that belongs in a lint rule or hook**
- Converting recurring mistakes or flagged prose into deterministic checks (architecture → types → lint rules whose error names the replacement → hooks/scripts → tests) and deleting the replaced prose
- Mining local Claude Code and Codex traces for verified recurring failures, developer corrections, or static-doc drift (`reins traces .`, `reins doctor .`)
- Looking up a previously solved recurring error before burning turns guessing (`reins recall "<error>"`)
- Bootstrapping a minimal `AGENTS.md` + `CLAUDE.md` symlink (`reins init .`)

## Command Execution Policy

1. If working inside the Reins repository itself:
   `cd cli/reins && bun src/index.ts <command> ...`
2. Otherwise:
   `npx reins-cli@latest <command> ...`

All commands output deterministic JSON by default. **Always parse JSON output** instead of matching prose.

## Core Commands

```bash
# Full harness check: lean AGENTS.md + prose-to-lint audit + hooks/back-pressure + local trace evidence
reins doctor .

# Static CI check (skips local traces)
reins doctor . --no-traces

# Mine Claude Code & Codex traces for this repo (rolls up worktrees automatically)
reins traces .

# Export verified recurring fixes as a SKILL.md
reins traces . --as-skill repo-ops -o .claude/skills/repo-ops/SKILL.md

# Fast local recall of a verified error -> working command fix
reins recall "Cannot find module"

# Run zero-dependency MCP stdio server (reins_recall_fix, reins_recall_corrections, reins_doctor)
reins mcp

# Bootstrap a lean AGENTS.md (<40 lines) + CLAUDE.md symlink
reins init .
```

## Structural Enforcement Ladder (Never Leave Duplicate Prose)

When `reins doctor` flags enforceable/duplicate prose or `reins traces` surfaces a `verified` recurring failure (≥2 independent sessions):

1. **Architecture / Types / Lint rule (`lint-or-type`, Preferred):** Make the mistake impossible or add a lint rule whose error message names the replacement. Prove it fails on a real violation, then **delete the replaced prose**.
2. **Hook or Script (`hook-or-script`):** Enforce repeatable build/codegen/verification prerequisites in the check script or a `PreToolUse`/`PostToolUse`/git hook, then delete any duplicate prose.
3. **`AGENTS.md` (`agents-md`):** Keep only irreducible judgment calls as a concise line. Drop the rule once structurally enforced.
4. **Live Recall (`local-recall`):** Keep machine/network/transport quirks (e.g. `git -c http.postBuffer=...`) out of `AGENTS.md` entirely and serve them via `reins recall` / `reins mcp`.

## Workflow Routing

| Trigger | Workflow | File |
| :--- | :--- | :--- |
| doctor, check harness, audit links, prose audit, hooks | Doctor | `Workflows/Doctor.md` |
| enforce, convert prose to lint, fix recurring mistake, delete dead prose | Enforce | `Workflows/Enforce.md` |
| traces, harvest, doc drift, recurring failures, export skill | Traces | `Workflows/Traces.md` |
| recall, have we seen this error before, fix lookup | Recall | `Workflows/Recall.md` |
