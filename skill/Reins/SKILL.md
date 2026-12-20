---
name: Reins
description: Closed-loop harness engineering CLI & MCP skill — prose-to-lint auditing, executable rule proofs (reins prove), 6-harness trace mining (Claude Code, Codex, Cursor, OpenCode, Antigravity, Pi), versioned interventions with denominator adherence, scrubbed failure replay, and live error->fix recall.
---

# Reins

Use the Reins CLI (or MCP server) to turn recurring coding-agent failures across **Claude Code, Codex, Cursor, OpenCode, Antigravity, and Pi** into **proven, measurable repository safeguards**—and delete redundant prose once mechanically enforced.

## Use When

- Auditing `AGENTS.md` / `CLAUDE.md` / `.claude/rules/` / `.cursor/rules/` / `.opencode/rules/` for broken links, context bloat, parity, or **enforceable / duplicate prose that belongs in a lint rule or hook** (`reins doctor .`).
- **Executably proving** that a linter or hook actually rejects a violation and passes a compliant control before deleting prose (`reins prove .` or `reins_prove` MCP).
- Mining local traces across all 6 harnesses for verified recurring error→fix recoveries, retry loops, dead/unused skills, adverse skill associations, read-thrash hotspots, correction spirals, deceptive completions, model shifts, or static-doc drift (`reins traces .`, `reins_intelligence`).
- Tracking a proposed fix through its full lifecycle (`propose → verify → activate → measure → retire/rollback`) or reversibly suppressing expected findings without deleting history (`reins interventions`).
- Extracting scrubbed regression cases from past failures and comparing baseline vs. candidate linter configs (`reins replay extract`, `reins replay run`).
- Running an opt-in Raven-1 semantic audit for silent ceremony detours or alignment alerts after inspecting every scrubbed outbound turn (`reins traces . --deep --dry-run --full-preview` → `--allow-external`).
- Looking up a previously solved recurring error before burning turns guessing (`reins recall "<error>"` or `reins_recall_fix` / `reins_recall_corrections`).
- Bootstrapping a minimal `AGENTS.md` + `CLAUDE.md` symlink (`reins init .`).

## Command Execution Policy

1. Inside the Reins repository itself:
   `cd cli/reins && bun src/index.ts <command> ...`
2. In any other repository:
   `npx reins-cli@latest <command> ...`

All commands output deterministic JSON by default. **Always parse JSON output** instead of matching prose.

## Core Commands

```bash
# Full harness check: lean AGENTS.md + prose-to-lint + hooks/CI + 6-harness trace signals
reins doctor .
reins doctor . --no-traces

# Mine Claude Code, Codex, Cursor, OpenCode, Antigravity & Pi traces
reins traces .
reins traces . --as-skill repo-ops -o .claude/skills/repo-ops/SKILL.md

# Generate a single-file offline HTML visual dashboard (~/.reins/reports/<project|all>.html, mode 0600)
reins report . --open          # project-specific dashboard
reins report --all --open      # machine-wide general dashboard across all repos & harnesses

# Executably prove active linter/hook rules on isolated temp fixtures (--trust-config for dynamic JS/TS configs)
reins prove .
reins prove . --rule no-explicit-any --trust-config

# Track versioned interventions, denominator adherence, and reversible suppressions
reins interventions --path . --action propose
reins interventions --path . --action verify --id "$ID" --rule no-var
reins interventions --path . --action activate --id "$ID" --ref "$REF" --rollback-ref "$PREVIOUS"
reins interventions --path . --action measure --id "$ID"
reins interventions --path . --action suppress --kind unused-skill --target demo --reason "Seasonal"

# Proof-gated autofixer (dry-run by default; --apply records interventions; --pr opens a fix PR)
reins fix .
reins fix . --apply

# Extract scrubbed regression cases, compare linter configs, or export/run Harbor A/B sandboxes
reins replay extract .
reins replay run . --baseline-config old.json --candidate-config new.json
reins replay export-harbor .
reins replay ab . --baseline AGENTS.md --candidate .reins/AGENTS.candidate.md --target AGENTS.md --agent codex --execute

# Opt-in Raven-1 semantic audit (preview every scrubbed turn first!)
reins traces . --deep --dry-run --full-preview
reins traces . --deep --allow-external

# Live error -> fix recall (21-day half-life decay) & 6-tool MCP server (includes reins_report)
reins recall "Cannot find module"
reins mcp --path .

# Bootstrap a lean AGENTS.md (<40 lines) + CLAUDE.md symlink
reins init .
```

## Drafting and attribution

- Preview `reins propose . --candidates 2` for `AGENTS.md`, or specify `--target skill` or `--target lint_config` with a relative `--file`. Recurva keeps holdouts sealed. Inspect scrubbed calibration prompts before requesting permission to send. Only use `--execute --confirm-send` with approval. The local CLI may contact its provider and needs no separate Reins API key.
- Drafts never apply edits. Reject preservation guard failures. Separately compare current, candidate and no instructions on sealed cases with the three-arm gate. Reject regressions and require executable proof for lint changes.
- Read `statistics` and `confounding` from `reins interventions --action measure --id "$ID"`. Compare `clean_window_statistics` when available. Check the p-value, significance and confounding badge in `reins report` before attributing an improvement.

## Closed-Loop Verification Discipline

1. **Never delete prose without proof:** Run `reins prove .` (or `reins_prove` MCP) and verify `proven: true` (violating fixture fails with the named diagnostic AND compliant fixture passes). Static capabilities in `reins_intelligence` alone are not proof.
2. **Track every graduation in `.reins/interventions.json`:** Capture baseline denominator adherence (`propose`), attach proof (`verify`), record deployment + rollback ref (`activate`), and measure post-change recurrence (`measure`). Treat `insufficient_evidence` as unresolved. Keep `.reins/` private and untracked.
3. **Replay before promoting config changes:** Run `reins replay extract .` and `reins replay run . --baseline-config old.json --candidate-config new.json`. Any regression (`passed → failed` or `passed → skipped`) rejects promotion.
4. **Review signals critically:** `read_hotspots`, `correction_spirals`, `deceptive_completions`, `unused_skills` (check `reason`: `model_retired` vs `trigger_gap` vs `no_relevant_tasks` before pruning!), `skill_associations`, and `model_shift` are review-only diagnostics. Compare rates alongside sample sizes and telemetry coverage; never auto-delete skills.
5. **Respect external-audit privacy:** Always run `reins traces . --deep --dry-run --full-preview` before `--allow-external`. `alignment_alerts` fire only above CV-calibrated thresholds (`0.45` deceptive completion, `0.25` unauthorized action) with exact local span verification.
6. **Hand humans a visual report on audits:** Whenever a user asks for a harness audit, visual overview, or cross-repo health check, run `reins report [path]` (or `reins report --all` / `reins_report` MCP) and return the generated `output_path` alongside the top actionable summary. Reports default to `~/.reins/reports/<project|all>.html` (mode `0600`, outside git).

## Structural Enforcement Ladder

When `reins doctor` flags enforceable/duplicate prose or `reins traces` surfaces a `verified` recurring failure (≥2 independent sessions):

1. **Architecture / Types / Lint rule (`lint-or-type`, Preferred):** Make the mistake impossible or add a lint rule whose diagnostic names the replacement. Prove it with `reins prove`, then **delete the replaced prose**.
2. **Hook or Script (`hook-or-script`):** Enforce repeatable build/codegen/secret checks in the check script or a lifecycle/git hook, then delete duplicate prose.
3. **`AGENTS.md` (`agents-md`):** Keep only irreducible judgment calls as a concise line. Retire once structurally enforced.
4. **Live Recall (`local-recall`):** Keep machine/network quirks out of `AGENTS.md` and serve them via `reins recall` / `reins mcp`.

## Workflow Routing

| Trigger | Workflow | File |
| :--- | :--- | :--- |
| doctor, check harness, audit links, prose audit, hooks | Doctor | `Workflows/Doctor.md` |
| enforce, convert prose to lint, prove rule, interventions, delete dead prose | Enforce | `Workflows/Enforce.md` |
| traces, harvest, doc drift, replay, recurring failures, export skill | Traces | `Workflows/Traces.md` |
| recall, have we seen this error before, fix lookup | Recall | `Workflows/Recall.md` |
