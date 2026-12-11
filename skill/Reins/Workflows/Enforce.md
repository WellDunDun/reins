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

## 3. Prove it fails, then delete the prose

1. **Verify the new check actually fails on a real violation** (or reproduces the real past mistake from the trace).
2. Run the repo's full check command locally (`test`, `lint`, `typecheck`).
3. **Delete the replaced prose line from `AGENTS.md` / `CLAUDE.md` / `.claude/rules/` completely.** Never leave duplicate prose beside an active lint rule or hook.
4. Re-run `reins doctor .` to confirm the finding is cleared.
