# Traces Workflow

Use `reins traces` to harvest empirical evidence from real Claude Code and Codex sessions for the current repository (worktrees are automatically rolled up to the canonical repo).

## Steps

1. Run `reins traces .` to inspect verified recurring error→recovery arcs, developer corrections, and `AGENTS.md`/`README.md` doc-drift alerts.
2. Focus on `evidence_state: "verified"` entries first (seen across ≥2 independent sessions outside a 5-minute retry window).
3. Graduate each verified entry according to `graduation_target`:
   - `hook-or-script`: add a deterministic check, build prerequisite, or hook.
   - `agents-md`: add one concise line to `AGENTS.md`.
   - `local-recall`: do not add to `AGENTS.md`; let `reins recall` / `reins mcp` serve it on demand.
4. Optionally export a Markdown runbook or skill: `reins traces . --as-skill <name> -o <path>`.
