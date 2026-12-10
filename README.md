# reins

[![npm version](https://img.shields.io/npm/v/reins-cli.svg)](https://www.npmjs.com/package/reins-cli)
[![CI](https://img.shields.io/github/actions/workflow/status/WellDunDun/reins/ci.yml?branch=master&label=CI)](https://github.com/WellDunDun/reins/actions)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](https://www.npmjs.com/package/reins-cli)

**Evidence-driven harness engineering for coding agents.**

Stop guessing what to put in `AGENTS.md`. Reins checks the small set of things frontier coding models still need—**lean, link-verified `AGENTS.md` files**, **mechanical hooks & fast back-pressure**, and **real recurring failures mined from your local Claude Code & Codex traces**—and tells you whether each gap belongs in a **hook/script**, a **1-line `AGENTS.md` fact**, or **live local recall (`reins recall` / `reins mcp`)**.

---

## Why Reins v2?

Early harness-engineering checklists pushed heavy static doc trees (`docs/design-docs/`, `docs/product-specs/`, `<!-- Verified: DATE -->` headers, 0–24 maturity scorecards). Modern frontier models navigate codebases on their own—bloated static prose adds ~20% token drag without helping.

Reins v2 cuts the boilerplate and combines two high-signal loops:

1. **Static hygiene that actually prevents agent drift**
   - Lean `AGENTS.md` checks (broken local links, word/line budget, `CLAUDE.md` symlink/copy parity).
   - Mechanical enforcement checks (linter config, fast local test + typecheck back-pressure, Claude/git lifecycle hooks, CI gates, MCP server bloat >10).
2. **Trace-driven harness mining (`reins traces`, `reins doctor`, `reins recall`, `reins mcp`)**
   - Scans your real local **Claude Code** (`~/.claude/projects`) and **Codex** (`~/.codex/sessions`) traces—automatically rolling up T3 Code, Codex, Conductor, and Claude worktrees to the canonical repo.
   - Applies noise filtering (drops fluff, harness wrappers, and synthetic prompts), 5-minute burst dedup, and recurrence confidence (`verified` across ≥2 independent sessions vs `exploratory`).
   - Flags **static-doc drift** (commands documented in `AGENTS.md`/`README.md` that failed or were overridden in real runs) and classifies every recurring fix by graduation target:
     - `hook-or-script` — enforce build/lint/codegen prerequisites mechanically
     - `agents-md` — graduate 1 concise line for non-obvious repo invariants
     - `local-recall` — keep machine/network quirks (e.g. `git -c http.postBuffer=...`) out of `AGENTS.md` and serve them live via `reins recall` or `reins mcp`

---

## Quick start

### 1. Run `doctor` on any repo

```bash
# Full check: lean instructions + hooks/back-pressure + local Claude/Codex trace evidence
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
# Sub-100ms local BM25 recall across indexed traces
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

---

## The model

| Layer | Role | Source of truth |
| :--- | :--- | :--- |
| **CLI (`cli/reins`)** | Execution engine: instruction hygiene, mechanical checks, trace mining, BM25 recall, and MCP server. Zero runtime deps, deterministic JSON. | [cli/reins/src/index.ts](cli/reins/src/index.ts) |
| **Skill (`skill/Reins`)** | Control plane: teaches agents when to run `doctor`, `traces`, and `recall`, and how to graduate findings into hooks or minimal docs. | [skill/Reins/SKILL.md](skill/Reins/SKILL.md) |
| **Human** | Steering plane: approves which verified trace findings graduate into repo hooks, scripts, or `AGENTS.md`. | Repo PRs & reviews |

## The loop

```text
Work with Claude Code / Codex -> reins doctor . -> Graduate verified fixes (hook > 1-line AGENTS.md > live recall)
```
