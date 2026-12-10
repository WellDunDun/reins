---
name: Reins
description: Evidence-driven harness engineering CLI skill for checking lean AGENTS.md links/parity, mechanical hooks & back-pressure, mining Claude Code & Codex traces for verified recurring fixes, and live error->fix recall.
---

# Reins v2

Use the Reins CLI to keep a repository's agent harness lean, mechanically enforced, and grounded in real session traces.

## Use When

- Checking a repo's `AGENTS.md` hygiene (broken local links, context bloat, `CLAUDE.md` parity) and mechanical enforcement (linters, hooks, fast test/typecheck back-pressure, CI)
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
# Full harness check: instructions + mechanical hooks/back-pressure + local trace evidence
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

## Graduation Priority (Never Bloat `AGENTS.md`)

When `reins doctor` or `reins traces` surfaces a `verified` recurring failure (≥2 independent sessions):

1. **`hook-or-script` (Preferred):** Fix the script, lint rule, or Claude/git hook so the failure cannot recur.
2. **`agents-md` (Second):** Add a single concise invariant line to `AGENTS.md` only for non-obvious repo facts.
3. **`local-recall` (Keep out of `AGENTS.md`):** Leave machine/network/transport quirks (e.g. `git -c http.postBuffer=...`) in local recall (`reins recall` / `reins mcp`).

## Workflow Routing

| Trigger | Workflow | File |
| :--- | :--- | :--- |
| doctor, check harness, audit links, hooks | Doctor | `Workflows/Doctor.md` |
| traces, harvest, doc drift, recurring failures, export skill | Traces | `Workflows/Traces.md` |
| recall, have we seen this error before, fix lookup | Recall | `Workflows/Recall.md` |
