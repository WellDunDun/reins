# reins-cli

Zero-dependency TypeScript CLI for evidence-driven harness engineering (`doctor`, `traces`, `recall`, `mcp`, `init`).

## Commands

```bash
npx reins-cli@latest doctor .                     # Lean AGENTS.md + prose-to-lint audit + hooks + local trace evidence
npx reins-cli@latest doctor . --no-traces         # Static CI check
npx reins-cli@latest traces .                     # Mine Claude Code & Codex traces for this repo + worktrees
npx reins-cli@latest traces . --as-skill repo-ops # Export verified runbook as SKILL.md
npx reins-cli@latest recall "Cannot find module"  # Local BM25 recall of verified error -> fix recoveries
npx reins-cli@latest mcp                          # Zero-dep MCP stdio server (reins_recall_fix, reins_doctor)
npx reins-cli@latest init .                       # Minimal AGENTS.md (<40 lines) + CLAUDE.md symlink
```

## Pairing with the Reins Skill

Install the companion skill so coding agents automatically run `reins doctor` / `reins traces`, convert flagged prose and recurring failures into lint rules or hooks (`Workflows/Enforce.md`), prove each new check fails on a violation, and delete the replaced prose:

```bash
npx skills add WellDunDun/reins
```

All commands output deterministic JSON by default (`traces --format markdown` and `--as-skill` emit Markdown).
