# reins-cli

**The closed-loop harness intelligence CLI & MCP server for coding agents.**

Mines your real local traces across **6 coding-agent harnesses** (**Claude Code, Codex, Cursor, OpenCode, Antigravity & Pi**), proves whether your linter or hooks actually block recurring mistakes, tracks versioned interventions with before/after adherence, replays scrubbed regression cases, and serves 21-day time-decayed error → fix recall locally over CLI or MCP.

Built with **Effect 4** and `@effect/platform-node` for fast native execution on Node.js (≥ 22.5) and Bun. 100% local & `$0` by default.

## Quickstart

```bash
npx reins-cli@latest doctor .                         # Lean AGENTS.md + prose-to-lint + hooks + 6-harness trace signals
npx reins-cli@latest doctor . --no-traces             # Deterministic static CI check
npx reins-cli@latest traces .                         # Mine Claude Code, Codex, Cursor, OpenCode, Antigravity & Pi traces
npx reins-cli@latest fix . [--apply] [--pr]           # Proof-gated autofixer (dry-run by default; records interventions)
npx reins-cli@latest prove . [--rule no-explicit-any] [--trust-config] # Executably prove active linter/hook rules
npx reins-cli@latest interventions --action propose --path .  # Track versioned fixes, proof, adherence & rollback
npx reins-cli@latest replay extract .                 # Extract scrubbed offline regression cases across 6 harnesses
npx reins-cli@latest replay run . --baseline-config old.json --candidate-config new.json
npx reins-cli@latest replay export-harbor .           # Export scrubbed Harbor 0.30+ (schema 1.4) sandbox tasks
npx reins-cli@latest replay ab . --baseline AGENTS.md --candidate candidate.md --target AGENTS.md --agent codex --execute
npx reins-cli@latest recall "Cannot find module"      # Sub-50ms local BM25 recall (21-day half-life)
npx reins-cli@latest report . --open                  # Project-specific offline HTML dashboard (~/.reins/reports/<project>.html)
npx reins-cli@latest report --all --open              # Machine-wide general HTML dashboard (~/.reins/reports/all.html)
npx reins-cli@latest mcp --path .                     # 6-tool MCP stdio server (includes reins_prove, reins_intelligence & reins_report)
npx reins-cli@latest init .                           # Minimal AGENTS.md (<40 lines) + CLAUDE.md symlink
```

## Draft and measure changes

`reins propose . --candidates 2` previews scrubbed prompts for `AGENTS.md` offline. Use a repo-relative `--file` with `--target skill` or `--target lint_config`. Recurva keeps holdouts sealed and prompts only with calibration examples from saved replay cases or matching traces.

Both `--execute --confirm-send` are required for drafting through a local Claude, Codex, OpenCode or Pi CLI. Reins needs no API key, but the CLI may contact its provider. Review preservation guard failures before considering a draft. The command never applies changes. Evaluate current, candidate and no-instruction outcomes separately with the three-arm gate before promotion.

`reins interventions --action measure --id "$ID"` reports significance, power and overlapping interventions alongside the observed rate change. When only some sessions are confounded, compare `clean_window_statistics` before attributing the change. `reins report` shows the p-value, statistical verdict and confounding badge in the ledger.

## Opt-in Semantic Audit (`--deep`)

```bash
npx reins-cli@latest traces . --deep --dry-run --full-preview  # Preview every scrubbed outbound turn locally (0 network)
npx reins-cli@latest traces . --deep --allow-external          # Run LangChain Raven-1 via OpenRouter (OPENROUTER_API_KEY)
```

Reports `alignment_alerts` only when a head clears its CV-calibrated threshold (`0.45` deceptive completion, `0.25` unauthorized action) and its cited span matches exact local offsets.

## MCP Server (6 Lean Tools)

Add to Claude Code, Codex, Cursor, OpenCode, Antigravity, or Pi:

```json
{
  "mcpServers": {
    "reins": {
      "command": "npx",
      "args": ["-y", "reins-cli@latest", "mcp"]
    }
  }
}
```

Tools: `reins_doctor`, `reins_recall_fix`, `reins_recall_corrections`, `reins_intelligence` (active interventions + enforcement capabilities + cross-harness signals), `reins_prove` (read-only rule verification pinned to the trusted `--path` repo), and `reins_report` (generates a private offline HTML dashboard under `~/.reins/reports/` for a project or `all: true` and returns `output_path` + summary).

## Companion Agent Skill

```bash
npx skills add WellDunDun/reins
```

All commands output deterministic JSON by default (`traces --format markdown` and `--as-skill` emit Markdown). Full documentation and architecture: [github.com/WellDunDun/reins](https://github.com/WellDunDun/reins).
