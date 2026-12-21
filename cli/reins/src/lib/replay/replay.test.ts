import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { HARNESS_NAMES } from "../types";
import type { HarnessName, TraceEpisode } from "../types";
import { diffReplayResults, extractReplayCases, loadReplayCases, runReplaySuite, saveReplayCases } from "./cases";

const repo = resolve(import.meta.dir, "../../../../..");
const scratch: Array<string> = [];
function temporaryRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "reins-cases-"));
  scratch.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of scratch.splice(0)) {rmSync(dir, { recursive: true, force: true });}
});

function episode(harness: HarnessName, error = "no-var", fix = "bun test"): TraceEpisode {
  const shared = { harness, project: "example", session_id: "same-id", timestamp: "2026-01-01T00:00:00Z" };
  return {
    ...shared, cwd: "/example", source_path: "private.jsonl", source_mtime_ms: 1, goal: "",
    read_efficiency: 1, total_reads: 0, redundant_reads: [], deceptive_completions: [], correction_spirals: 0,
    commands_run: [], files_touched: [], skills_invoked: [], rollback_events: [], timeline_turns: [],
    tool_count: 4, error_count: 3, corrections: [],
    recoveries: [{
      ...shared, arc_id: "arc", failed_tool: "Bash", failed_input: "npm run broken", error_signature: error,
      recovery_tool: "Shell", recovery_input: fix, recovery_outcome: "ok",
    }],
    retry_loops: [{
      ...shared, loop_id: "loop", tool_name: "Shell", command_snippet: "npm run broken",
      error_signature: error, repeat_count: 3,
    }],
  };
}

test("six harnesses merge by diagnostic and count each session once, without exporting private trace data", () => {
  const privateText = "alice@example.test 192.168.1.17 /Users/alice/private/app.ts ghp_abcdefghijklmnopqrstuvwxyz";
  const rows = HARNESS_NAMES.map((name) => ({
    ...episode(name, `error TS2322 ${privateText}`, `npm test && echo ${privateText}`),
    project: privateText,
  }));
  const cases = extractReplayCases([...rows, ...rows]);
  expect(cases).toHaveLength(2);
  expect(cases).toEqual(extractReplayCases(rows.toReversed()));
  for (const entry of cases) {
    expect(entry.source_harnesses).toEqual([...HARNESS_NAMES]);
    expect(entry.support_sessions).toBe(6);
    expect(entry.safe_offline_only).toBe(true);
    expect(entry.id).toMatch(/^case_[a-f0-9]+$/);
  }
  expect(cases.find((c) => c.kind === "lint-fixture")?.task.rule_kind).toBe("no-explicit-any");
  expect(JSON.stringify(cases)).not.toMatch(/alice|192\.168|app\.ts|ghp_|&& echo|same-id/);
  expect(extractReplayCases(rows, { maxCases: 1 })).toEqual(cases.slice(0, 1));
  expect(extractReplayCases(rows, { maxCases: 0 })).toEqual([]);
});

test("atomic private snapshot round-trips, replaces stale entries and rejects unsafe input", () => {
  const dir = join(temporaryRepo(), ".reins", "cases");
  expect(loadReplayCases(dir)).toEqual([]);
  const cases = extractReplayCases([episode("codex")]);
  saveReplayCases(cases, dir);
  expect(loadReplayCases(dir)).toEqual(cases);
  const path = join(dir, "cases.json");
  expect(statSync(path).mode & 0o777).toBe(0o600);
  saveReplayCases([{ ...cases[0], title: "mail person@private.test TOKEN=sensitive" }], dir);
  expect(readFileSync(path, "utf8")).not.toMatch(/person|private\.test|sensitive/);
  expect(loadReplayCases(dir)).toHaveLength(1);
  expect(readdirSync(dir)).toEqual(["cases.json"]);
  writeFileSync(path, JSON.stringify([{ ...cases[0], safe_offline_only: false }]));
  expect(() => loadReplayCases(dir)).toThrow("Invalid or unsafe replay case");
  const lint = cases.find((c) => c.kind === "lint-fixture");
  writeFileSync(path, JSON.stringify([{ ...lint, task: {
    ...lint?.task, violating_fixture: { filename: "../escape.js", content: "export var x = 1;" },
  } }]));
  expect(() => loadReplayCases(dir)).toThrow("Invalid or unsafe replay case");
});

test("real repository Oxlint exercises the violating and compliant sides of all four fixtures", () => {
  const rows = ["no-var", "no-console", "no-explicit-any", "no-unused-vars"].map((rule) => ({
    ...episode("pi", rule), session_id: rule,
  }));
  const cases = extractReplayCases(rows).filter((entry) => entry.kind === "lint-fixture");
  const report = runReplaySuite(cases, { targetDir: repo });
  expect(report.results.map((r) => r.reason).sort()).toEqual([
    "oxlint enforced no-console", "oxlint enforced no-explicit-any",
    "oxlint enforced no-unused-vars", "oxlint enforced no-var",
  ]);
  expect(report).toMatchObject({ total: 4, passed: 4, failed: 0, skipped: 0, pass_rate: 1 });
}, 30_000);

test("config override promotes a new catch and rejects even one regression alongside a gain", () => {
  const dir = temporaryRepo();
  const rows = [episode("codex"), episode("cursor", "no-console")];
  const cases = extractReplayCases(rows).filter((entry) => entry.kind === "lint-fixture");
  function run(name: string, rules: Record<string, string>) {
    const path = join(dir, name);
    writeFileSync(path, JSON.stringify({ rules }));
    return runReplaySuite(cases, { targetDir: repo, linterConfigOverride: path });
  }
  const baseline = run("baseline.json", {});
  const candidate = run("candidate.json", { "no-var": "error" });
  const mixed = run("mixed.json", { "no-console": "error" });
  expect(baseline.failed).toBe(2);
  expect(candidate.passed).toBe(1);
  expect(diffReplayResults(baseline, candidate)).toEqual({
    improved: 1, regressed: 0, unchanged: 1, net_delta: 1, verdict: "promote",
  });
  expect(diffReplayResults(candidate, baseline)).toMatchObject({ regressed: 1, verdict: "reject" });
  expect(diffReplayResults(candidate, mixed)).toMatchObject({ improved: 1, regressed: 1, verdict: "reject" });
  expect(diffReplayResults(candidate, candidate).verdict).toBe("neutral");
}, 30_000);

test("doc drift stays failed until both documents are fixed, without running the observed command", () => {
  const targetDir = temporaryRepo();
  const marker = join(targetDir, "marker");
  const agents = join(targetDir, "AGENTS.md");
  const readme = join(targetDir, "README.md");
  writeFileSync(agents, "Run `npm run broken`.");
  const rows = HARNESS_NAMES.map((name) => episode(name, "command not found", `touch ${marker}`));
  const cases = extractReplayCases(rows, { targetDir }).filter((c) => c.kind === "doc-drift-check");
  expect(cases).toHaveLength(1);
  expect(cases[0].source_harnesses).toEqual([...HARNESS_NAMES]);
  expect(runReplaySuite(cases, { targetDir }).failed).toBe(1);
  writeFileSync(readme, "npm run broken\n");
  writeFileSync(agents, "Run `npm run broken-fixed`.");
  expect(runReplaySuite(cases, { targetDir }).failed).toBe(1);
  writeFileSync(readme, "Run `pnpm run broken`.");
  expect(runReplaySuite(cases, { targetDir }).passed).toBe(1);
  expect(existsSync(marker)).toBe(false);
});

test("recurrence requires the expected recovery in each affected session", () => {
  const targetDir = temporaryRepo();
  const row = episode("claude-code", "test failed at line 17");
  const cases = extractReplayCases([row]).filter((c) => c.kind === "recovery-regression");
  const cachePath = join(targetDir, "trace-index.json");
  const run = (...episodes: Array<TraceEpisode>) => runReplaySuite(cases, { targetDir, cachePath, episodes });
  const recent = episode("pi", "test failed at line 38");
  expect(run().skipped).toBe(1);
  writeFileSync(cachePath, JSON.stringify({ version: 10, episodes: { row } }));
  expect(run().skipped).toBe(1);
  writeFileSync(cachePath, JSON.stringify({ version: 10, episodes: { row: { ...row, cwd: targetDir } } }));
  expect(run().passed).toBe(1);
  expect(run(recent).passed).toBe(1);
  expect(run(row, { ...recent, recoveries: [] }).failed).toBe(1);
  expect(run(episode("pi", "test failed at line 18", "npm test")).failed).toBe(1);
  rmSync(cachePath);
  expect(run({ ...recent, recoveries: [], retry_loops: [] }).passed).toBe(1);
});

test("skill guards track removal of unused skills and a lower adverse rate for an active skill", () => {
  const targetDir = temporaryRepo();
  for (const name of ["idle", "active"]) {
    const dir = join(targetDir, ".agents", "skills", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), "test");
  }
  const episodes = HARNESS_NAMES.map((name, i) => ({
    ...episode(name), skills_invoked: i < 2 ? ["active"] : [], retry_loops: [], rollback_events: i < 2 ? ["rollback"] : [],
  }));
  const cases = extractReplayCases(episodes, { targetDir }).filter((c) => c.kind === "skill-guard");
  expect(runReplaySuite(cases, { targetDir, episodes }).failed).toBe(2);
  rmSync(join(targetDir, ".agents", "skills", "idle"), { recursive: true });
  episodes[0].rollback_events = [];
  expect(runReplaySuite(cases, { targetDir, episodes }).passed).toBe(2);
});

test("all-project replay cannot borrow another project's failures or recoveries", () => {
  const targetDir = temporaryRepo();
  const one = episode("codex");
  const other = { ...episode("pi"), project: "other", recoveries: [] };
  const cases = extractReplayCases([one, other]).filter((c) => c.kind === "recovery-regression");
  const options = { targetDir, cachePath: join(targetDir, "cache"), allProjects: true };
  expect(cases).toHaveLength(2);
  expect(runReplaySuite(cases, { ...options, episodes: [one, other] })).toMatchObject({ passed: 1, failed: 1 });
  expect(runReplaySuite(cases, { ...options, episodes: [one] })).toMatchObject({ passed: 1, skipped: 1 });
});
