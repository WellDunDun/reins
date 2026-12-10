# Doctor Workflow

Run `reins doctor .` (or `reins doctor . --no-traces` in CI) and parse the JSON output.

## Steps

1. Run `reins doctor <target>`.
2. Group findings by `category` (`instructions`, `mechanical`, `traces`) and prioritize `status: "fail"` before `status: "warn"`.
3. For `instructions.*` issues: repair broken local links, sync `CLAUDE.md` to `AGENTS.md`, or trim always-loaded prose.
4. For `mechanical.*` issues: add or wire deterministic linters, fast test+typecheck scripts, and lifecycle hooks instead of adding prose rules.
5. For `traces.*` issues: follow each finding's `graduation_target` (`hook-or-script` > `agents-md` > `local-recall`).
6. Re-run `reins doctor <target>` to verify failures are resolved.
