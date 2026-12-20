import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync,
  realpathSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { loadInterventions } from "../interventions/store";
import { runFix } from "./fix";
import type { CommandRunner } from "./fix";

const roots: Array<string> = [];
function repo(files: Record<string, string>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "reins-fix-")));
  roots.push(root);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  return root;
}

afterEach(() => {
  for (const path of roots.splice(0)) {rmSync(path, { recursive: true, force: true });}
});

function read(root: string, name: string): string {
  return readFileSync(join(root, name), "utf8");
}

function installOxlint(path: string): void {
  const bin = join(path, "node_modules/.bin");
  mkdirSync(bin, { recursive: true });
  symlinkSync(resolve(import.meta.dir, "../../../../../node_modules/.bin/oxlint"), join(bin, "oxlint"));
}

const pkg = JSON.stringify({ scripts: { test: "vitest", lint: "oxlint", typecheck: "tsc" } });
const agents = "AGENTS.md";
const claude = "CLAUDE.md";
const settings = ".claude/settings.json";
const lint = ".oxlintrc.json";
const instructions = "# Project\n- Never use var\n- Keep this.\n";
function fail(): never {throw new Error("unexpected command");}
const head = "a".repeat(40);

describe("runFix planning and adapters", () => {
  test("defaults to read-only preview, including cache, proof, git and ledger", () => {
    const files = { [agents]: instructions, "package.json": pkg, [lint]: "{}" };
    const path = repo(files);
    const result = runFix({ path, traces: true, createPr: true, gitRunner: fail, ghRunner: fail });
    expect(result.dry_run).toBe(true);
    expect(result.planned_fixes.map((f) => f.kind)).toEqual(["claude-symlink", "claude-hook", "prose-to-lint"]);
    expect(result.planned_fixes[2].files_touched).toEqual([lint, agents]);
    expect(result.applied_fixes).toEqual([]);
    expect(result.interventions_recorded).toBe(0);
    expect(result.skipped_fixes).toEqual([]);
    expect(result.manual_suggestions).toEqual([]);
    expect(readdirSync(path).sort()).toEqual(Object.keys(files).sort());
    for (const [name, content] of Object.entries(files)) {expect(read(path, name)).toBe(content);}
  });

  test("creates relative links, migrates adapter-only instructions and remains idempotent", () => {
    const path = repo({ [agents]: "# Root", "lib/CLAUDE.md": "# Nested" });
    const options = { path, apply: true, ledgerPath: "private/ledger.json" };
    expect(runFix(options).interventions_recorded).toBe(2);
    expect(readlinkSync(join(path, claude))).toBe(agents);
    expect(readlinkSync(join(path, "lib", claude))).toBe(agents);
    expect(read(path, "lib/AGENTS.md")).toBe("# Nested");
    expect(runFix(options).applied_fixes).toEqual([]);
    const ledger = join(path, "private/ledger.json");
    const original = readFileSync(ledger, "utf8");
    rmSync(join(path, claude));
    expect(runFix(options).interventions_recorded).toBe(0);
    expect(readFileSync(ledger, "utf8")).toBe(original);
  });

  test("preserves divergent adapters unless forced, and honors the ledger opt-out", () => {
    const path = repo({ [agents]: "canonical", [claude]: "custom" });
    const options = { path, apply: true, recordInterventions: false };
    expect(runFix(options).skipped_fixes.some((f) => f.reason.includes("--force"))).toBe(true);
    expect(read(path, claude)).toBe("custom");
    runFix({ ...options, force: true });
    expect(readlinkSync(join(path, claude))).toBe(agents);
    expect(existsSync(join(path, ".reins"))).toBe(false);
  });

  test("scaffolds the preferred check, merges JSON keys and leaves existing hooks alone", () => {
    const path = repo({ "package.json": pkg, "bun.lock": "" });
    const options = { path, apply: true };
    runFix(options);
    const hooks = { PostToolUse: [{ matcher: "Edit|Write|MultiEdit", hooks: [{ type: "command", command: "bun run typecheck" }] }] };
    expect(JSON.parse(read(path, settings))).toEqual({ hooks });
    const existing = { env: { LOG: "1" }, permissions: { allow: ["Read"] } };
    writeFileSync(join(path, settings), JSON.stringify(existing));
    runFix(options);
    expect(JSON.parse(read(path, settings))).toEqual({ ...existing, hooks });
    expect(runFix(options).planned_fixes).toEqual([]);
  });

  test("never clobbers invalid JSON or invalid hook structures", () => {
    for (const content of ["{ broken", "[]", '{"hooks":42}']) {
      const path = repo({ "package.json": pkg, [settings]: content });
      const report = runFix({ path, apply: true });
      expect(report.skipped_fixes[0].reason).toContain("Invalid JSON");
      expect(read(path, settings)).toBe(content);
    }
  });

  test("rejects escaped write paths before creating any files", () => {
    const outside = repo({});
    const path = repo({ [agents]: instructions, "package.json": pkg });
    for (const name of ["ledgerPath", "suppressionsPath"]) {
      expect(() => runFix({ path, apply: true, traces: true, [name]: join(outside, name) })).toThrow("outside");
    }
    symlinkSync(outside, join(path, ".claude"));
    expect(() => runFix({ path, apply: true })).toThrow("symlink");
    expect(readdirSync(outside)).toEqual([]);
    expect(existsSync(join(path, claude))).toBe(false);
  });
});

describe("proof-gated prose", () => {
  test("enables no-var, proves both fixtures with real Oxlint and tracks activation at HEAD", () => {
    const path = repo({ [agents]: instructions, [lint]: '{"rules":{"no-console":"error"}}' });
    installOxlint(path);
    const report = runFix({ path, apply: true, gitRunner: () => ({ status: 0, stdout: head + "\n" }) });
    const fix = report.applied_fixes.find((f) => f.kind === "prose-to-lint");
    expect(fix?.proof).toMatchObject({
      proven: true, violating_caught: true, compliant_passed: true, enforcer: "oxlint", rule_kind: "no-var",
    });
    expect(JSON.parse(read(path, lint))).toEqual({ rules: { "no-console": "error", "no-var": "error" } });
    expect(read(path, agents)).toBe("# Project\n- Keep this.\n");
    expect(report.interventions_recorded).toBe(2);
    const records = loadInterventions({ targetDir: path });
    const rule = records.find((r) => r.signature === "no-var");
    expect(rule).toMatchObject({ status: "active", rollback_ref: head, enforcement_ref: lint, proof: { proven: true } });
    expect(rule?.history.map((h) => h.status)).toEqual(["proposed", "verified", "active"]);
    expect(runFix({ path, apply: true }).applied_fixes).toEqual([]);
  });

  test("proves duplicates without rewriting config, preserving fences, other guidance and CRLF", () => {
    const kept = "# Guide\r\n~~~\r\nNever use var\r\n~~~\r\n- Never use var and preserve records.\r\n";
    const original = '{ "rules": {"no-var":"error","no-console":"error"} }';
    const path = repo({ [agents]: "- Never use var.\r\n" + kept + "Avoid console.log", [lint]: original });
    installOxlint(path);
    const result = runFix({ path, apply: true });
    expect(result.applied_fixes.filter((fix) => fix.proof?.proven)).toHaveLength(2);
    expect(read(path, agents)).toBe(kept);
    expect(read(path, lint)).toBe(original);
    expect(result.manual_suggestions).toHaveLength(1);
  });

  test("restores exact config bytes and preserves prose when new or duplicate proof fails", () => {
    for (const original of ['{ "rules": {} }\r\n', '{"rules":{"no-var":"error"}}']) {
      const path = repo({ [agents]: instructions, [lint]: original, "node_modules/.bin/oxlint": "not executable" });
      symlinkSync(agents, join(path, claude));
      const result = runFix({ path, apply: true });
      expect(result.skipped_fixes.find((f) => f.rule_kind === "no-var")).toMatchObject({
        reason: "Proof failed — prose preserved", proof: { proven: false },
      });
      expect(read(path, agents)).toBe(instructions);
      expect(read(path, lint)).toBe(original);
      expect(result.applied_fixes).toEqual([]);
      expect(existsSync(join(path, ".reins"))).toBe(false);
    }
  });

  test("keeps dynamic, absent and incompatible lint configuration review-only", () => {
    const path = repo({ [agents]: instructions });
    for (const file of ["", lint, "oxlint.config.ts"]) {
      if (file) {writeFileSync(join(path, file), file === lint ? '{"rules":false}' : "export default makeRules()");}
      const result = runFix({ path, apply: true });
      expect(result.manual_suggestions[0].path).toBe("AGENTS.md:2");
      expect(read(path, agents)).toBe(instructions);
    }
  });
});

describe("trace review and PR automation", () => {
  test("reports unused skill trigger gaps without changing skills or writing a trace cache", () => {
    const skill = ".claude/skills/stripe-billing/SKILL.md";
    const content = "---\nname: stripe-billing\ndescription: Stripe checkout invoices and webhook billing.\n---\n";
    const path = repo({ [skill]: content, "traces/first.jsonl": "" });
    for (let i = 0; i < 5; i++) {
      const event = { type: "user", sessionId: "session-" + i, cwd: path,
        message: { role: "user", content: "Fix Stripe checkout webhook billing for invoice " + i } };
      writeFileSync(join(path, "traces", i + ".jsonl"), JSON.stringify(event) + "\n");
    }
    const report = runFix({ path, traces: true, traceDir: "traces", cachePath: "index.json", apply: true });
    expect(report.manual_suggestions[0]).toMatchObject({ path: skill, reason: "trigger_gap" });
    expect(report.applied_fixes).toEqual([]);
    expect(read(path, skill)).toBe(content);
    expect(existsSync(join(path, "index.json"))).toBe(false);
  });

  test("commits clean tracked and freshly created fixes and returns the URL with proof in the body", () => {
    const path = repo({ [agents]: instructions, [lint]: "{}", "package.json": pkg, "unrelated.txt": "private" });
    installOxlint(path);
    const calls: Array<Array<string>> = [];
    const gitRunner: CommandRunner = (args, cwd) => {
      expect(cwd).toBe(path);
      calls.push(args);
      if (args[0] === "rev-parse") {return { status: 0, stdout: head };}
      if (args[0] === "ls-files") {return { status: 0, stdout: [lint, agents, ""].join("\0") };}
      return { status: 0, stdout: "" };
    };
    const url = "https://github.com/example/repo/pull/42";
    const ghRunner: CommandRunner = (args) => {
      expect(args.slice(0, 2)).toEqual(["pr", "create"]);
      expect(args.at(-1)).toContain("Verified by oxlint");
      expect(args.at(-1)).toContain("no-var");
      return { status: 0, stdout: url + "\n" };
    };
    const report = runFix({ path, apply: true, createPr: true, branchName: "fix/agent", gitRunner, ghRunner });
    expect(report.pr_url).toBe(url);
    expect(report.pr_excluded_files).toBeUndefined();
    expect(calls).toContainEqual(["checkout", "-b", "fix/agent"]);
    expect(calls).toContainEqual(["add", "--", claude, settings, lint, agents]);
    expect(calls).toContainEqual(["push", "-u", "origin", "fix/agent"]);
    const commit = calls.find(([command]) => command === "commit");
    expect(commit).toContain("--only");
    expect(commit?.slice(-5)).toEqual(["--", claude, settings, lint, agents]);
    expect(JSON.stringify(calls)).not.toContain(".reins");
    expect(JSON.stringify(calls)).not.toContain("unrelated.txt");
  });

  test("does not publish dirty files or create empty PRs", () => {
    const path = repo({ [agents]: "a", [claude]: "b" });
    const gitRunner: CommandRunner = ([command]) => {
      if (command === "ls-files") {return { status: 0, stdout: claude + "\0" };}
      if (command === "diff") {return { status: 0, stdout: claude + "\0" };}
      throw new Error("Unexpected git command");
    };
    const options = { path, apply: true, force: true, createPr: true, recordInterventions: false, gitRunner };
    expect(runFix(options).pr_excluded_files).toEqual([claude]);
    expect(runFix(options).pr_url).toBeUndefined();
  });
});

test("a dirty linter config prevents publishing all dependent removals in a shared instruction file", () => {
  const path = repo({ [agents]: "Never use var\nAvoid console.log\n", [lint]: '{"rules":{"no-var":"error"}}' });
  symlinkSync(agents, join(path, claude));
  installOxlint(path);
  const gitRunner: CommandRunner = ([command]) => {
    if (command === "ls-files") {return { status: 0, stdout: [agents, lint, ""].join("\0") };}
    if (command === "diff") {return { status: 0, stdout: lint + "\0" };}
    throw new Error("Unexpected publish");
  };
  const result = runFix({ path, apply: true, createPr: true, recordInterventions: false, gitRunner });
  expect(result.applied_fixes.filter((fix) => fix.proof?.proven)).toHaveLength(2);
  expect(result.pr_excluded_files?.sort()).toEqual([agents, lint].sort());
  expect(result.pr_url).toBeUndefined();
});

test("preserves the first proven edit when a subsequent rule fails its proof", () => {
  const path = repo({
    [agents]: "- Never use var\n- Avoid console.log\n",
    [lint]: '{"overrides":[{"files":["**/*.ts"],"rules":{"no-var":"off"}}]}',
  });
  installOxlint(path);
  const result = runFix({ path, apply: true });
  expect(result.applied_fixes.find((fix) => fix.rule_kind === "no-console")?.proof?.proven).toBe(true);
  expect(result.skipped_fixes.find((fix) => fix.rule_kind === "no-var")?.proof?.proven).toBe(false);
  expect(read(path, agents)).toBe("- Never use var\n");
  expect(JSON.parse(read(path, lint))).toMatchObject({ rules: { "no-console": "error" } });
  expect(read(path, lint)).not.toContain('"no-var": "error"');
});

test("preserves prose when a rule has scoped overrides or lives in a nested AGENTS.md", () => {
  const scopedPath = repo({
    [agents]: "# Project\n- Never use any.\n",
    [lint]: JSON.stringify({
      rules: { "typescript/no-explicit-any": "error" },
      overrides: [{ files: ["tests/**/*.ts"], rules: { "typescript/no-explicit-any": "off" } }],
    }),
  });
  installOxlint(scopedPath);
  const scoped = runFix({ path: scopedPath, apply: true });
  expect(scoped.applied_fixes.filter((fix) => fix.kind === "prose-to-lint")).toEqual([]);
  expect(scoped.manual_suggestions.some((s) => s.path === "AGENTS.md:2" && s.reason.includes("scoped overrides"))).toBe(true);
  expect(read(scopedPath, agents)).toBe("# Project\n- Never use any.\n");

  const nestedPath = repo({
    "packages/app/AGENTS.md": "- Never use var.\n",
    [lint]: '{"rules":{"no-var":"error"}}',
  });
  installOxlint(nestedPath);
  const nested = runFix({ path: nestedPath, apply: true });
  expect(nested.applied_fixes.filter((fix) => fix.kind === "prose-to-lint")).toEqual([]);
  expect(nested.manual_suggestions.some((s) => s.path === "packages/app/AGENTS.md:1")).toBe(true);
  expect(read(nestedPath, "packages/app/AGENTS.md")).toBe("- Never use var.\n");
});

test("keeps identical regular CLAUDE.md synchronized and blocks PRs when AGENTS.md is untracked", () => {
  const syncedPath = repo({
    [agents]: instructions,
    [claude]: instructions,
    [lint]: '{"rules":{"no-var":"error"}}',
  });
  installOxlint(syncedPath);
  const synced = runFix({ path: syncedPath, apply: true });
  const proseFix = synced.applied_fixes.find((f) => f.kind === "prose-to-lint");
  expect(proseFix?.files_touched).toEqual([agents, claude]);
  expect(read(syncedPath, agents)).toBe("# Project\n- Keep this.\n");
  expect(read(syncedPath, claude)).toBe("# Project\n- Keep this.\n");

  const untrackedPath = repo({ [agents]: "# Project\n- Keep this.\n" });
  const prResult = runFix({
    path: untrackedPath,
    apply: true,
    createPr: true,
    recordInterventions: false,
    gitRunner([command]) {
      if (command === "ls-files" || command === "diff") {return { status: 0, stdout: "" };}
      throw new Error("Unexpected publish");
    },
  });
  expect(prResult.pr_excluded_files).toEqual([claude]);
  expect(prResult.pr_url).toBeUndefined();
});

test("plans supported Biome rules and rolls back unsuccessful probes without changing existing settings", () => {
  const original = '{"linter":{"rules":{"recommended":false}}}';
  const prose = "Never use `any`\nPrefer const over let\nNo unused variables\n";
  const path = repo({ [agents]: prose, "biome.json": original, "node_modules/.bin/biome": "not executable" });
  const report = runFix({ path, apply: true });
  const skipped = report.skipped_fixes.filter((f) => f.kind === "prose-to-lint");
  expect(skipped.map((f) => f.rule_kind)).toEqual(["no-unused-vars", "prefer-const", "no-explicit-any"]);
  for (const fix of skipped) {expect(fix.proof).toMatchObject({ enforcer: "biome", proven: false });}
  expect(read(path, agents)).toBe(prose);
  expect(read(path, "biome.json")).toBe(original);
});
