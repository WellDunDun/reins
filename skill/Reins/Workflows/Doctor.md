# Doctor Workflow

Run `reins doctor .` (or `reins doctor . --no-traces` in CI) and parse the JSON output.

## Steps

1. Run `reins doctor <target>`.
2. Group findings by `category` (`instructions`, `mechanical`, `traces`) and prioritize `status: "fail"` before `status: "warn"`.
3. For `instructions.*` issues: repair broken local links, sync `CLAUDE.md` to `AGENTS.md`, or trim always-loaded prose.
4. For `prose.duplicate-enforced` and `prose.enforceable.*` findings: switch to `Workflows/Enforce.md` — delete duplicate prose immediately, or convert enforceable prose into a lint rule / type / hook, prove it fails on a violation, and delete the prose.
5. For `mechanical.*` issues: add or wire deterministic linters, fast test+typecheck scripts, and lifecycle hooks instead of adding prose rules.
6. For `traces.*` issues: follow `Workflows/Enforce.md` and each finding's `graduation_target` (`lint-or-type` > `hook-or-script` > `agents-md` > `local-recall`).
7. Re-run `reins doctor <target>` to verify failures and warnings are resolved.
