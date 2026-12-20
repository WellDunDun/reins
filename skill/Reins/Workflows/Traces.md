# Traces Workflow

Use `reins traces` to harvest empirical evidence from real Claude Code, Codex, Cursor, OpenCode, Antigravity, and Pi sessions for the current repository (worktrees are automatically rolled up to the canonical repo).

## Steps

1. Run `reins traces .` to inspect verified recurring error→recovery arcs, developer corrections, `AGENTS.md`/`README.md` doc-drift alerts, plus offline review-only pruning signals (`unused_skills`, `retry_loops`, `skill_associations`).
2. Focus on `evidence_state: "verified"` entries first (seen across ≥2 independent sessions outside a 5-minute retry window).
3. Graduate each verified entry according to `graduation_target`:
   - `lint-or-type`: enforce via type constraint or lint rule whose error names the replacement, prove it fails, and delete any replaced prose.
   - `hook-or-script`: add a deterministic check, build prerequisite, or hook.
   - `agents-md`: add one concise line to `AGENTS.md`.
   - `local-recall`: do not add to `AGENTS.md`; let `reins recall` / `reins mcp` serve it on demand.
4. Review offline pruning signals manually (never auto-delete):
   - `unused_skills`: installed skills with 0 invocations across ≥5 sessions.
   - `retry_loops`: ≥3 repeated tool failures in a session (even without recovery).
   - `skill_associations`: higher retry-loop/rollback rates when a skill is invoked vs. without it (correlation only).
5. When checking for **silent obsolete-skill detours** (sessions that succeeded without errors but wasted effort on ceremony):
   - First preview the strictly scrubbed payload locally (zero network calls): `reins traces . --deep --dry-run`.
   - Only after confirming no sensitive text remains, run live Raven-1 audit: `reins traces . --deep --allow-external` (requires `OPENROUTER_API_KEY`; defaults to ZDR-eligible `langchain/raven-1`).
6. Optionally export a Markdown runbook or skill: `reins traces . --as-skill <name> -o <path>`.

## Reviewing trace signals

Use `read_hotspots` to find files reread across sessions. Check whether edits or missing context explain the reads. Inspect `correction_spirals` for repeated steering on unresolved work. A `deceptive_completions` entry marks a verification claim with missing or contradictory tool evidence. Check the transcript before drawing conclusions about intent.

Compare `model_shift` rates alongside session counts and telemetry coverage. Task mix can differ by model. The optional live deep audit reports `alignment_alerts` only when a head reaches its CV-calibrated threshold (`0.45` for deceptive completion, `0.25` for unauthorized action) and a cited span matches the scrubbed transcript. Use `--deep --dry-run` for local payload inspection.
