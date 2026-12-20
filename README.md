# reins

[![npm version](https://img.shields.io/npm/v/reins-cli.svg)](https://www.npmjs.com/package/reins-cli)
[![CI](https://img.shields.io/github/actions/workflow/status/WellDunDun/reins/ci.yml?branch=master&label=CI)](https://github.com/WellDunDun/reins/actions)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)
[![Effect 4](https://img.shields.io/badge/Effect-4-blue.svg)](https://www.npmjs.com/package/reins-cli)

**Evidence-driven harness engineering for coding agents.**

Stop putting deterministic rules in `AGENTS.md` prose—and stop guessing what your agents actually fail on. Reins audits your repo for **enforceable or duplicate prose that belongs in a lint rule or hook**, checks **lean `AGENTS.md` links & mechanical back-pressure**, and **mines your real local Claude Code, Codex, Cursor, OpenCode, Antigravity & Pi traces** to surface verified recurring failures and route each one to the highest deterministic fix.

---

The CLI bundles Effect 4 and `@effect/platform-node` and runs on Node.js or Bun. Development checks use the Cloudflare Oxlint preset.

## Why Reins v2?

Early harness-engineering checklists pushed heavy static doc trees (`docs/design-docs/`, `docs/product-specs/`, `<!-- Verified: DATE -->` headers, 0–24 maturity scorecards). Modern frontier models navigate codebases on their own—bloated static prose adds ~20% token drag without helping.

And if a rule *can* be enforced deterministically (a type, a lint rule whose error message names the replacement, a check script, or a hook), leaving it as prose in `AGENTS.md` is a symptom, not a fix.

Reins v2 cuts the boilerplate and combines two high-signal loops:

1. **Static hygiene & prose-to-lint auditing (`reins doctor`)**
   - Lean `AGENTS.md` checks (broken local links, word/line budget, `CLAUDE.md` symlink/copy parity).
   - **Prose-to-lint audit** (`prose.enforceable.*`, `prose.duplicate-enforced`): scans `AGENTS.md`, `CLAUDE.md`, and `.claude/rules/` / `.cursor/rules/` / `.opencode/rules/` line-by-line to flag mechanically enforceable prose (import bans, `any`/`console.log`/export/formatting rules, secret/destructive-command bans) and duplicate prose restating rules already active in `biome.json` / `oxlint` / `eslint` / `ruff` / hooks.
   - Mechanical enforcement checks (linter config, fast local test + typecheck back-pressure, Claude/Cursor/Gemini/git lifecycle hooks, CI gates, MCP server bloat >10).
2. **Trace-driven harness mining & pruning (`reins traces`, `reins doctor`, `reins recall`, `reins mcp`)**
   - Scans your real local traces across **6 coding-agent harnesses** — **Claude Code** (`~/.claude/projects`), **Codex** (`~/.codex/sessions` + `archived_sessions`), **Cursor** (`~/.cursor/projects/*/agent-transcripts`), **OpenCode** (`~/.local/share/opencode/opencode.db` SQLite + legacy `storage/`), **Antigravity** (`~/.gemini/antigravity/brain` + T3 ACP transcripts), and **Pi** (`~/.pi/agent/sessions`) — automatically rolling up T3 Code, Codex, Cursor, Conductor, Superset, and Claude worktrees to the canonical repo.
   - Filters fluff/harness noise, collapses 5-minute retry bursts, requires confirmed recovery evidence, and promotes only `verified` (≥2 independent sessions with the same fix) findings.
   - **Always-on offline pruning checks ($0, 100% local, review-only):**
     - **Unused installed skills** (`traces.unused-skill`): flags repo-local `SKILL.md` skills with `0` invocations across `>= 5` matched sessions.
     - **Retry loops** (`traces.retry-loop`): detects `>= 3` repeated failures of the same tool/error signature inside a session—even when the agent never recovers cleanly.
     - **Skill adverse associations** (`traces.skill-association`): flags skills correlated with significantly higher retry-loop or `git revert`/`git restore`/`git reset --hard` rollback rates vs. unexposed sessions.
   - **Opt-in semantic audit (`reins traces . --deep`):** backed by LangChain's Raven-1 (`langchain/raven-1` via OpenRouter `/api/v1/decisions`) to catch **silent obsolete-skill ceremony detours** and `intent_match` gaps. Hard-gated behind strict PII/code/path scrubbing (`--deep --dry-run` local preview), explicit `--allow-external` consent, and independent local verification of every cited turn offset.
   - Flags **static-doc drift** (commands documented in `AGENTS.md`/`README.md` that failed or were overridden in real runs) and routes every recurring failure along a strict structural ladder:
     1. **`lint-or-type`** — enforce via type constraint or lint rule whose error message names the replacement; prove it fails on a violation, then delete any prose
     2. **`hook-or-script`** — enforce repeatable build/codegen prerequisites mechanically in the check script or a `PreToolUse`/`PostToolUse`/git hook
     3. **`agents-md`** — 1 concise line *only* for irreducible judgment calls (deleted once structurally enforced)
     4. **`local-recall`** — keep machine/network quirks (e.g. `git -c http.postBuffer=...`) out of `AGENTS.md` entirely and serve them live via `reins recall` or `reins mcp`

---


## Reviewing trace signals

Use `read_hotspots` to find files reread across sessions. Check whether edits or missing context explain the reads. Inspect `correction_spirals` for repeated steering on unresolved work. A `deceptive_completions` entry marks a verification claim with missing or contradictory tool evidence. Check the transcript before drawing conclusions about intent.

Compare `model_shift` rates alongside session counts and telemetry coverage. Task mix can differ by model. The optional live deep audit reports `alignment_alerts` only when a head reaches its CV-calibrated threshold (`0.45` for deceptive completion, `0.25` for unauthorized action) and a cited span matches the scrubbed transcript. Use `--deep --dry-run` for local payload inspection.

## Quick start

### 1. Run `doctor` on any repo

```bash
# Full check: lean instructions + prose-to-lint audit + hooks/back-pressure + local traces
npx reins-cli@latest doctor .

# Deterministic static check for CI (skips local trace scanning)
npx reins-cli@latest doctor . --no-traces
```

### 2. Mine real recurring fixes from your agent traces

```bash
# Repo-scoped JSON report (rolls up all worktrees for this repo)
npx reins-cli@latest traces .

# Preview strictly scrubbed trace payloads locally before any external call
npx reins-cli@latest traces . --deep --dry-run

# Opt-in Raven-1 semantic audit for silent skill detours & intent_match (requires OPENROUTER_API_KEY)
npx reins-cli@latest traces . --deep --allow-external

# Export verified recurring fixes as a Markdown runbook or SKILL.md
npx reins-cli@latest traces . --as-skill repo-ops -o .claude/skills/repo-ops/SKILL.md

# Scan across all local repos
npx reins-cli@latest traces --all
```

### 3. Live error → fix recall (CLI or MCP)

```bash
# Sub-50ms local BM25 recall across indexed traces
npx reins-cli@latest recall "Cannot find module './mcp-connection.cjs'"

# Expose live recall & doctor over MCP JSON-RPC 2.0 stdio
npx reins-cli@latest mcp
```

### 4. Prove enforcement and measure a change

Run these commands in a trusted checkout. Proof runs the local linter against temporary violating and compliant files. Check both exits and the named diagnostic before deleting prose. A detected rule with a missing executable remains unproven.

```bash
npx reins-cli@latest prove . --rule no-explicit-any
npx reins-cli@latest interventions --action propose --path .
# Use the returned intervention ID and choose a rule that addresses the finding.
npx reins-cli@latest interventions --action verify --id "$ID" --rule no-explicit-any
npx reins-cli@latest interventions --action activate --id "$ID" --ref oxlint.config.ts --rollback-ref "$PREVIOUS"
# After collecting new sessions
npx reins-cli@latest interventions --action measure --id "$ID"
npx reins-cli@latest replay extract .
npx reins-cli@latest replay run . --baseline-config old.json --candidate-config oxlint.config.ts
```

Proposals capture the top recurring finding and its baseline. Use `--signature` and `--title` for a specific finding. Compare violations per opportunity and inspect the harness breakdown before interpreting a change. Activation, retirement and rollback record decisions in the ledger. Apply or revert the actual config separately. Suppress an expected finding with `interventions --action suppress --kind unused-skill --target demo --reason "Seasonal"` and restore it with `--action unsuppress --id "$SUPPRESSION_ID"`. Trace history stays intact.

The local ledger, suppressions and replay snapshots live under `.reins/`. Keep private data out of version control. Use `--all` for cross-project evidence and `--limit` to bound files per harness in interventions and replay. Replay never runs commands copied from traces. A regression rejects the candidate, a gain without regressions promotes it, and no change is neutral.

BM25 recall gives recent evidence a small boost with a 21-day half-life. Inspect every prepared turn locally with `traces . --deep --dry-run --full-preview`. Start `mcp --path .` in a trusted checkout for five tools including `reins_prove`. The default `reins_intelligence` response includes active interventions and detected enforcement capabilities.

### 5. Bootstrap a minimal `AGENTS.md`

```bash
# Creates a concise (<40 line) AGENTS.md + CLAUDE.md symlink — no bloated docs/ tree
npx reins-cli@latest init .
```

### 6. Install the agent skill

```bash
npx skills add WellDunDun/reins
```

The companion skill includes `Workflows/Enforce.md` to walk agents through turning flagged prose and verified trace failures into real lint rules, types, hooks, or tests—proving each check fails on a violation, then deleting the replaced prose.

---

## The model

| Layer | Role | Source of truth |
| :--- | :--- | :--- |
| **CLI (`cli/reins`)** | Execution engine: prose-to-lint auditing, instruction hygiene, mechanical checks, trace mining, BM25 recall, and MCP server. Zero runtime deps, deterministic JSON. | [cli/reins/src/index.ts](cli/reins/src/index.ts) |
| **Skill (`skill/Reins`)** | Control plane: teaches agents when to run `doctor`, `traces`, and `recall`, and how to convert findings into lint rules/hooks and delete dead prose (`Workflows/Enforce.md`). | [skill/Reins/SKILL.md](skill/Reins/SKILL.md) |
| **Human** | Steering plane: approves which verified findings graduate into repo architecture, lint rules, hooks, or minimal `AGENTS.md` judgment calls. | Repo PRs & reviews |

## The loop

```text
Work with Claude Code / Codex -> reins doctor . -> Encode structurally (lint/type/hook) -> Prove it fails -> Delete the prose
```
