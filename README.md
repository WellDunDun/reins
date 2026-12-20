# reins

[![npm version](https://img.shields.io/npm/v/reins-cli.svg)](https://www.npmjs.com/package/reins-cli)
[![CI](https://img.shields.io/github/actions/workflow/status/WellDunDun/reins/ci.yml?branch=master&label=CI)](https://github.com/WellDunDun/reins/actions/workflows/ci.yml)
[![Reins Prove](https://img.shields.io/github/actions/workflow/status/WellDunDun/reins/reins.yml?branch=master&label=reins%20prove)](https://github.com/WellDunDun/reins/actions/workflows/reins.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)
[![Effect 4](https://img.shields.io/badge/Effect-4-blue.svg)](https://www.npmjs.com/package/reins-cli)

**Stop writing longer `AGENTS.md` files. Turn real agent failures into proven repo safeguards.**

You tell your coding agent *"never use `any`"*, *"use `bun`, not `npm`"*, or *"don't finish without running typecheck."* Two sessions later, it breaks the rule again—so you add another bullet to `AGENTS.md` and install another skill. Six months in, your instructions add ~20% token drag on every turn, newer models ignore or trip over rules written for older ones, and you have no idea what actually helps.

**Reins** is the **outer-loop meta-harness** for your repositories. It passively reads your existing local session logs across **6 coding-agent harnesses** (**Claude Code, Codex, Cursor, OpenCode, Antigravity & Pi**), turns repeatable mistakes into **proven linters and hooks**, deletes the redundant prose, tests cognitive instructions against **removing them altogether**, and tracks with real statistics whether the failure actually stopped.

- **Try it in 10 seconds — `$0`, read-only, zero setup:** no account, no API key, no cloud upload, no SDK hooks to install first.
- **Survives every model & harness upgrade:** fixes live in your repo's linters, hooks, lean skills, and replay cases—not trapped inside one agent's memory.
- **Built for humans and coding agents:** offline visual HTML dashboards (`reins report`), deterministic JSON CLI, and a 6-tool MCP server.

```bash
# See what your agents are actually struggling with in your repo (read-only, 100% offline, ~5 seconds)
npx reins-cli@latest report . --open
```

---

## Before & After Reins (A 10-Second Example)

```text
  WITHOUT REINS                                   WITH REINS
  ─────────────────────────────────────────────   ──────────────────────────────────────────────
  • AGENTS.md has 180 lines of rules agents       • Runs your actual linter on temp violating +
    quietly ignore or reread redundantly            clean fixtures (reins prove) before touching
  • 15 installed skills — no idea which ones        a single line of prose
    are dead, broken, or obsolete on new models   • Enables missing JSON lint rules & hooks,
  • Same build/test failures repeat across          deletes proven-redundant prose (reins fix)
    Claude Code, Codex, and Cursor                • Diagnoses every unused skill (trigger gap vs.
  • Prompt edits ship on vibes ("looks cleaner")    model retired vs. keep) + 3-arm holdout tests
                                                  • Tracks before/after violation rates with
                                                    exact Fisher/Wilson stats + confounding flags
```

---

## The Mental Model: Inner Loop vs. Outer Loop

Most tools try to replace your coding agent. Reins doesn't. **Your coding agents are the inner loop** (they write code and call tools). **Reins is the outer loop** that hardens your codebase so *every* inner-loop agent gets better automatically:

```mermaid
flowchart TB
  subgraph Inner["Inner Loop — Your Coding Agents (6 Harnesses)"]
    H["Claude Code · Codex · Cursor · OpenCode · Antigravity · Pi"]
  end

  H -- "Passive local logs ($0, zero setup)" --> O["1. OBSERVE and TRIAGE\nreins traces . / reins doctor .\nRecoveries · Retry loops · Unused skills · Spirals · Enforceable prose"]

  O -- "Mechanical rule\n(linters, types, hooks)" --> M["2A. PROVE and AUTOFIX\nreins prove . / reins fix --apply\nVerify violating + clean fixtures → delete replaced prose"]
  O -- "Cognitive prose and skills\n(taste, workflows, SKILL.md)" --> C["2B. DRAFT and 3-ARM GATE\nreins propose . / reins replay ab\nSealed holdout · Preservation guard · Keep vs. Rewrite vs. Retire"]
  O -- "Repo / runtime quirk\n(error → shell fix)" --> R["2C. LIVE RECALL\nreins recall / reins mcp\n21-day time-decayed BM25 fixes"]

  M --> L["3. MEASURE LONGITUDINALLY\nreins interventions --action measure · reins report --open\nExact Fisher/Wilson stats · Power check · Confounding detection"]
  C --> L
  L -. "Hardened repo + lean skills survive model upgrades" .-> H
```

---

## Why This Matters: Three Core Principles

### 1. Mechanical rules belong in code — prose is a symptom
If a compiler, linter, or hook can reject a mistake and tell the agent the right pattern in the error message, leaving that rule as prose in `AGENTS.md` wastes tokens *and* still fails intermittently. Reins detects enforceable prose, **executably proves** your linter catches a real violation (and passes clean code), and only then deletes the prose line.

### 2. Cognitive prose must earn its tokens (especially after model upgrades)
Not everything can be linted—architecture taste, debugging workflows, `SKILL.md` triggers, and planning checklists are **cognitive code**. Recent recursive self-improvement research (*Recurva*, 2026) proved that optimizing instructions against visible LLM rubrics stalls in noise and overfits, while deterministic sandbox verification yields real gains.

So Reins never blindly rewrites cognitive prose:
- **Sealed holdouts:** When drafting a rewrite (`reins propose`), ~1/3 of real failure cases are sealed so the drafter never sees them.
- **Preservation guard:** Automatically rejects drafts that strip numbered procedures, quoted invariants, or `SKILL.md` frontmatter.
- **3-arm release gate (`Keep` vs. `Rewrite` vs. `Remove`):** Tests whether the instruction actually beats **having no instruction at all (`no_instruction`)**. If removing an old model crutch ties or wins, Reins recommends retiring it.

| Rule type | Examples | How Reins handles it |
| :--- | :--- | :--- |
| **Mechanical rules** | *"Never use `any`"*, *"No `var`"*, *"No `console.log`"*, *"Sort imports"*, *"Never commit secrets"* | **`reins prove` + `reins fix`**: enables & proves the rule on real fixtures, then deletes the prose. |
| **Operational guardrails** | Missing post-edit check hooks, retry loops, destructive shell commands | **`reins fix` / `reins doctor`**: scaffolds `.claude/settings.json` hooks or pre-commit checks. |
| **Cognitive prose & skills** | Architecture taste, debugging checklists, `SKILL.md` triggers, old model crutches | **`reins propose` + `reins replay ab`**: sealed holdouts, preservation guard, and 3-arm `no_instruction` gate. |
| **Machine / runtime quirks** | Local build flags, native rebuild steps, flaky CLI workarounds | **`reins recall` / MCP**: kept out of `AGENTS.md` and served live on demand with 21-day decay. |

### 3. Real measurement beats vibes
A lower failure count over 2 sessions proves nothing—and neither does a change that happened at the same time as 3 other refactors. `reins interventions --action measure` runs **exact Fisher’s tests / continuity-corrected z-tests**, **Wilson & Newcombe 95% confidence intervals**, **statistical power checks** (`underpowered` instead of noisy claims), and **overlapping-change confounding detection** (splitting out clean attribution windows when two active interventions overlap).

---

## Is It Deterministic? Is It Automatic?

**Observation, diagnosis, reporting, and recall are automatic and 100% deterministic (`$0` offline). Editing files, running Docker sandboxes, or calling an LLM always requires an explicit opt-in flag.**

| Stage | Deterministic (`$0`, offline)? | Automatic or Opt-In? | Command |
| :--- | :--- | :--- | :--- |
| **Mine 6 harnesses, detect loops/spirals/dead skills, audit prose** | Yes (100%) | Automatic on run | `reins traces .`, `reins doctor .`, `reins report .` |
| **Prove active lint rules & hooks on temp fixtures** | Yes (100%) | Automatic in CLI / CI / MCP | `reins prove .` |
| **Measure adherence (Fisher exact, Wilson CIs, confounding)** | Yes (100%) | Automatic on run | `reins interventions --action measure` |
| **Live error → fix recall (BM25)** | Yes (100%) | Automatic via CLI / MCP | `reins recall`, `reins mcp` |
| **Apply fixes / open a proof-gated PR** | Yes (100%) | Opt-in (`--apply`, `--pr`) | `reins fix . --apply [--pr]` |
| **Draft prose/skill/config rewrites via local CLI agent** | Drafting uses LLM; **gating is 100% deterministic** | Opt-in (`--execute --confirm-send`) | `reins propose . --execute --confirm-send` |
| **Run live Docker A/B sandboxes (Harbor 1.4)** | Agent uses LLM; **scoring is 100% deterministic** | Opt-in (`--execute`) | `reins replay ab . ... --execute` |
| **Semantic audit for silent detours (Raven-1)** | Judge uses LLM; **spans & thresholds verified locally** | Opt-in (`--allow-external`) | `reins traces . --deep --allow-external` |

---

## Project Scope vs. Global Scope

Reins keeps **per-repo safeguards** cleanly separated from **machine-wide intelligence**:

```text
  PROJECT SCOPE  (reins report . / doctor . / fix . / prove . / propose .)
  ├── AGENTS.md, CLAUDE.md, repo linters (.oxlintrc.json, biome.json, ruff, eslint)
  ├── Project hooks (.claude/settings.json) & repo-local skills
  ├── .reins/interventions.json  (before/after stats + confounding per repo)
  └── .reins/cases & Harbor tasks (scrubbed regression tests for this repo)

  GLOBAL SCOPE   (reins report --all / reins traces --all)
  ├── Machine-wide Model Shift across all 6 harnesses (error, retry & rollback rates)
  ├── Global installed skills (~/.claude/skills, ~/.agents/skills)
  └── Cross-project unused-skill & recurring recovery intelligence
```

> A global skill unused in Repo A might be essential in Repo B—so global skills are evaluated with cross-project (`--all`) evidence, while repo rules and hooks are diagnosed and proven per project.

---

## Who Gets the Most Out of Reins?

- **Highest ROI:** Active, multi-session codebases with deterministic toolchains (**TypeScript/JS, Python, Rust, Go** — monorepos, SaaS apps, CLIs, SDKs, infra repos) where agents work repeatedly, `AGENTS.md` and skills keep growing, or you're migrating to new frontier models and want proof of what still helps.
- **Skip it for:** Throwaway weekend scripts (no recurrence to amortize safeguards) or purely subjective creative/writing repos with no compiler, linter, or testable end-state.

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

*Worktrees from **T3 Code**, **Conductor**, **Superset**, **Codex**, **Cursor**, and **Claude Code**—plus scratch workspaces that edit a repo—automatically attribute back to the canonical repository.*

---

## 30-Second Quickstart

### 1. Open your visual dashboard & audit your repo (read-only, `$0`)

```bash
# Single-file offline HTML dashboard (~/.reins/reports/<project|all>.html, mode 0600)
npx reins-cli@latest report . --open          # project-specific dashboard
npx reins-cli@latest report --all --open      # machine-wide dashboard across all repos

# Full CLI audit: lean AGENTS.md + prose-to-lint + hooks/CI + 6-harness trace signals
npx reins-cli@latest doctor .
npx reins-cli@latest doctor . --no-traces     # deterministic static check for CI

# Raw JSON trace intelligence across all 6 harnesses (or one harness)
npx reins-cli@latest traces .
npx reins-cli@latest traces --all --harness opencode
```

### 2. Prove active enforcement & autofix mechanical rules

Reins inspects **Oxlint** (including `@cloudflare/oxlint-config` and `@effect/tsgo/oxlint-presets`), **ESLint**, **Biome**, **Ruff**, and hooks—running isolated violating and compliant fixtures to **executably prove** rules before deleting prose:

```bash
# Prove active linter & hook rules
npx reins-cli@latest prove .
npx reins-cli@latest prove . --rule no-explicit-any
npx reins-cli@latest prove . --trust-config   # opt-in for dynamic JS/TS configs in a trusted repo

# Preview & apply proof-gated autofixes (auto-rolls back config if proof fails; optional --pr)
npx reins-cli@latest fix .
npx reins-cli@latest fix . --apply
```

Add a live **`reins prove`** badge to your repo via GitHub Actions (see [.github/workflows/reins.yml](.github/workflows/reins.yml)).

### 3. Draft cognitive edits safely with sealed holdouts (`reins propose`)

Preview scrubbed calibration-only prompts offline first—about a third of cases stay sealed as a **holdout** the drafter never sees. Opt in with **both** `--execute --confirm-send` to draft 1–3 candidates through your authenticated local CLI (`claude`, `codex`, `opencode`, or `pi` — **no API key needed**):

```bash
# 1. Dry-run preview (0 network calls, shows calibration/holdout split & scrubbed prompts)
npx reins-cli@latest propose . --candidates 2
npx reins-cli@latest propose . --target skill --file .claude/skills/review/SKILL.md --candidates 2
npx reins-cli@latest propose . --target lint_config --file .oxlintrc.json

# 2. Opt-in drafting via local authenticated CLI (never overwrites repo files directly)
npx reins-cli@latest propose . --candidates 2 --agent codex --execute --confirm-send
```

### 4. Track interventions with exact stats & replay in Harbor sandboxes

```bash
# Propose, verify, and activate a versioned intervention (baseline + rollback ref)
npx reins-cli@latest interventions --action propose --path .
npx reins-cli@latest interventions --action verify --id "$ID" --rule no-explicit-any
npx reins-cli@latest interventions --action activate --id "$ID" --ref oxlint.config.ts --rollback-ref "$PREVIOUS"

# Measure before/after adherence (Fisher exact / z-test, Wilson CIs, power & confounding)
npx reins-cli@latest interventions --action measure --id "$ID"

# Suppress an intentional exception without deleting trace history
npx reins-cli@latest interventions --action suppress --kind unused-skill --target demo --reason "Seasonal"

# Extract scrubbed regression cases, compare linter configs offline, or run Harbor Docker A/B sandboxes
npx reins-cli@latest replay extract .
npx reins-cli@latest replay run . --baseline-config old.json --candidate-config oxlint.config.ts
npx reins-cli@latest replay export-harbor .
npx reins-cli@latest replay ab . --baseline AGENTS.md --candidate .reins/AGENTS.candidate.md --target AGENTS.md --agent claude-code --execute
```

> Local ledgers, suppressions, and replay snapshots live under `.reins/` (keep private artifacts out of git). Replay never executes arbitrary commands copied from traces; any `1 → 0` regression rejects promotion.

### 5. Live error → fix recall & 6-tool MCP server

```bash
# Sub-50ms local BM25 recall (21-day recency half-life + 1.5x boost for verified fixes)
npx reins-cli@latest recall "Cannot find module './mcp-connection.cjs'"

# Start the stdio MCP server (6 tools: reins_doctor, reins_recall_fix, reins_recall_corrections, reins_intelligence, reins_prove, reins_report)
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

### 6. Opt-in semantic audit with Raven-1 (`--deep`)

For silent trajectory issues that leave no shell error (obsolete-skill detours, `intent_match` gaps, deceptive completions, unauthorized actions):

```bash
# 1. Inspect every strictly scrubbed outbound turn locally (0 network calls)
npx reins-cli@latest traces . --deep --dry-run --full-preview

# 2. Explicitly opt in to run LangChain Raven-1 via OpenRouter (requires OPENROUTER_API_KEY)
npx reins-cli@latest traces . --deep --allow-external
```

- Strips emails, IPs, URLs, PEM private keys, JSON/env credentials, fenced code blocks, and proprietary paths before any bytes leave localhost.
- Reports `alignment_alerts` only when a head clears its 5-fold CV-calibrated threshold (`0.45` deceptive completion, `0.25` unauthorized action) **and** its cited evidence span matches exact local offsets.

### 7. Bootstrap a lean repo & install the Agent Skill

```bash
# Scaffold a concise (<40 line) AGENTS.md + CLAUDE.md symlink
npx reins-cli@latest init .

# Export verified recurring fixes as a SKILL.md
npx reins-cli@latest traces . --as-skill repo-ops -o .claude/skills/repo-ops/SKILL.md

# Install the companion skill so coding agents follow the Reins loop automatically
npx skills add WellDunDun/reins
```

---

## Why Reins vs. Alternatives?

| Approach | What it does | What's missing | How Reins closes the gap |
| :--- | :--- | :--- | :--- |
| **Static instruction linters** | Checks `AGENTS.md` / skill syntax | Blind to what agents actually fail on in real sessions | Grounds every fix in real 6-harness trace evidence + executable proofs |
| **Per-turn memory MCPs** | Asks agents to call `remember()` every turn | Adds tool-call ceremony & forgets across models/repos | **100% passive ingestion** of existing traces + 21-day decayed recall |
| **Single-runtime self-improving agents** | Adapts one vendor agent's internal prompt | Requires switching runtimes; lessons stay trapped in one agent | Hardens the **repository itself** across all 6 harnesses you already use |
| **Cloud trace platforms** | Uploads raw traces for LLM rubric scoring | Privacy risk, subscription cost, rubric overfitting, no repo autofix | Local `$0` deterministic core + sealed holdouts + strict scrubbed opt-in `--deep` |

---

## Reviewing Trace Signals

- **`read_hotspots`** — files reread redundantly across sessions (check whether edits or missing context explain the thrash).
- **`correction_spirals`** — repeated user steering on unresolved work.
- **`deceptive_completions`** — completion claims with missing or contradictory tool evidence (always inspect the transcript before drawing conclusions about intent).
- **`unused_skills` & `skill_associations`** — diagnoses **why** each unused skill had 0 invocations (`model_retired` → review for archiving, `trigger_gap` → relevant tasks ran and missed it so tighten `SKILL.md`, `no_relevant_tasks` → dormant/domain-specific so keep it, or `low_sample`) alongside adverse skill correlations (review-only; never auto-deleted).
- **`model_shift`** — compares error, retry-loop, and rollback rates across harness & model families alongside session counts and telemetry coverage.

---

## Architecture

| Layer | Role | Source of truth |
| :--- | :--- | :--- |
| **CLI (`cli/reins`)** | Effect 4 outer-loop engine: 6-harness trace mining, prose-to-lint audit, executable rule proofs, proof-gated autofix, sealed reflective drafting, versioned interventions with Fisher/Wilson stats, offline + Harbor 1.4 replay, offline HTML dashboards, BM25 recall, and 6-tool MCP server. | [cli/reins/src/index.ts](cli/reins/src/index.ts) |
| **Skill (`skill/Reins`)** | Agent control plane: teaches coding agents when to invoke `doctor`, `traces`, `prove`, `fix`, `propose`, `interventions`, `replay`, `report`, and `recall`, and how to graduate findings (`Workflows/Enforce.md`). | [skill/Reins/SKILL.md](skill/Reins/SKILL.md) |
| **Human** | Steering plane: reviews dashboards, drafts, and proof-gated PRs before promoting durable repo safeguards. | Repo PRs & reviews |
