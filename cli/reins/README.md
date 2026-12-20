# reins-cli

TypeScript CLI for evidence-driven harness engineering (`doctor`, `traces`, `recall`, `prove`, `interventions`, `replay`, `mcp`, `init`).

The CLI bundles Effect 4 and `@effect/platform-node` and runs on Node.js or Bun. Development checks use the Cloudflare Oxlint preset.

## Commands

```bash
npx reins-cli@latest doctor .                     # Lean AGENTS.md + prose-to-lint + hooks + dead skills + retry loops + traces
npx reins-cli@latest doctor . --no-traces         # Static CI check
npx reins-cli@latest traces .                     # Mine Claude Code, Codex, Cursor, OpenCode, Antigravity & Pi traces
npx reins-cli@latest traces . --deep --dry-run    # Preview strictly scrubbed payload locally (0 network calls)
npx reins-cli@latest traces . --deep --allow-external # Opt-in Raven-1 intent_match + silent-detour audit via OpenRouter
npx reins-cli@latest traces . --as-skill repo-ops # Export verified runbook as SKILL.md
npx reins-cli@latest recall "Cannot find module"  # Local BM25 recall of verified error -> fix recoveries
npx reins-cli@latest mcp                          # MCP stdio server (reins_recall_fix, reins_recall_corrections, reins_doctor, reins_intelligence, reins_prove)
npx reins-cli@latest init .                       # Minimal AGENTS.md (<40 lines) + CLAUDE.md symlink
```


## Local evidence commands

- `reins prove [path] [--rule no-var]` runs a violating and compliant fixture for each selected supported rule. Use a trusted checkout. `reins_prove` accepts the same rule at the repository selected by `mcp --path`. `reins_intelligence` includes active interventions and static capabilities.
- `reins interventions --path . --action list` reads the local ledger and suppressions. Use `propose` for the strongest recurring finding or supply `--signature`, `--kind`, `--title`, `--scope` and `--target`. Follow with `verify --id "$ID" --rule no-var`, `activate --id "$ID" --ref "$REF" --rollback-ref "$PREVIOUS"` and `measure --id "$ID"` as action values and flags. Inspect opportunities, violations, per-harness rates and retirement candidates. Use `retire` or `rollback` with the ID to close the record. Ledger actions never edit config files.
- `reins interventions --action suppress --kind read-hotspot --target src/app.ts --reason "Expected" [--expires-at ISO_DATE]` hides an exact path. For `unused-skill` or `skill-association` supply a skill name, and for `retry-loop` supply its error signature. Restore with `--action unsuppress --id "$SUPPRESSION_ID"`. Check `suppressed_count` in traces or the doctor trace summary.
- `reins replay extract [path]` replaces the local snapshot. `reins replay run [path]` uses saved cases or extracts in memory if absent. Add `--baseline-config old.json --candidate-config new.json` for a differential verdict. Use only trusted linter configs. Cases never execute recorded shell commands.
- Override `.reins/interventions.json`, `.reins/suppressions.json` and `.reins/cases` with `--ledger`, `--suppressions` and `--cases-dir` respectively. Keep these artifacts local. Use consistent `--all`, `--harness`, `--dir`, `--cache` and `--limit` settings for comparable samples. Automatic discovery in interventions and replay limits files per harness.
- Recall uses a 21-day half-life for its recency boost. `reins traces . --deep --dry-run --full-preview` shows all prepared scrubbed turns locally.

## Reviewing trace signals

Use `read_hotspots` to find files reread across sessions. Check whether edits or missing context explain the reads. Inspect `correction_spirals` for repeated steering on unresolved work. A `deceptive_completions` entry marks a verification claim with missing or contradictory tool evidence. Check the transcript before drawing conclusions about intent.

Compare `model_shift` rates alongside session counts and telemetry coverage. Task mix can differ by model. The optional live deep audit reports `alignment_alerts` only when a head reaches its CV-calibrated threshold (`0.45` for deceptive completion, `0.25` for unauthorized action) and a cited span matches the scrubbed transcript. Use `--deep --dry-run` for local payload inspection.

## Pairing with the Reins Skill

Install the companion skill so coding agents automatically run `reins doctor` / `reins traces`, convert flagged prose and recurring failures into lint rules or hooks (`Workflows/Enforce.md`), prove each new check fails on a violation, and delete the replaced prose:

```bash
npx skills add WellDunDun/reins
```

All commands output deterministic JSON by default (`traces --format markdown` and `--as-skill` emit Markdown).
