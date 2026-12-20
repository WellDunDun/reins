# Enforce Workflow (Prose & Traces → Deterministic Checks)

Use this workflow whenever `reins doctor .` reports `prose.enforceable.*`, `prose.duplicate-enforced`, or `traces.recurring-fix.*` findings—or whenever the operator corrects an agent a second time for the same mistake.

> **Core rule:** *If a fix can be structural, only use the structural fix. The prose instruction is the symptom.*

## 1. Harvest candidates

1. Run `reins doctor .` and `reins traces .` and parse the JSON output.
2. Collect:
   - `prose.duplicate-enforced` findings (prose restating an already-active linter/hook rule → **delete immediately**).
   - `prose.enforceable.*` findings (prose stating import bans, type/style bans, or destructive-command/secret guards that belong in code).
   - `verified` trace failures (`support_sessions >= 2`).

## 2. Enforce at the highest deterministic level

Pick the highest rung that makes the mistake impossible:

1. **Architecture:** Give state one owner, hide internals so the wrong import fails to resolve, delete legacy APIs agents would copy.
2. **Types:** Make the invalid state unrepresentable in the type system.
3. **Lint rule (`lint-or-type`):** Add a rule to the repo's linter (`biome.json`, `oxlint`, `eslint`, `ruff`) whose **error message explicitly names the approved replacement**. If legacy violations exist, ratchet the rule so only new violations fail.
4. **Hook or check script (`hook-or-script`):** Enforce repeatable build/codegen prerequisites in the check script itself, or guard commands/secrets with a Claude Code `PreToolUse`/`PostToolUse` hook or pre-commit hook.
5. **Behavior test:** Add a test covering the real failure mode.
6. **`AGENTS.md` last (`agents-md`):** Keep only irreducible judgment calls as a single concise line. Never keep machine/transport quirks (`local-recall`) in `AGENTS.md`.

## 3. Prove it fails, track it, then delete the prose

1. **Executably prove the rule works:** Run `reins prove . [--rule <kind>]` (or `reins_prove` MCP) and verify `proven: true` (the violating fixture fails with the named diagnostic and the compliant fixture passes).
2. **Track the intervention & check regressions:** Record the finding in `.reins/interventions.json` (`propose → verify → activate`) and run `reins replay extract .` / `reins replay run .` when comparing linter configs.
3. Run the repo's full check command locally (`test`, `lint`, `typecheck`).
4. **Delete the replaced prose line from `AGENTS.md` / `CLAUDE.md` / `.claude/rules/` / `.cursor/rules/` / `.opencode/rules/` completely.** Never leave duplicate prose beside an active lint rule or hook.
5. Re-run `reins doctor .` to confirm the finding is cleared, and later run `reins interventions --action measure --id "$ID"` to verify recurrence actually dropped.
