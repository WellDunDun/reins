# reins

[![npm version](https://img.shields.io/npm/v/reins-cli.svg)](https://www.npmjs.com/package/reins-cli)
[![CI](https://img.shields.io/github/actions/workflow/status/WellDunDun/reins/ci.yml?branch=master&label=CI)](https://github.com/WellDunDun/reins/actions)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](https://www.npmjs.com/package/reins-cli)

**Evidence-driven harness engineering for coding agents.**

Stop putting deterministic rules in `AGENTS.md` prose—and stop guessing what your agents actually fail on. Reins audits your repo for **enforceable or duplicate prose that belongs in a lint rule or hook**, checks **lean `AGENTS.md` links & mechanical back-pressure**, and **mines your real local Claude Code & Codex traces** to surface verified recurring failures and route each one to the highest deterministic fix.

---

## Why Reins v2?

Early harness-engineering checklists pushed heavy static doc trees (`docs/design-docs/`, `docs/product-specs/`, `<!-- Verified: DATE -->` headers, 0–24 maturity scorecards). Modern frontier models navigate codebases on their own—bloated static prose adds ~20% token drag without helping.

And if a rule *can* be enforced deterministically (a type, a lint rule whose error message names the replacement, a check script, or a hook), leaving it as prose in `AGENTS.md` is a symptom, not a fix.

Reins v2 cuts the boilerplate and combines two high-signal loops:

1. **Static hygiene & prose-to-lint auditing (`reins doctor`)**
   - Lean `AGENTS.md` checks (broken local links, word/line budget, `CLAUDE.md` symlink/copy parity).
   - **Prose-to-lint audit** (`prose.enforceable.*`, `prose.duplicate-enforced`): scans `AGENTS.md`, `CLAUDE.md`, and `.claude/rules/` / `.cursor/rules/` line-by-line to flag mechanically enforceable prose (import bans, `any`/`console.log`/export/formatting rules, secret/destructive-command bans) and duplicate prose restating rules already active in `biome.json` / `oxlint` / `eslint` / `ruff` / hooks.
   - Mechanical enforcement checks (linter config, fast local test + typecheck back-pressure, Claude/git lifecycle hooks, CI gates, MCP server bloat >10).
2. **Trace-driven harness mining (`reins traces`, `reins doctor`, `reins recall`, `reins mcp`)**
   - Scans your real local **Claude Code** (`~/.claude/projects`) and **Codex** (`~/.codex/sessions`) traces—automatically rolling up T3 Code, Codex, Conductor, and Claude worktrees to the canonical repo.
   - Filters fluff/harness noise, collapses 5-minute retry bursts, requires confirmed recovery evidence, and promotes only `verified` (≥2 independent sessions with the same fix) findings.
   - Flags **static-doc drift** (commands documented in `AGENTS.md`/`README.md` that failed or were overridden in real runs) and routes every recurring failure along a strict structural ladder:
     1. **`lint-or-type`** — enforce via type constraint or lint rule whose error message names the replacement; prove it fails on a violation, then delete any prose
     2. **`hook-or-script`** — enforce repeatable build/codegen prerequisites mechanically in the check script or a `PreToolUse`/`PostToolUse`/git hook
     3. **`agents-md`** — 1 concise line *only* for irreducible judgment calls (deleted once structurally enforced)
     4. **`local-recall`** — keep machine/network quirks (e.g. `git -c http.postBuffer=...`) out of `AGENTS.md` entirely and serve them live via `reins recall` or `reins mcp`

---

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

# Export verified recurring fixes as a Markdown runbook or SKILL.md
npx reins-cli@latest traces . --as-skill repo-ops -o .claude/skills/repo-ops/SKILL.md

# Scan across all local repos
npx reins-cli@latest traces --all
```

### 3. Live error → fix recall (CLI or MCP)

```bash
# Sub-50ms local BM25 recall across indexed traces
npx reins-cli@latest recall "Cannot find module './mcp-connection.cjs'"

# Expose live recall & doctor over zero-dep MCP JSON-RPC 2.0 stdio
npx reins-cli@latest mcp
```

### 4. Bootstrap a minimal `AGENTS.md`

```bash
# Creates a concise (<40 line) AGENTS.md + CLAUDE.md symlink — no bloated docs/ tree
npx reins-cli@latest init .
```

### 5. Install the agent skill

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
