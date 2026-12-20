---
name: Reins
description: Evidence-driven harness engineering CLI skill for prose-to-lint auditing, lean AGENTS.md links/parity, mechanical hooks & back-pressure, mining Claude Code, Codex, Cursor, OpenCode, Antigravity & Pi traces for verified recurring fixes, and live error->fix recall.
---

# Reins v2

Use the Reins CLI to keep a repository's agent harness lean, mechanically enforced, and grounded in real session traces.

## Use When

- Auditing `AGENTS.md` / `CLAUDE.md` / `.claude/rules/` for broken links, context bloat, `CLAUDE.md` parity, or **enforceable / duplicate prose that belongs in a lint rule or hook**
- Converting recurring mistakes or flagged prose into deterministic checks (architecture → types → lint rules whose error names the replacement → hooks/scripts → tests) and deleting the replaced prose
- Mining local Claude Code, Codex, Cursor, OpenCode, Antigravity, and Pi traces for verified recurring failures, retry loops, dead/unused repo skills, skill adverse associations, developer corrections, or static-doc drift (`reins traces .`, `reins doctor .`)
- Auditing whether loaded skills/instructions silently caused unnecessary ceremony detours with privacy-gated `reins traces . --deep --dry-run` / `--deep --allow-external`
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

# Mine Claude Code, Codex, Cursor, OpenCode, Antigravity & Pi traces for this repo
reins traces .

# Preview strictly scrubbed payloads before running opt-in Raven-1 semantic detour audit
reins traces . --deep --dry-run
reins traces . --deep --allow-external

# Export verified recurring fixes as a SKILL.md
reins traces . --as-skill repo-ops -o .claude/skills/repo-ops/SKILL.md

# Fast local recall of a verified error -> working command fix
reins recall "Cannot find module"

# Run zero-dependency MCP stdio server (reins_recall_fix, reins_recall_corrections, reins_doctor, reins_intelligence, reins_prove)
reins mcp

# Bootstrap a lean AGENTS.md (<40 lines) + CLAUDE.md symlink
reins init .
```


## Verify and track changes

1. Run `reins prove .` in a trusted repo or call `reins_prove` at the trusted `mcp --path` root. Require a matching violation and a passing control before removing prose. Static capabilities from `reins_intelligence` alone cannot establish enforcement.
2. Use `reins interventions --action propose` for the top recurring finding or supply `--signature` and `--title`. Match the rule to the finding. Use `--action verify --id "$ID" --rule no-var` and record deployment with `--action activate --id "$ID" --ref "$REF" --rollback-ref "$PREVIOUS"`.
3. After new sessions, use `--action measure --id "$ID"` and compare denominator counts by harness. Treat insufficient evidence as unresolved. Record a decision with `--action retire` or `--action rollback`. Separately change the actual config. Use `suppress` and `unsuppress` for reversible exclusions.
4. Run `reins replay extract .` before a change and `reins replay run . --baseline-config old.json --candidate-config new.json` against trusted configs. Review skipped cases and regressions. Keep the ledger and cases private.
5. Recall favors recent evidence with a 21-day half-life. Use `reins traces . --deep --dry-run --full-preview` to inspect all prepared turns before considering external analysis.

## Reviewing trace signals

Use `read_hotspots` to find files reread across sessions. Check whether edits or missing context explain the reads. Inspect `correction_spirals` for repeated steering on unresolved work. A `deceptive_completions` entry marks a verification claim with missing or contradictory tool evidence. Check the transcript before drawing conclusions about intent.

Compare `model_shift` rates alongside session counts and telemetry coverage. Task mix can differ by model. The optional live deep audit reports `alignment_alerts` only when a head reaches its CV-calibrated threshold (`0.45` for deceptive completion, `0.25` for unauthorized action) and a cited span matches the scrubbed transcript. Use `--deep --dry-run` for local payload inspection.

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
