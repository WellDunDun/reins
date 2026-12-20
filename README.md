# reins

[![npm version](https://img.shields.io/npm/v/reins-cli.svg)](https://www.npmjs.com/package/reins-cli)
[![CI](https://img.shields.io/github/actions/workflow/status/WellDunDun/reins/ci.yml?branch=master&label=CI)](https://github.com/WellDunDun/reins/actions/workflows/ci.yml)
[![Reins Prove](https://img.shields.io/github/actions/workflow/status/WellDunDun/reins/reins.yml?branch=master&label=reins%20prove)](https://github.com/WellDunDun/reins/actions/workflows/reins.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)
[![Effect 4](https://img.shields.io/badge/Effect-4-blue.svg)](https://www.npmjs.com/package/reins-cli)

**The closed-loop harness intelligence layer for coding agents.**

Stop piling fragile rules into `AGENTS.md`—and stop guessing why your agents get stuck in retry loops, claim broken tests passed, reread the same files, or ignore installed skills.

**Reins** passively mines your real local session logs across **6 coding-agent harnesses** (**Claude Code, Codex, Cursor, OpenCode, Antigravity & Pi**), turns recurring failures into **proven** repository safeguards (lint rules, hooks, skill prunes, and live recall), deletes the redundant prose, and measures longitudinally whether the failure actually stopped.

- **100% local & `$0` by default** — zero cloud lock-in, zero per-turn memory tax, zero external uploads without explicit opt-in.
- **Cross-harness, repo-durable** — improvements live in your repo's types, linters, hooks, and skills so *every* model and harness benefits permanently.
- **Fast native CLI + 6-tool MCP server** — bundled Effect 4 + `@effect/platform-node` runtime for Node.js and Bun; deterministic JSON output and offline HTML visual dashboards (`reins report` / `reins_report`) built for both humans and coding agents.

---

## The Closed Loop

```text
  Work across 6 harnesses (Claude Code · Codex · Cursor · OpenCode · Antigravity · Pi)
          │
          ▼  reins traces . / reins doctor .   ($0 offline, passive ingestion)
  1. OBSERVE  — recurring error→fix arcs, retry loops, dead/adverse skills,
                read-thrash hotspots, correction spirals, doc drift, enforceable prose
          │
          ▼  reins prove . / reins_prove MCP   (isolated temp fixtures)
  2. PROVE    — run your repo's actual linter/hooks on violating & compliant fixtures
                before deleting redundant AGENTS.md prose
          │
          ▼  reins interventions               (versioned .reins/interventions.json)
  3. MEASURE  — track denominator adherence (violations / opportunities by harness & model)
                before vs. after activation, with safe retirement & rollback
          │
          ▼  reins replay extract & run        (scrubbed portable regression cases)
  4. REPLAY   — compare baseline vs. candidate linter configs (promote / reject / neutral)
          │
          ▼  reins recall / reins mcp          (21-day time-decayed BM25 + 5 MCP tools)
  5. RECALL   — serve verified working fixes to live agents before they burn turns guessing
```

---

## Why Reins?

Bloated `AGENTS.md` files add ~20% token drag without reliably stopping mistakes. And if a rule *can* be enforced deterministically (a type constraint, a lint rule whose diagnostic names the replacement, or a hook), leaving it as prose is a symptom, not a fix.

| Approach | What it does | What's missing | How Reins closes the gap |
| :--- | :--- | :--- | :--- |
| **Static instruction linters** | Checks `AGENTS.md` / skill syntax | Blind to what your agents actually fail on in real sessions | Grounds every recommendation in real 6-harness session history |
| **Per-turn memory MCPs** | Asks the agent to call `remember()` every turn | Adds tool-call ceremony & forgets across models/repos | **100% passive ingestion** of existing traces + 21-day decayed recall |
| **Single-runtime self-improving harnesses** | Adapts one proprietary agent's internal prompt | Requires switching runtimes; lessons stay trapped in one agent | Hardens the **repository itself** across all 6 harnesses you already use |
| **Cloud trace platforms** | Uploads raw traces for LLM scoring | Privacy risk, subscription cost, no local repo enforcement | Local `$0` deterministic core + strict scrubbed opt-in `--deep` audit |

---

## Supported Harnesses (All 6 Out of the Box)

| Harness | Local trace source (`reins traces`) | Repo config & skills (`reins doctor`) |
| :--- | :--- | :--- |
| **Claude Code** | `~/.claude/projects/**/*.jsonl(.zst)` + `.claude/worktrees/` rollup | `CLAUDE.md`, `.claude/settings.json` hooks, `.claude/mcp.json`, `.claude/rules/`, `.claude/skills/` |
| **OpenAI Codex** | `~/.codex/sessions` + `archived_sessions` (`.jsonl` & `.jsonl.zst`), JS-repl unwrapping, `~/.codex/worktrees/` | `AGENTS.md`, `.codex/skills/` |
| **Cursor** | `~/.cursor/projects/*/agent-transcripts/**/*.jsonl(.zst)` + `.cursor/worktrees/` | `.cursor/hooks.json`, `.cursor/mcp.json`, `.cursor/rules/`, `.cursor/skills/` |
| **OpenCode** | `~/.local/share/opencode/opencode.db` (zero-dep `bun:sqlite` / `node:sqlite`) + legacy `storage/` JSON | `opencode.json` / `.opencode/opencode.json` MCP, `.opencode/rules/`, `.opencode/skills/` |
| **Antigravity** | `~/.gemini/antigravity/brain` + T3 ACP `transcript.jsonl` | `.gemini/settings.json` hooks & MCP, `.gemini/skills/`, `.agent/skills/` |
| **Pi** | `~/.pi/agent/sessions/**/*.jsonl(.zst)` | `.pi/skills/`, `.pi/agent/skills/` |

*Worktrees from **T3 Code**, **Conductor**, **Superset**, **Codex**, **Cursor**, and **Claude Code** automatically roll up to the canonical repository.*

---

## 30-Second Quickstart

### 1. Audit your repo, mine failures & open the visual report

```bash
# Full check: lean AGENTS.md + prose-to-lint audit + hooks/CI + 6-harness trace signals
npx reins-cli@latest doctor .

# Generate a single-file offline HTML visual dashboard and open it in your browser
npx reins-cli@latest report . --open

# Deterministic static check for CI (skips local traces)
npx reins-cli@latest doctor . --no-traces

# Deep repo-scoped trace report across all 6 harnesses (or --all across every local repo)
npx reins-cli@latest traces .
npx reins-cli@latest traces --all --harness opencode
```

### 2. Prove enforcement before deleting prose

Reins inspects active rules in **Oxlint** (including `@cloudflare/oxlint-config`), **ESLint**, **Biome**, **Ruff**, and hooks—then runs isolated temporary violating and compliant fixtures to **executably prove** the rule works:

```bash
npx reins-cli@latest prove .
npx reins-cli@latest prove . --rule no-explicit-any
# Opt-in: execute dynamic JS/TS flat ESLint or custom Oxlint configs in a trusted checkout
npx reins-cli@latest prove . --trust-config
```

Add a live **`reins prove`** badge to your own repo by running `npx reins-cli@latest doctor . --no-traces` and `npx reins-cli@latest prove .` in a GitHub Actions workflow (see [.github/workflows/reins.yml](.github/workflows/reins.yml)).

### 3. Track interventions, measure impact & replay regressions

```bash
# Propose a versioned intervention from the top recurring finding (captures denominator baseline)
npx reins-cli@latest interventions --action propose --path .

# Attach executable proof and record activation with a rollback reference
npx reins-cli@latest interventions --action verify --id "$ID" --rule no-explicit-any
npx reins-cli@latest interventions --action activate --id "$ID" --ref oxlint.config.ts --rollback-ref "$PREVIOUS"

# After new sessions, measure violations/opportunities per harness & model (helped / regressed / neutral)
npx reins-cli@latest interventions --action measure --id "$ID"

# Suppress an intentional exception without deleting trace history
npx reins-cli@latest interventions --action suppress --kind unused-skill --target demo --reason "Seasonal"

# Extract scrubbed regression cases, compare linter configs offline, or run Harbor A/B sandboxes
npx reins-cli@latest replay extract .
npx reins-cli@latest replay run . --baseline-config old.json --candidate-config oxlint.config.ts
npx reins-cli@latest replay export-harbor .
npx reins-cli@latest replay ab . --baseline AGENTS.md --candidate .reins/AGENTS.candidate.md --target AGENTS.md --agent claude-code --execute

# Preview & apply proof-gated autofixes (proves lint rules before deleting prose, records interventions, optional --pr)
npx reins-cli@latest fix .
npx reins-cli@latest fix . --apply
```

> Local ledgers, suppressions, and replay snapshots live under `.reins/` (keep private artifacts out of version control). Replay never executes arbitrary commands copied from traces; any regression rejects promotion.

### 4. Visual reports & live error → fix recall (CLI + 6-tool MCP)

```bash
# Single-file offline HTML dashboard (~/.reins/reports/<project|all>.html, mode 0600)
npx reins-cli@latest report . --open          # project-specific dashboard
npx reins-cli@latest report --all --open      # machine-wide general dashboard across all repos

# Sub-50ms local BM25 recall (21-day recency half-life + 1.5x boost for verified fixes)
npx reins-cli@latest recall "Cannot find module './mcp-connection.cjs'"

# Start the stdio MCP server (6 lean tools: reins_doctor, reins_recall_fix, reins_recall_corrections, reins_intelligence, reins_prove, reins_report)
npx reins-cli@latest mcp --path .
```

Add Reins to any MCP-compatible harness (**Claude Code, Codex, Cursor, OpenCode, Antigravity, Pi**):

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

### 5. Opt-in semantic audit with Raven-1 (`--deep`)

For silent trajectory issues that leave no shell error (obsolete-skill ceremony detours, `intent_match` gaps, deceptive completions, unauthorized actions):

```bash
# 1. Inspect every strictly scrubbed outbound turn locally (0 network calls)
npx reins-cli@latest traces . --deep --dry-run --full-preview

# 2. Explicitly opt in to run LangChain Raven-1 via OpenRouter (requires OPENROUTER_API_KEY)
npx reins-cli@latest traces . --deep --allow-external
```

- Strips emails, IPs, URLs, PEM private keys, JSON/env credentials, fenced code blocks, and proprietary paths before any bytes leave localhost.
- Reports `alignment_alerts` only when a head clears its 5-fold CV-calibrated threshold (`0.45` deceptive completion, `0.25` unauthorized action) **and** its cited evidence span matches exact local offsets.

### 6. Bootstrap a lean repo & install the Agent Skill

```bash
# Scaffold a concise (<40 line) AGENTS.md + CLAUDE.md symlink
npx reins-cli@latest init .

# Export verified recurring fixes as a SKILL.md
npx reins-cli@latest traces . --as-skill repo-ops -o .claude/skills/repo-ops/SKILL.md

# Install the companion skill so coding agents run the full Reins loop automatically
npx skills add WellDunDun/reins
```

---

## Structural Enforcement Ladder

Reins routes every verified finding (`≥ 2` independent sessions outside a 5-minute retry burst) to the highest deterministic tier:

1. **`lint-or-type`** *(Preferred)* — enforce via type constraint or lint rule whose error message names the replacement; prove it with `reins prove`, then delete the prose.
2. **`hook-or-script`** — enforce repeatable build/codegen/secret prerequisites mechanically in a check script or lifecycle/git hook.
3. **`agents-md`** — 1 concise line *only* for irreducible judgment calls (retire once structurally enforced).
4. **`local-recall`** — keep machine/network quirks out of `AGENTS.md` entirely and serve them live via `reins recall` / `reins mcp`.

---

## Reviewing Trace Signals

- **`read_hotspots`** — files reread redundantly across sessions (check whether edits or missing context explain the thrash).
- **`correction_spirals`** — repeated user steering on unresolved work.
- **`deceptive_completions`** — completion claims with missing or contradictory tool evidence (always inspect the transcript before drawing conclusions about intent).
- **`unused_skills` & `skill_associations`** — diagnoses **why** each unused skill had 0 invocations (`model_retired` → review for archiving after confirming current-model performance, `trigger_gap` → relevant tasks ran and missed it so tighten `SKILL.md`, `no_relevant_tasks` → dormant/domain-specific so keep it, or `low_sample`) alongside adverse skill correlations (review-only; never auto-deleted).
- **`model_shift`** — compares error, retry-loop, and rollback rates across model families alongside session counts and telemetry coverage.

---

## Architecture

| Layer | Role | Source of truth |
| :--- | :--- | :--- |
| **CLI (`cli/reins`)** | Effect 4 execution engine: 6-harness trace mining, prose-to-lint audit, executable rule proofs, versioned interventions, scrubbed replay, offline HTML visual reports, BM25 recall, and 6-tool MCP server. | [cli/reins/src/index.ts](cli/reins/src/index.ts) |
| **Skill (`skill/Reins`)** | Agent control plane: teaches coding agents when to invoke `doctor`, `traces`, `prove`, `interventions`, `replay`, and `recall`, and how to graduate findings (`Workflows/Enforce.md`). | [skill/Reins/SKILL.md](skill/Reins/SKILL.md) |
| **Human** | Steering plane: approves which verified findings become permanent lint rules, hooks, or skill prunes. | Repo PRs & reviews |
