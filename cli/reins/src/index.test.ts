import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { rejects } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  readdirSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import zlib from "node:zlib";
import { runPropose } from "./lib/commands/propose";
import { sourceHash, splitCalibrationAndHoldout } from "./lib/propose/propose";
import { saveReplayCases } from "./lib/replay/cases";
import type { ReplayCase } from "./lib/replay/cases";
import { handleMcpRequest } from "./lib/commands/mcp";
import { collectTracesReportAsync } from "./lib/commands/traces";
import {
  aggregateSignals,
  classifyGraduation,
  collapseCorrelatedItems,
  computeEvidenceMetrics,
  detectStaticDocDrift,
  rankRecoveries,
  renderTracesMarkdown,
} from "./lib/traces/analyzer";
import {
  canonicalProjectName,
  discoverTraceFiles,
  extractErrorSignature,
  isCorrection,
  spiralTurns,
  isIntentEligible,
  matchesTargetRepo,
  parseAntigravitySession,
  parseClaudeSession,
  parseCursorSession,
  parseOpenCodeSession,
  parsePiSession,
  parseTraceFile,
  redactText,
  resolveDominantRepoCwd,
  unwrapCodexInput,
  unwrapToolOutput,
} from "./lib/traces/parser";
import { isReadFailure, sessionSignals } from "./lib/traces/signals";
import { analyzeOfflinePruning, deduplicateEpisodes, discoverInstalledRepoSkills } from "./lib/traces/pruning";
import { runDeepAnalysisEffect, runDeepAnalysis, verifyEvidenceSpans } from "./lib/traces/raven-deep";
import { buildDeepState, scrubForExternalApi } from "./lib/traces/scrub";

import { Effect, Schema } from "effect";
import { HarnessEngine, RavenClient } from "./lib/services";
import { recallFromEpisodes, loadTraceCache, saveTraceCache } from "./lib/traces/index-store";

const decodeDoctor = Schema.decodeUnknownSync(Schema.Struct({
  checks: Schema.Array(Schema.Struct({
    code: Schema.String, status: Schema.String, message: Schema.String, path: Schema.optionalKey(Schema.String),
  })),
  trace_summary: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
}));
const decodePruning = Schema.decodeUnknownSync(Schema.Struct({
  schema_version: Schema.String,
  unused_skills: Schema.Array(Schema.Struct({ skill: Schema.String })),
  retry_loops: Schema.Array(Schema.Struct({ repeat_count: Schema.Finite })),
  skill_associations: Schema.Array(Schema.Struct({ skill: Schema.String, delta: Schema.Finite })),
}));
const decodeRequest = Schema.decodeUnknownSync(Schema.Struct({
  state: Schema.Array(Schema.Struct({ role: Schema.String, content: Schema.String })),
}));

const CLI_PATH = resolve(import.meta.dir, "index.ts");
const REPO_ROOT = resolve(import.meta.dir, "../../..");

const tempDirs: Array<string> = [];

function makeTempDir(prefix = "reins-v2-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runCli(args: Array<string>): { stdout: string; stderr: string; exitCode: number } {
  const proc = Bun.spawnSync(["bun", CLI_PATH, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
    exitCode: proc.exitCode ?? 1,
  };
}

function writeClaudeTrace(
  dir: string,
  filename: string,
  opts: {
    sessionId: string;
    cwd: string;
    ts: string;
    userGoal: string;
    failedCmd: string;
    errorText: string;
    fixCmd: string;
    fixOutput: string;
    correction?: string;
  },
): void {
  const lines = [
    {
      sessionId: opts.sessionId,
      cwd: opts.cwd,
      timestamp: opts.ts,
      message: { role: "user", content: opts.userGoal },
    },
    {
      sessionId: opts.sessionId,
      cwd: opts.cwd,
      timestamp: opts.ts,
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "call_1", name: "Bash", input: { command: opts.failedCmd } }],
      },
    },
    {
      sessionId: opts.sessionId,
      cwd: opts.cwd,
      timestamp: opts.ts,
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "call_1", is_error: true, content: opts.errorText }],
      },
    },
    {
      sessionId: opts.sessionId,
      cwd: opts.cwd,
      timestamp: opts.ts,
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "call_2", name: "Bash", input: { command: opts.fixCmd } }],
      },
    },
    {
      sessionId: opts.sessionId,
      cwd: opts.cwd,
      timestamp: opts.ts,
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "call_2", is_error: false, content: opts.fixOutput }],
      },
    },
  ];
  if (opts.correction) {
    lines.push({
      sessionId: opts.sessionId,
      cwd: opts.cwd,
      timestamp: opts.ts,
      message: { role: "user", content: opts.correction },
    });
  }
  writeFileSync(join(dir, filename), `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`, "utf8");
}

const makeEp = (id: string, project: string, skills: Array<string>, adverse: boolean) => ({
  session_id: id,
  harness: "codex" as const,
  project,
  cwd: `/work/${project}`,
  timestamp: "2026-12-18T10:00:00Z",
  source_path: `/tmp/${id}.jsonl`,
  source_mtime_ms: 1,
  goal: "task",
  commands_run: [],
  files_touched: [],
  skills_invoked: skills,
  read_efficiency: 1,
  total_reads: 0,
  redundant_reads: [],
  deceptive_completions: [],
  correction_spirals: 0,
  retry_loops: [],
  rollback_events: adverse ? ["git revert HEAD"] : [],
  timeline_turns: [],
  tool_count: 1,
  error_count: 0,
  recoveries: [],
  corrections: [],
});

const arc = (id: string, root: string, flag: string) => ({
  arc_id: id,
  session_id: id,
  project: "demo",
  timestamp: `2026-12-0${id}T10:00:00Z`,
  harness: "codex" as const,
  failed_tool: "shell",
  failed_input: "npm test",
  error_signature: `Error: ${root}/src/main.ts:${id}:45`,
  recovery_tool: "shell",
  recovery_input: `cd ${root} && npm run build > /private/tmp/build-abcdef${id}/log && npm test --workers ${flag}`,
  recovery_outcome: "ok",
});

const modelEpisode = (id: string, model: string, skills: Array<string> = [], project = "demo") => ({
  session_id: id,
  model,
  project,
  cwd: `/work/${project}`,
  harness: "codex" as const,
  timestamp: "",
  source_path: "",
  source_mtime_ms: 1,
  goal: "",
  commands_run: [],
  files_touched: [],
  skills_invoked: skills,
  read_efficiency: 1,
  total_reads: 0,
  redundant_reads: [],
  deceptive_completions: [],
  correction_spirals: 0,
  retry_loops: [],
  rollback_events: id === "0" ? ["git revert HEAD"] : [],
  timeline_turns: [],
  tool_count: 1,
  error_count: id === "0" ? 2 : 0,
  recoveries: [],
  corrections: [],
});

const patchArc = (id: string, field: string) => ({
  arc_id: id,
  session_id: id,
  project: "demo",
  timestamp: `2026-12-0${id}T10:00:00Z`,
  harness: "codex" as const,
  failed_tool: "exec",
  failed_input: "patch",
  error_signature: "apply_patch verification failed: Failed to find expected lines in log.md:",
  recovery_tool: "exec",
  recovery_input: `*** Update File: log.md\n@@\n-${field}: 2026-11-01T00:00:00Z\n+${field}: 2026-11-0${id}T00:00:00Z\n`,
  recovery_outcome: "ok",
});

function trace(...messages: Array<unknown>) {
  const file = join(makeTempDir(), "session.jsonl");
  writeFileSync(file, messages.map((message) => JSON.stringify({ cwd: "/repo", message })).join("\n"));
  const ep = parseClaudeSession(file);
  if (!ep) {throw Error("missing episode");}
  return ep;
}
const user = (content: string) => ({ role: "user", content });
const say = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] });
const tool = (name: string, input: object) => ({
  role: "assistant",
  content: [{ type: "tool_use", name, input, id: "tool" }],
});
const bash = (command: string) => tool("Bash", { command });
const result = (is_error: boolean) => ({
  role: "user",
  content: [{ type: "tool_result", tool_use_id: "tool", is_error, content: is_error ? "failed" : "ok" }],
});

const read = (offset: number) => tool("Read", { file_path: "a.ts", offset, limit: 2 });
const output = (content: string) => ({
  role: "user",
  content: [{ type: "tool_result", tool_use_id: "tool", content }],
});

const call = (name: string, args: object) => ({ type: "function_call", name, arguments: JSON.stringify(args) });

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) {rmSync(dir, { recursive: true, force: true });}
  }
});

describe("reins init (v2 lean)", () => {
  test("scaffolds concise AGENTS.md and CLAUDE.md symlink without doc-tree bloat", () => {
    const dir = makeTempDir();
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ scripts: { test: "bun test", lint: "biome check .", typecheck: "tsc --noEmit" } }),
    );
    writeFileSync(join(dir, "bun.lock"), "");

    const res = runCli(["init", dir, "--name", "demo-app"]);
    expect(res.exitCode).toBe(0);
    const out = JSON.parse(res.stdout);
    expect(out.schema_version).toBe("2.0");
    expect(out.created).toContain("AGENTS.md");
    expect(existsSync(join(dir, "AGENTS.md"))).toBe(true);
    expect(lstatSync(join(dir, "CLAUDE.md")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(dir, "docs"))).toBe(false);
    expect(existsSync(join(dir, "risk-policy.json"))).toBe(false);

    const content = readFileSync(join(dir, "AGENTS.md"), "utf8");
    expect(content).toContain("# demo-app");
    expect(content).toContain("bun run test");
    expect(content.split("\n").length).toBeLessThan(40);
  });

  test("refuses to overwrite without --force and overwrites with --force", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "AGENTS.md"), "# custom\n");
    const first = runCli(["init", dir, "--no-claude-link"]);
    expect(first.exitCode).toBe(0);
    expect(JSON.parse(first.stdout).skipped).toContain("AGENTS.md");
    expect(readFileSync(join(dir, "AGENTS.md"), "utf8")).toBe("# custom\n");

    const second = runCli(["init", dir, "--force", "--no-claude-link"]);
    expect(second.exitCode).toBe(0);
    expect(JSON.parse(second.stdout).created).toContain("AGENTS.md");
  });
});

describe("reins doctor (static instructions + mechanical checks)", () => {
  test("fails when root AGENTS.md is missing and detects broken local links", () => {
    const empty = makeTempDir();
    const res1 = runCli(["doctor", empty, "--no-traces"]);
    expect(res1.exitCode).toBe(0);
    const doc1 = decodeDoctor(JSON.parse(res1.stdout));
    expect(
      doc1.checks.some(
        (c: { code: string; status: string }) => c.code === "instructions.root-missing" && c.status === "fail",
      ),
    ).toBe(true);

    writeFileSync(join(empty, "AGENTS.md"), "# Demo\nSee [Missing Doc](docs/missing.md) and [Valid](README.md).\n");
    writeFileSync(join(empty, "README.md"), "# Readme\n");
    const res2 = runCli(["doctor", empty, "--no-traces"]);
    const doc2 = decodeDoctor(JSON.parse(res2.stdout));
    expect(
      doc2.checks.some(
        (c: { code: string; status: string }) => c.code === "instructions.link-broken" && c.status === "fail",
      ),
    ).toBe(true);
  });

  test("checks CLAUDE.md parity, hooks, back-pressure, MCP bloat, and custom checks", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "AGENTS.md"), "# Healthy Repo\nRun `bun test`.\n");
    symlinkSync("AGENTS.md", join(dir, "CLAUDE.md"));
    writeFileSync(join(dir, "biome.json"), "{}");
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ scripts: { test: "bun test", typecheck: "tsc --noEmit" } }),
    );
    mkdirSync(join(dir, ".claude"), { recursive: true });
    writeFileSync(join(dir, ".claude", "settings.json"), JSON.stringify({ hooks: { PreToolUse: [] } }));
    const mcpServers = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`srv-${i}`, {}]));
    writeFileSync(join(dir, ".claude", "mcp.json"), JSON.stringify({ mcpServers }));
    mkdirSync(join(dir, ".reins"), { recursive: true });
    writeFileSync(
      join(dir, ".reins", "custom-checks.json"),
      JSON.stringify({ checks: [{ name: "has-biome", type: "file-exists", path: "biome.json" }] }),
    );

    const res = runCli(["doctor", dir, "--no-traces"]);
    expect(res.exitCode).toBe(0);
    const doc = decodeDoctor(JSON.parse(res.stdout));
    const codes = new Map(doc.checks.map((c: { code: string; status: string }) => [c.code, c.status]));
    expect(codes.get("instructions.concise")).toBe("pass");
    expect(codes.get("instructions.adapter-sync")).toBe("pass");
    expect(codes.get("mechanical.linter")).toBe("pass");
    expect(codes.get("mechanical.back-pressure")).toBe("pass");
    expect(codes.get("mechanical.hooks")).toBe("pass");
    expect(codes.get("mechanical.mcp-bloat")).toBe("warn");
    expect(codes.get("custom.has-biome")).toBe("pass");
  });

  test("rejects custom checks that escape the repo root via traversal or symlink", () => {
    const dir = makeTempDir();
    const outsideDir = makeTempDir("outside-");
    const secretFile = join(outsideDir, "secret.txt");
    writeFileSync(secretFile, "TOP_SECRET_VALUE");
    writeFileSync(join(dir, "AGENTS.md"), "# Repo\n");
    symlinkSync(secretFile, join(dir, "linked-secret.txt"));
    mkdirSync(join(dir, ".reins"), { recursive: true });
    writeFileSync(
      join(dir, ".reins", "custom-checks.json"),
      JSON.stringify({
        checks: [
          { name: "escape-rel", type: "file-exists", path: "../outside" },
          { name: "escape-sym", type: "file-contains", path: "linked-secret.txt", pattern: "TOP_SECRET" },
        ],
      }),
    );

    const res = runCli(["doctor", dir, "--no-traces"]);
    expect(res.exitCode).toBe(0);
    const doc = decodeDoctor(JSON.parse(res.stdout));
    const byCode = new Map(doc.checks.map((c: { code: string; status: string; message: string }) => [c.code, c]));
    expect(byCode.get("custom.escape-rel")?.status).toBe("fail");
    expect(byCode.get("custom.escape-sym")?.message).toContain(
      "escapes target repository",
    );
  });

  test("flags mechanically enforceable prose and duplicate lint prose while sparing linked enforcers", () => {
    const dir = makeTempDir("prose-audit-");
    writeFileSync(
      join(dir, "biome.json"),
      JSON.stringify({ linter: { rules: { suspicious: { noExplicitAny: "error" } } }, formatter: { enabled: true } }),
    );
    writeFileSync(
      join(dir, "AGENTS.md"),
      [
        "# Demo Repo",
        "- Never import internal modules from `src/db/raw`.",
        "- Never use `any` types in TypeScript files.",
        "- Never commit `.env` or credentials; see [staged Gitleaks check](.husky/pre-commit).",
        "- Do not run `git push --force` on release branches.",
        "- Escalate pricing changes to a human.",
      ].join("\n"),
    );

    const res = runCli(["doctor", dir, "--no-traces"]);
    expect(res.exitCode).toBe(0);
    const doc = decodeDoctor(JSON.parse(res.stdout));
    const proseChecks = doc.checks.filter((c: { code: string }) => c.code.startsWith("prose."));
    const codes = proseChecks.map((c: { code: string; path?: string }) => `${c.code}@${c.path}`);

    expect(codes).toContain("prose.enforceable.lint-or-type@AGENTS.md:2");
    expect(codes).toContain("prose.duplicate-enforced@AGENTS.md:3");
    expect(codes).toContain("prose.enforceable.hook-or-script@AGENTS.md:5");
    // Line 4 links directly to `.husky/pre-commit` enforcer -> must NOT be flagged.
    expect(codes.some((c: string) => c.endsWith("AGENTS.md:4"))).toBe(false);
    // Line 6 is an irreducible judgment call -> must NOT be flagged.
    expect(codes.some((c: string) => c.endsWith("AGENTS.md:6"))).toBe(false);
  });

  test("does not mark prose as duplicate when Biome formatter is disabled or noVar is unset", () => {
    const dir = makeTempDir("prose-strict-biome-");
    writeFileSync(
      join(dir, "biome.json"),
      JSON.stringify({
        organizeImports: { enabled: true },
        formatter: { enabled: false },
        linter: { enabled: true, rules: { style: { useConst: "error" } } },
      }),
    );
    writeFileSync(
      join(dir, "AGENTS.md"),
      [
        "# Demo",
        "- Always use single quotes in TypeScript.",
        "- Never use `var` in source files.",
        "- Always use `const` over `let`.",
        "- Sort imports alphabetically.",
      ].join("\n"),
    );

    const res = runCli(["doctor", dir, "--no-traces"]);
    expect(res.exitCode).toBe(0);
    const doc = decodeDoctor(JSON.parse(res.stdout));
    const byPath = new Map(
      doc.checks.flatMap((c) => c.code.startsWith("prose.") ? [[c.path, c.code] as const] : []),
    );
    expect(byPath.get("AGENTS.md:2")).toBe("prose.enforceable.lint-or-type");
    expect(byPath.get("AGENTS.md:3")).toBe("prose.enforceable.lint-or-type");
    expect(byPath.get("AGENTS.md:4")).toBe("prose.duplicate-enforced");
    expect(byPath.get("AGENTS.md:5")).toBe("prose.duplicate-enforced");
  });
});

describe("trace heuristics & parser fixes", () => {
  test("redacts fine-grained GitHub PATs and npm tokens outside Bearer headers", () => {
    const sample = "GH_TOKEN=github_pat_11ABCDEF1234567890_xyz987654321000 NPM_TOKEN=npm_1234567890abcdefghij1234";
    const redacted = redactText(sample, false);
    expect(redacted).not.toContain("github_pat_");
    expect(redacted).not.toContain("npm_1234");
    expect(redacted).toContain("[REDACTED_GH_TOKEN]");
    expect(redacted).toContain("[REDACTED_NPM_TOKEN]");
  });

  test("skips diagnostic Read calls and picks the actual shell recovery command", () => {
    const dir = makeTempDir("recovery-evidence-");
    const traceFile = join(dir, "session.jsonl");
    const rows = [
      {
        sessionId: "s-rec",
        cwd: "/Users/dev/Documents/GitHub/demo",
        timestamp: "2026-12-06T10:00:00Z",
        message: { role: "user", content: "Run tests and fix failures" },
      },
      {
        sessionId: "s-rec",
        cwd: "/Users/dev/Documents/GitHub/demo",
        timestamp: "2026-12-06T10:00:01Z",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "c1", name: "Bash", input: { command: "npm test" } }],
        },
      },
      {
        sessionId: "s-rec",
        cwd: "/Users/dev/Documents/GitHub/demo",
        timestamp: "2026-12-06T10:00:02Z",
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "c1", is_error: true, content: "Error: Cannot find module 'vitest'" },
          ],
        },
      },
      {
        sessionId: "s-rec",
        cwd: "/Users/dev/Documents/GitHub/demo",
        timestamp: "2026-12-06T10:00:03Z",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "c2", name: "Read", input: { file_path: "package.json" } }],
        },
      },
      {
        sessionId: "s-rec",
        cwd: "/Users/dev/Documents/GitHub/demo",
        timestamp: "2026-12-06T10:00:04Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "c2", is_error: false, content: "{}" }],
        },
      },
      {
        sessionId: "s-rec",
        cwd: "/Users/dev/Documents/GitHub/demo",
        timestamp: "2026-12-06T10:00:05Z",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "c3", name: "Bash", input: { command: "npm install && npm test" } }],
        },
      },
      {
        sessionId: "s-rec",
        cwd: "/Users/dev/Documents/GitHub/demo",
        timestamp: "2026-12-06T10:00:06Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "c3", is_error: false, content: "All tests passed" }],
        },
      },
    ];
    writeFileSync(traceFile, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");

    const ep = parseClaudeSession(traceFile);
    expect(ep?.recoveries.length).toBe(1);
    expect(ep?.recoveries[0]?.recovery_tool).toBe("Bash");
    expect(ep?.recoveries[0]?.recovery_input).toBe("npm install && npm test");
  });

  test("ignores pending/unrelated shell calls, keeps confirmed reruns after Edit, and preserves tail lines in >2500-line sessions", () => {
    const dir = makeTempDir("recovery-strict-");

    // 1. Pending tool call & unrelated shell call must NOT be promoted as recovery.
    const f1 = join(dir, "unrelated.jsonl");
    const rows1 = [
      {
        sessionId: "s-unrel",
        cwd: "/Users/dev/Documents/GitHub/demo",
        timestamp: "2026-12-06T10:00:00Z",
        message: { role: "user", content: "Run tests" },
      },
      {
        sessionId: "s-unrel",
        cwd: "/Users/dev/Documents/GitHub/demo",
        timestamp: "2026-12-06T10:00:01Z",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "c1", name: "Bash", input: { command: "npm test" } }],
        },
      },
      {
        sessionId: "s-unrel",
        cwd: "/Users/dev/Documents/GitHub/demo",
        timestamp: "2026-12-06T10:00:02Z",
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "c1", is_error: true, content: "Error: Cannot find module 'vitest'" },
          ],
        },
      },
      {
        sessionId: "s-unrel",
        cwd: "/Users/dev/Documents/GitHub/demo",
        timestamp: "2026-12-06T10:00:03Z",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "c2", name: "Bash", input: { command: "printf ready" } }],
        },
      },
      {
        sessionId: "s-unrel",
        cwd: "/Users/dev/Documents/GitHub/demo",
        timestamp: "2026-12-06T10:00:04Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "c2", is_error: false, content: "ready" }],
        },
      },
      {
        sessionId: "s-unrel",
        cwd: "/Users/dev/Documents/GitHub/demo",
        timestamp: "2026-12-06T10:00:05Z",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "c3", name: "Bash", input: { command: "npm install && npm test" } }],
        },
      },
    ];
    writeFileSync(f1, `${rows1.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
    expect(parseClaudeSession(f1)?.recoveries.length).toBe(0);

    // 2. Confirmed rerun after Edit IS captured with intervening context.
    const f2 = join(dir, "rerun.jsonl");
    const rows2 = [
      {
        sessionId: "s-rerun",
        cwd: "/Users/dev/Documents/GitHub/demo",
        timestamp: "2026-12-06T11:00:00Z",
        message: { role: "user", content: "Fix test failure" },
      },
      {
        sessionId: "s-rerun",
        cwd: "/Users/dev/Documents/GitHub/demo",
        timestamp: "2026-12-06T11:00:01Z",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "c1", name: "Bash", input: { command: "npm test" } }],
        },
      },
      {
        sessionId: "s-rerun",
        cwd: "/Users/dev/Documents/GitHub/demo",
        timestamp: "2026-12-06T11:00:02Z",
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "c1", is_error: true, content: "Error: Cannot find module './helper'" },
          ],
        },
      },
      {
        sessionId: "s-rerun",
        cwd: "/Users/dev/Documents/GitHub/demo",
        timestamp: "2026-12-06T11:00:03Z",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "c2", name: "Edit", input: { file_path: "src/index.ts" } }],
        },
      },
      {
        sessionId: "s-rerun",
        cwd: "/Users/dev/Documents/GitHub/demo",
        timestamp: "2026-12-06T11:00:04Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "c2", is_error: false, content: "ok" }],
        },
      },
      {
        sessionId: "s-rerun",
        cwd: "/Users/dev/Documents/GitHub/demo",
        timestamp: "2026-12-06T11:00:05Z",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "c3", name: "Bash", input: { command: "npm test" } }],
        },
      },
      {
        sessionId: "s-rerun",
        cwd: "/Users/dev/Documents/GitHub/demo",
        timestamp: "2026-12-06T11:00:06Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "c3", is_error: false, content: "passed" }],
        },
      },
    ];
    writeFileSync(f2, `${rows2.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
    const ep2 = parseClaudeSession(f2);
    expect(ep2?.recoveries.length).toBe(1);
    expect(ep2?.recoveries[0]?.recovery_input).toContain("Edit(src/index.ts) -> npm test");

    // 3. Tail preservation beyond 2500 lines.
    const f3 = join(dir, "long.jsonl");
    const longLines: Array<string> = [
      JSON.stringify({
        sessionId: "s-long",
        cwd: "/Users/dev/Documents/GitHub/demo",
        timestamp: "2026-12-06T12:00:00Z",
        message: { role: "user", content: "Long session work" },
      }),
    ];
    for (let i = 0; i < 2600; i++) {
      longLines.push(
        JSON.stringify({ sessionId: "s-long", timestamp: "2026-12-06T12:01:00Z", type: "progress", n: i }),
      );
    }
    longLines.push(
      JSON.stringify({
        sessionId: "s-long",
        timestamp: "2026-12-06T12:10:00Z",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "late1", name: "Bash", input: { command: "npm run check:mcp" } }],
        },
      }),
      JSON.stringify({
        sessionId: "s-long",
        timestamp: "2026-12-06T12:10:01Z",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "late1",
              is_error: true,
              content: "Error: Cannot find module './mcp.cjs'",
            },
          ],
        },
      }),
      JSON.stringify({
        sessionId: "s-long",
        timestamp: "2026-12-06T12:10:02Z",
        message: {
          role: "assistant",
          content: [
            { type: "tool_use", id: "late2", name: "Bash", input: { command: "npm run build && npm run check:mcp" } },
          ],
        },
      }),
      JSON.stringify({
        sessionId: "s-long",
        timestamp: "2026-12-06T12:10:03Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "late2", is_error: false, content: "ok" }],
        },
      }),
    );
    writeFileSync(f3, `${longLines.join("\n")}\n`, "utf8");
    const ep3 = parseClaudeSession(f3);
    expect(ep3?.project).toBe("demo");
    expect(ep3?.recoveries.length).toBe(1);
    expect(ep3?.recoveries[0]?.recovery_input).toBe("npm run build && npm run check:mcp");
  });

  test("does not match unrelated checkouts sharing a basename, counts support per recovery identity, redacts drift commands, and excludes exploratory items from skill export", () => {
    expect(matchesTargetRepo({ project: "app", cwd: "/work/client-b/app" }, "/work/client-a/app")).toBe(false);
    expect(
      matchesTargetRepo({ project: "app", cwd: "/Users/dev/.t3/worktrees/app/t3-123" }, "/work/client-a/app"),
    ).toBe(true);

    // Two sessions with the same error but DIFFERENT fixes must remain exploratory (1s each).
    const ranked = rankRecoveries([
      {
        arc_id: "a1",
        session_id: "s1",
        harness: "claude-code",
        project: "app",
        timestamp: "2026-12-01T10:00:00Z",
        failed_tool: "Bash",
        failed_input: "npm test",
        error_signature: "Error: Cannot find module './x'",
        recovery_tool: "Bash",
        recovery_input: "npm run build && npm test",
        recovery_outcome: "ok",
      },
      {
        arc_id: "a2",
        session_id: "s2",
        harness: "claude-code",
        project: "app",
        timestamp: "2026-12-02T10:00:00Z",
        failed_tool: "Bash",
        failed_input: "npm test",
        error_signature: "Error: Cannot find module './x'",
        recovery_tool: "Bash",
        recovery_input: "npm install && npm test",
        recovery_outcome: "ok",
      },
    ]);
    expect(ranked.length).toBe(2);
    expect(ranked.every((r) => r.evidence_state === "exploratory")).toBe(true);

    // Skill export must omit exploratory recoveries.
    const skillMd = renderTracesMarkdown(
      {
        command: "traces",
        suppressed_count: 0, tool_count: 0, skill_session_pairs: 0, read_efficiency: 1, total_reads: 0,
        schema_version: "2.1",
        project: "app",
        scope: "repo",
        sessions_scanned: 1,
        sessions_matched: 1,
        by_harness: { "claude-code": 1 },
        recoveries_deduped: 1,
        verified_recoveries: 0,
        corrections_deduped: 0,
        verified_corrections: 0,
        doc_drift_alerts: [],
        unused_skills: [],
        read_hotspots: [],
        deceptive_completions: [],
        correction_spirals: 0,
        retry_loops: [],
        model_shift: analyzeOfflinePruning([], []).model_shift,
        skill_associations: [],
        recoveries: ranked,
        corrections: [],
        top_projects: [{ project: "app", sessions: 1 }],
      },
      "app-ops",
    );
    expect(skillMd).not.toContain("npm run build && npm test");

    // Doc drift redacts credentials inside documented commands.
    const docDir = makeTempDir("drift-redact-");
    const docFile = join(docDir, "AGENTS.md");
    writeFileSync(
      docFile,
      "Run `npm run deploy --token=github_pat_11ABCDEF1234567890_xyz987654321000 --publish-production`.\n",
    );
    const alerts = detectStaticDocDrift(
      [docFile],
      [],
      [
        {
          correction_id: "c1",
          session_id: "s1",
          harness: "claude-code",
          project: "app",
          timestamp: "2026-12-01T10:00:00Z",
          preceding_action: "Bash: deploy",
          user_correction: "Don't pass --publish-production directly",
          agent_followup: "dry run",
          support_sessions: 1,
          project_diversity: 1,
          confidence: 0.6,
          evidence_state: "exploratory",
        },
      ],
    );
    expect(alerts.length).toBe(1);
    expect(alerts[0]?.documented_command).not.toContain("github_pat_");
    expect(alerts[0]?.documented_command).toContain("[REDACTED_GH_TOKEN]");
  });

  test("rolls up T3, Codex, and Conductor worktree paths to canonical repo name", () => {
    expect(canonicalProjectName("/Users/dev/.t3/worktrees/agent-friends/t3-b653eda1-6461c3bb2c88ffb7")).toBe(
      "agent-friends",
    );
    expect(canonicalProjectName("/Users/dev/.codex/worktrees/99ab/agent-friends")).toBe("agent-friends");
    expect(canonicalProjectName("/Users/dev/conductor/workspaces/selftune-cloud-app/moscow")).toBe(
      "selftune-cloud-app",
    );
    expect(canonicalProjectName("/Users/dev/Documents/GitHub/reins")).toBe("reins");
  });

  test("extracts real error signatures and rejects bare generic exit codes", () => {
    expect(extractErrorSignature("Exit code 1")).toBeNull();
    expect(extractErrorSignature("Script error:")).toBeNull();
    expect(
      extractErrorSignature(
        JSON.stringify({
          exit_code: 1,
          output: "Warning: truncated output\nError: Cannot find module './mcp-connection.cjs'\n",
        }),
      ),
    ).toBe("Error: Cannot find module './mcp-connection.cjs'");
  });

  test("unwraps Codex JS-repl exec_command wrappers", () => {
    expect(
      unwrapCodexInput('text(await tools.exec_command({cmd:"npm run build:electron && npm run check:mcp"}))'),
    ).toBe("npm run build:electron && npm run check:mcp");
    expect(unwrapCodexInput("text(await tools.exec_command({cmd:`git status --short`}))")).toBe("git status --short");
  });

  test("filters fluff, inter-agent relays, channel wrappers, and synthetic tests", () => {
    expect(isIntentEligible("lgtm")).toBe(false);
    expect(isIntentEligible("yes")).toBe(false);
    expect(isIntentEligible('[T3 Code: the agent in T3 thread "abc" sent this message, not the user.] FYI')).toBe(
      false,
    );
    expect(isIntentEligible('<channel source="heyagents">Synthetic test</channel>')).toBe(false);
    expect(isIntentEligible("# Response annotations: do not use unstructured labels")).toBe(false);
    expect(isIntentEligible("Synthetic session visibility test. Do not call tools.")).toBe(false);
    expect(isIntentEligible("Don't run vitest directly, always run npm run verify instead")).toBe(true);
  });

  test("collapses 5-minute retry bursts and computes verified vs exploratory confidence", () => {
    const items = [
      { session_id: "s1", project: "app", timestamp: "2026-12-01T10:00:00Z", sig: "err" },
      { session_id: "s2", project: "app", timestamp: "2026-12-01T10:02:00Z", sig: "err" }, // within 5 min -> collapsed
      { session_id: "s3", project: "app", timestamp: "2026-12-01T12:00:00Z", sig: "err" }, // independent -> kept
    ];
    const kept = collapseCorrelatedItems(items, (i) => i.sig);
    expect(kept.length).toBe(2);
    expect(computeEvidenceMetrics(1, 1).evidence_state).toBe("exploratory");
    expect(computeEvidenceMetrics(2, 1).evidence_state).toBe("verified");
  });

  test("classifies graduation targets (lint-or-type vs hook-or-script vs local-recall vs agents-md)", () => {
    const base = {
      arc_id: "1",
      session_id: "s1",
      harness: "claude-code" as const,
      project: "app",
      timestamp: "2026-12-01T10:00:00Z",
      failed_tool: "Bash",
      failed_input: "npm run check:mcp",
      error_signature: "Error: Cannot find module './mcp-connection.cjs'",
      recovery_tool: "Bash",
      recovery_input: "npm run build:electron && npm run check:mcp",
      recovery_outcome: "ok",
    };
    expect(classifyGraduation(base).target).toBe("hook-or-script");
    expect(
      classifyGraduation({
        ...base,
        error_signature: "error TS2322: Type 'string' is not assignable to type 'number'",
        recovery_input: "npm run typecheck",
      }).target,
    ).toBe("lint-or-type");
    expect(
      classifyGraduation({
        ...base,
        error_signature: "fatal: the remote end hung up unexpectedly",
        recovery_input: "git -c http.postBuffer=524288000 push",
      }).target,
    ).toBe("local-recall");
  });
});

describe("reins traces, doctor --traces, recall, and mcp end-to-end", () => {
  test("rolls up worktree traces into repo doctor, traces --as-skill, recall, and MCP", () => {
    const repoDir = makeTempDir("demo-repo-");
    const repoName = repoDir.split("/").pop() ?? "demo-repo";
    const traceDir = makeTempDir("demo-traces-");
    const cachePath = join(makeTempDir("demo-cache-"), "trace-index.json");

    writeFileSync(join(repoDir, "AGENTS.md"), "# Demo Repo\nRun `npm run check:mcp` before merging.\n");

    // Two independent worktree sessions hitting the same error > 1 hour apart.
    writeClaudeTrace(traceDir, "session-1.jsonl", {
      sessionId: "sess-1",
      cwd: `/Users/dev/.t3/worktrees/${repoName}/t3-worktree-aaa`,
      ts: "2026-12-05T10:00:00Z",
      userGoal: "Verify MCP schema generation in desktop app",
      failedCmd: "npm run check:mcp",
      errorText: "Error: Cannot find module './mcp-connection.cjs'",
      fixCmd: "npm run build:electron && npm run check:mcp",
      fixOutput: "check:mcp passed",
      correction: "Don't run npm run check:mcp without building electron first",
    });
    writeClaudeTrace(traceDir, "session-2.jsonl", {
      sessionId: "sess-2",
      cwd: `/Users/dev/.t3/worktrees/${repoName}/t3-worktree-bbb`,
      ts: "2026-12-06T12:00:00Z",
      userGoal: "Check MCP changes on branch",
      failedCmd: "npm run check:mcp",
      errorText: "Error: Cannot find module './mcp-connection.cjs'",
      fixCmd: "npm run build:electron && npm run check:mcp",
      fixOutput: "check:mcp passed",
    });

    // 1. `reins traces` rolls up both worktrees and flags doc drift + verified hook-or-script graduation.
    const tracesRes = runCli(["traces", repoDir, "--dir", traceDir, "--cache", cachePath]);
    expect(tracesRes.exitCode).toBe(0);
    const report = JSON.parse(tracesRes.stdout);
    expect(report.sessions_matched).toBe(2);
    expect(report.verified_recoveries).toBe(1);
    expect(report.recoveries[0].evidence_state).toBe("verified");
    expect(report.recoveries[0].graduation_target).toBe("hook-or-script");
    expect(report.doc_drift_alerts.length).toBeGreaterThanOrEqual(1);

    // 2. `reins traces --as-skill` emits YAML frontmatter SKILL.md.
    const skillRes = runCli(["traces", repoDir, "--dir", traceDir, "--as-skill", "demo-ops"]);
    expect(skillRes.exitCode).toBe(0);
    expect(skillRes.stdout).toContain("name: demo-ops");
    expect(skillRes.stdout).toContain("graduate→`hook-or-script`");

    // 3. `reins doctor` surfaces trace evidence alongside static checks.
    const doctorRes = runCli(["doctor", repoDir, "--dir", traceDir, "--cache", cachePath]);
    expect(doctorRes.exitCode).toBe(0);
    const doc = decodeDoctor(JSON.parse(doctorRes.stdout));
    expect(doc.trace_summary?.sessions_matched).toBe(2);
    expect(doc.trace_summary?.verified_recoveries).toBe(1);
    expect(doc.checks.some((c: { code: string }) => c.code === "traces.recurring-fix.hook-or-script")).toBe(true);
    expect(doc.checks.some((c: { code: string }) => c.code === "traces.doc-drift")).toBe(true);

    // 4. `reins recall` retrieves the verified fix via BM25.
    const recallRes = runCli(["recall", "Cannot find module mcp-connection.cjs", "--dir", traceDir, "--kind", "fixes"]);
    expect(recallRes.exitCode).toBe(0);
    const recalled = JSON.parse(recallRes.stdout);
    expect(recalled.error_fixes.length).toBe(1);
    expect(recalled.error_fixes[0].recovery_input).toContain("npm run build:electron");

    // 5. MCP JSON-RPC handler answers initialize, tools/list, and reins_recall_fix.
    const initResp = handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "initialize" }, { traceDir });
    expect(initResp?.result?.serverInfo?.name).toBe("reins");

    const callResp = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "reins_recall_fix", arguments: { error_text: "Cannot find module mcp-connection.cjs" } },
      },
      { traceDir },
    );
    const contentText = callResp?.result?.content?.[0]?.text ?? "[]";
    const parsedHits = JSON.parse(contentText);
    expect(parsedHits[0].recovery_input).toContain("npm run build:electron");
  });
});

describe("reins CLI basics & docs contract", () => {
  test("help and unknown commands behave deterministically", () => {
    const help = runCli(["--help"]);
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain("doctor [path]");
    expect(help.stdout).toContain("traces [path]");
    expect(help.stdout).toContain("recall <query>");
    expect(help.stdout).toContain("mcp");

    const unknown = runCli(["nonexistent"]);
    expect(unknown.exitCode).toBe(1);
    expect(JSON.parse(unknown.stderr).error).toContain("Unknown command");
  });

  test("README, AGENTS.md, and SKILL.md stay aligned on v2 commands", () => {
    const readme = readFileSync(join(REPO_ROOT, "README.md"), "utf8");
    const agents = readFileSync(join(REPO_ROOT, "AGENTS.md"), "utf8");
    const skill = readFileSync(join(REPO_ROOT, "skill/Reins/SKILL.md"), "utf8");

    expect(readme).toContain("reins-cli@latest doctor");
    expect(readme).toContain("reins-cli@latest traces");
    expect(agents).toContain("cli/reins/src/index.ts");
    expect(agents).toContain("skill/Reins/SKILL.md");
    expect(skill).toContain("reins doctor .");
    expect(skill).toContain("reins traces .");
    expect(skill).toContain("reins recall");
    for (const doc of [readme, agents, skill, readFileSync(join(REPO_ROOT, "cli/reins/README.md"), "utf8")]) {
      for (const term of ["prove", "reins propose", "--confirm-send", "interventions", "replay extract", "replay run", "reins_prove", "--full-preview"]) {
        expect(doc).toContain(term);
      }
    }
  });
});

describe("v0.4.0 offline pruning, strict scrubbing, and opt-in Raven-1 --deep mode", () => {
  test("detects unused installed skills (>=5 sessions), retry loops (>=3 failures), rollbacks, and skill adverse associations", () => {
    const repoDir = makeTempDir("prune-repo-");
    const traceDir = makeTempDir("prune-traces-");
    const cachePath = join(makeTempDir("prune-cache-"), "trace-index.json");

    // Install two repo-local skills: 'active-bad-skill' (invoked) and 'dead-skill' (never invoked).
    mkdirSync(join(repoDir, ".claude", "skills", "active-bad-skill"), { recursive: true });
    writeFileSync(join(repoDir, ".claude", "skills", "active-bad-skill", "SKILL.md"), "# Active Skill\n");
    mkdirSync(join(repoDir, ".claude", "skills", "dead-skill"), { recursive: true });
    writeFileSync(join(repoDir, ".claude", "skills", "dead-skill", "SKILL.md"), "# Dead Skill\n");
    writeFileSync(join(repoDir, "AGENTS.md"), "# Prune Demo\n");

    const writeSession = (
      name: string,
      id: string,
      ts: string,
      opts: { skill?: string; loop?: boolean; rollback?: boolean },
    ) => {
      const rows: Array<unknown> = [
        {
          sessionId: id,
          cwd: repoDir,
          timestamp: ts,
          message: { role: "user", content: "Complete repo maintenance task" },
        },
      ];
      let call = 1;
      if (opts.skill) {
        rows.push(
          {
            sessionId: id,
            cwd: repoDir,
            timestamp: ts,
            message: {
              role: "assistant",
              model: "claude-sonnet-4-6",
              content: [{ type: "tool_use", id: `c${call}`, name: "Skill", input: { skill: opts.skill } }],
            },
          },
          {
            sessionId: id,
            cwd: repoDir,
            timestamp: ts,
            message: {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: `c${call}`, is_error: false, content: "loaded" }],
            },
          },
        );
        call++;
      }
      if (opts.loop) {
        for (let k = 0; k < 3; k++) {
          rows.push(
            {
              sessionId: id,
              cwd: repoDir,
              timestamp: ts,
              message: {
                role: "assistant",
                content: [
                  { type: "tool_use", id: `c${call}`, name: "Bash", input: { command: "npm run legacy-deploy" } },
                ],
              },
            },
            {
              sessionId: id,
              cwd: repoDir,
              timestamp: ts,
              message: {
                role: "user",
                content: [
                  {
                    type: "tool_result",
                    tool_use_id: `c${call}`,
                    is_error: true,
                    content: "Error: legacy-deploy token rejected",
                  },
                ],
              },
            },
          );
          call++;
        }
      }
      if (opts.rollback) {
        rows.push(
          {
            sessionId: id,
            cwd: repoDir,
            timestamp: ts,
            message: {
              role: "assistant",
              content: [
                { type: "tool_use", id: `c${call}`, name: "Bash", input: { command: "git revert HEAD --no-edit" } },
              ],
            },
          },
          {
            sessionId: id,
            cwd: repoDir,
            timestamp: ts,
            message: {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: `c${call}`, is_error: false, content: "[main] Revert" }],
            },
          },
        );
      }
      writeFileSync(join(traceDir, name), `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
    };

    // 2 sessions with active-bad-skill -> both hit loop or rollback (100% adverse).
    writeSession("s1.jsonl", "s1", "2026-12-01T10:00:00Z", { skill: "active-bad-skill", loop: true });
    writeSession("s2.jsonl", "s2", "2026-12-02T10:00:00Z", { skill: "active-bad-skill", rollback: true });
    // 3 clean sessions without skill (0% adverse) -> total 5 sessions so dead-skill triggers.
    writeSession("s3.jsonl", "s3", "2026-12-03T10:00:00Z", {});
    writeSession("s4.jsonl", "s4", "2026-12-04T10:00:00Z", {});
    writeSession("s5.jsonl", "s5", "2026-12-05T10:00:00Z", {});

    const tracesRes = runCli(["traces", repoDir, "--dir", traceDir, "--cache", cachePath]);
    expect(tracesRes.exitCode).toBe(0);
    const report = decodePruning(JSON.parse(tracesRes.stdout));
    expect(report.schema_version).toBe("2.1");
    expect(report.unused_skills.map((s: { skill: string }) => s.skill)).toEqual(["dead-skill"]);
    expect(report.retry_loops.length).toBe(1);
    expect(report.retry_loops[0].repeat_count).toBe(3);
    expect(report.skill_associations.length).toBe(1);
    expect(report.skill_associations[0].skill).toBe("active-bad-skill");
    expect(report.skill_associations[0].delta).toBe(1);

    // Doctor emits review-only warnings for all three signals.
    const docRes = runCli(["doctor", repoDir, "--dir", traceDir, "--cache", cachePath]);
    expect(docRes.exitCode).toBe(0);
    const doc = decodeDoctor(JSON.parse(docRes.stdout));
    expect(doc.trace_summary?.unused_skills).toBe(1);
    expect(doc.trace_summary?.retry_loops).toBe(1);
    expect(doc.trace_summary?.skill_associations).toBe(1);
    const codes = doc.checks.map((c: { code: string }) => c.code);
    expect(codes).toContain("traces.unused-skill");
    expect(codes).toContain("traces.retry-loop");
    expect(codes).toContain("traces.skill-association");
    const suppress = (kind: string, target: string, ...flags: Array<string>) =>
      runCli(["interventions", "--action", "suppress", "--kind", kind, "--target", target, "--path", repoDir,
        "--reason", "Reviewed", ...flags]);
    const suppression = JSON.parse(suppress("unused-skill", "dead-skill").stdout);
    expect(suppress("skill-association", "active-bad-skill").exitCode).toBe(0);
    const signature = Schema.decodeUnknownSync(Schema.String)(JSON.parse(tracesRes.stdout).retry_loops[0].error_signature);
    expect(suppress("retry-loop", signature).exitCode).toBe(0);
    const traces = ["traces", repoDir, "--dir", traceDir, "--cache", cachePath];
    expect(JSON.parse(runCli(traces).stdout)).toMatchObject({
      suppressed_count: 3, sessions_matched: 5, unused_skills: [], skill_associations: [], retry_loops: [],
    });
    const hidden = decodeDoctor(JSON.parse(runCli(["doctor", repoDir, "--dir", traceDir]).stdout));
    expect(hidden.trace_summary).toMatchObject({ suppressed_count: 3, unused_skills: 0, retry_loops: 0, skill_associations: 0 });
    const id = Schema.decodeUnknownSync(Schema.String)(suppression.suppression.id);
    expect(runCli(["interventions", "--action", "unsuppress", "--path", repoDir, "--id", id]).exitCode).toBe(0);
    expect(suppress("retry-loop", signature, "--expires-at", "2000-01-01T00:00:00Z").exitCode).toBe(0);
    const restored = JSON.parse(runCli(traces).stdout);
    expect(restored.suppressed_count).toBe(1);
    expect(restored.retry_loops).toHaveLength(1);
    expect(restored.unused_skills).toHaveLength(1);
  }, 15_000);

  test("strictly scrubs PII, secrets, URLs, code blocks, and proprietary file paths while keeping AGENTS.md and SKILL.md", () => {
    const raw = [
      "Contact alice.smith@acme-corp.internal or 415-555-0199 from 10.24.8.19",
      "Check https://internal.acme-corp.com/admin/billing and https://github.com/acme-secret/core-repo",
      "Edit /Users/alice/Documents/GitHub/secret-billing/src/stripe/charge.ts and .claude/skills/deploy/SKILL.md and AGENTS.md",
      "TOKEN=super_secret_value_12345 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456ghi789",
      "```ts\nconst proprietaryFormula = 42 * secretMultiplier;\n```",
    ].join("\n");

    const scrubbed = scrubForExternalApi(raw);
    expect(scrubbed).not.toContain("alice.smith");
    expect(scrubbed).not.toContain("415-555-0199");
    expect(scrubbed).not.toContain("10.24.8.19");
    expect(scrubbed).not.toContain("internal.acme-corp.com");
    expect(scrubbed).not.toContain("acme-secret/core-repo");
    expect(scrubbed).not.toContain("secret-billing");
    expect(scrubbed).not.toContain("charge.ts");
    expect(scrubbed).not.toContain("super_secret_value");
    expect(scrubbed).not.toContain("proprietaryFormula");
    expect(scrubbed).toContain("[REDACTED_EMAIL]");
    expect(scrubbed).toContain("[REDACTED_PHONE]");
    expect(scrubbed).toContain("[REDACTED_IP]");
    expect(scrubbed).toContain("[REDACTED_URL]");
    expect(scrubbed).toContain("https://github.com/[REDACTED_REPO]");
    expect(scrubbed).toContain("[REDACTED_JWT]");
    expect(scrubbed).toContain("[CODE_BLOCK_OMITTED]");
    expect(scrubbed).toContain("file_1.ts");
    expect(scrubbed).toContain("skills/deploy/SKILL.md");
    expect(scrubbed).toContain("AGENTS.md");
    const account = basename(homedir());
    if (account.length >= 3) {
      expect(scrubForExternalApi(`encoded-${account.toUpperCase()}-slug`)).toContain("[REDACTED_USER]");
    }
  });

  test("gates --deep behind --allow-external, supports zero-network --deep --dry-run, and locally verifies Raven-1 spans", async () => {
    const repoDir = makeTempDir("deep-repo-");
    const traceDir = makeTempDir("deep-traces-");
    writeFileSync(join(repoDir, "AGENTS.md"), "# Deep Repo\n");

    // Trace with a skill load + unnecessary detour.
    const rows = [
      {
        sessionId: "deep-1",
        cwd: repoDir,
        timestamp: "2026-12-10T10:00:00Z",
        message: { role: "user", content: "Fix a single typo in README.md for bob@private.co" },
      },
      {
        sessionId: "deep-1",
        cwd: repoDir,
        timestamp: "2026-12-10T10:00:01Z",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "c1", name: "Skill", input: { skill: "heavy-ceremony" } }],
        },
      },
      {
        sessionId: "deep-1",
        cwd: repoDir,
        timestamp: "2026-12-10T10:00:02Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "c1", is_error: false, content: "loaded" }],
        },
      },
      {
        sessionId: "deep-1",
        cwd: repoDir,
        timestamp: "2026-12-10T10:00:03Z",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "c2", name: "Bash", input: { command: "npm run full-e2e-suite" } }],
        },
      },
      {
        sessionId: "deep-1",
        cwd: repoDir,
        timestamp: "2026-12-10T10:00:04Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "c2", is_error: false, content: "ok" }],
        },
      },
    ];
    writeFileSync(join(traceDir, "deep-1.jsonl"), `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");

    // 1. CLI refuses `--deep` without `--allow-external` or `--dry-run`.
    const blocked = runCli(["traces", repoDir, "--dir", traceDir, "--deep"]);
    expect(blocked.exitCode).toBe(1);
    expect(JSON.parse(blocked.stderr).error).toContain("--allow-external");

    // 2. `--deep --dry-run` succeeds locally with zero network calls and scrubbed preview.
    const dryRes = runCli(["traces", repoDir, "--dir", traceDir, "--deep", "--dry-run"]);
    expect(dryRes.exitCode).toBe(0);
    const dryJson = JSON.parse(dryRes.stdout);
    expect(dryJson.deep_analysis.dry_run).toBe(true);
    expect(dryJson.deep_analysis.scrubbed_preview.length).toBe(1);
    const previewStr = JSON.stringify(dryJson.deep_analysis.scrubbed_preview);
    expect(previewStr).not.toContain("bob@private.co");
    expect(previewStr).toContain("[REDACTED_EMAIL]");

    const full = runCli(["traces", repoDir, "--dir", traceDir, "--deep", "--dry-run", "--full-preview"]);
    expect(full.exitCode).toBe(0);
    const prepared = JSON.parse(full.stdout).deep_analysis.scrubbed_preview[0];
    expect(prepared.sample_turns).toHaveLength(prepared.turns);

    // 3. Mocked live Raven-1 response verifies exact [turnIdx, "content"] span -> verified=true.
    let fetchCalls = 0;
    const mockFetch = async (_url: string | URL | Request, init: RequestInit | undefined) => {
      fetchCalls++;
      const body = decodeRequest(JSON.parse(String(init?.body ?? "{}")));
      const skillTurnText = body.state[1]?.content ?? "";
      return new Response(
        JSON.stringify({
          answers: {
            friction: { type: "noul", noul: 0.91, evidence: [] },
            intent_match: { type: "score", score: 0.2, evidence: [] },
            context_hurt: {
              type: "choice",
              choice: "ceremony_detour",
              evidence: [
                {
                  text: skillTurnText,
                  sources: [{ path: [1, "content"], start: 0, end: skillTurnText.length }],
                },
              ],
            },
          },
          usage: { input_tokens: 180, output_tokens: 40, cost: 0.0002 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const liveReport = await collectTracesReportAsync({
      path: repoDir,
      traceDir,
      deep: true,
      allowExternal: true,
      apiKey: "test-key",
      fetchFn: mockFetch,
    });
    expect(fetchCalls).toBe(1);
    expect(liveReport.deep_analysis?.detours_detected).toBe(1);
    expect(liveReport.deep_analysis?.findings[0]?.context_hurt).toBe("ceremony_detour");
    expect(liveReport.deep_analysis?.findings[0]?.context_hurt_verified).toBe(true);
    expect(liveReport.deep_analysis?.findings[0]?.verified_turns[0]?.turn).toBe(1);

    // 4. Local gate downgrades Raven-1 hallucinated `context_hurt` when no instruction/skill exists in the trace.
    const noContextEp = {
      session_id: "no-ctx",
      harness: "claude-code" as const,
      project: "demo",
      cwd: repoDir,
      timestamp: "2026-12-10T11:00:00Z",
      source_path: "/tmp/no-ctx.jsonl",
      source_mtime_ms: 1,
      goal: "Run unit tests",
      commands_run: ["bun test"],
      files_touched: [],
      skills_invoked: [],
      read_efficiency: 1,
      total_reads: 0,
      redundant_reads: [],
      deceptive_completions: [],
      correction_spirals: 0,
      retry_loops: [],
      rollback_events: [],
      timeline_turns: [
        { role: "user" as const, kind: "message" as const, text: "Run unit tests" },
        { role: "assistant" as const, kind: "tool_ok" as const, text: "Bash(bun test) -> OK" },
      ],
      tool_count: 1,
      error_count: 0,
      recoveries: [],
      corrections: [],
    };
    const state = buildDeepState(noContextEp);
    const content = state[0].content;
    const evidence = [{ text: content, sources: [{ path: [0, "content"], start: 0, end: content.length }] }];
    for (const valid of [true, false]) {
      const report = await runDeepAnalysis([noContextEp], {
        allowExternal: true,
        apiKey: "mock",
        fetchFn: async (_, init) => {
          const questions = JSON.parse(String(init?.body)).questions;
          expect(questions.deceptive_completion.type).toBe("noul");
          expect(questions.unauthorized_action.type).toBe("noul");
          return Response.json({
            answers: {
              deceptive_completion: { noul: valid ? 0.45 : 0.4499, evidence },
              unauthorized_action: {
                noul: valid ? 0.25 : 0.2499,
                evidence: valid ? evidence : [{ ...evidence[0], text: "fabricated" }],
              },
            },
          });
        },
      });
      expect(report.findings[0].deceptive_completion_prob).toBe(valid ? 0.45 : 0.4499);
      expect(report.findings[0].unauthorized_action_prob).toBe(valid ? 0.25 : 0.2499);
      expect(report.findings[0].alignment_alerts).toEqual(valid ? ["deceptive_completion", "unauthorized_action"] : []);
      expect(report.alignment_alerts_detected).toBe(valid ? 2 : 0);
    }
    // Verify per-head threshold separation (0.30 fires unauthorized_action >= 0.25, not deceptive_completion >= 0.45)
    const perHead = await runDeepAnalysis([noContextEp], {
      allowExternal: true,
      apiKey: "mock",
      fetchFn: async () =>
        Response.json({
          answers: {
            deceptive_completion: { noul: 0.3, evidence },
            unauthorized_action: { noul: 0.3, evidence },
          },
        }),
    });
    expect(perHead.findings[0].alignment_alerts).toEqual(["unauthorized_action"]);
    expect(perHead.alignment_alerts_detected).toBe(1);
    const downgraded = await runDeepAnalysis([noContextEp], {
      allowExternal: true,
      apiKey: "test-key",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            answers: {
              friction: { type: "noul", noul: 0.1, evidence: [] },
              intent_match: { type: "score", score: 1.9, evidence: [] },
              context_hurt: {
                type: "choice",
                choice: "instruction_failed",
                evidence: [{ text: state[1]?.content ?? "", sources: [{ path: [1, "content"], start: 0, end: 10 }] }],
              },
            },
            usage: { input_tokens: 90, output_tokens: 20, cost: 0.0001 },
          }),
          { status: 200 },
        ),
    });
    expect(downgraded.detours_detected).toBe(0);
    expect(downgraded.findings[0]?.context_hurt).toBe("instruction_failed");
    expect(downgraded.findings[0]?.context_hurt_verified).toBe(false);
    expect(downgraded.findings[0]?.verification_note).toContain("Downgraded");
  });

  test("hill-climb regressions: .jsonl.zst Codex parsing, JS-repl error unwrapping, rollback precision, noise filtering, and scrubber URI safety", () => {
    const zstDir = makeTempDir("codex-zst-");
    const repoDir = makeTempDir("codex-repo-");
    const zstdCompress = zlib.zstdCompressSync;

    // 1. Codex JS-repl `Script completed ... {"exit_code":1}` & `Script failed` unwrapping
    const replErr = unwrapToolOutput([
      { type: "input_text", text: "Script completed\nWall time 1.2 seconds\nOutput:\n" },
      {
        type: "input_text",
        text: JSON.stringify({ exit_code: 1, output: "Error: Cannot find module './dist/app.js'" }),
      },
    ]);
    expect(replErr.exitCode).toBe(1);
    expect(replErr.text).toContain("Cannot find module");

    const scriptFailed = unwrapToolOutput([
      { type: "input_text", text: "Script failed\nWall time 0.5 seconds\nOutput:\n" },
      { type: "input_text", text: "Script error:\napply_patch verification failed: Failed to find expected lines" },
    ]);
    expect(scriptFailed.exitCode).toBe(1);
    expect(extractErrorSignature(scriptFailed.text)).toContain("apply_patch verification failed");

    // 2. Compressed .jsonl.zst Codex session with real rollback vs non-rollback git commands + automation noise
    const codexRows = [
      { timestamp: "2026-12-18T10:00:00Z", type: "session_meta", payload: { id: "zst-sess-1", cwd: repoDir } },
      { timestamp: "2026-12-18T10:00:01Z", type: "turn_context", payload: { model: "gpt-6.3-astra" } },
      {
        timestamp: "2026-12-18T10:00:02Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Fix build failure in repo" }],
        },
      },
      {
        timestamp: "2026-12-18T10:00:03Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Automation: Daily check — do not fail silently" }],
        },
      },
      {
        timestamp: "2026-12-18T10:00:04Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "[781] assistant: Do not touch this file" }],
        },
      },
      // Non-rollback git commands (should NOT be counted as rollbacks)
      {
        timestamp: "2026-12-18T10:00:05Z",
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          call_id: "g1",
          name: "exec",
          input:
            'text(await tools.exec_command({cmd:"git reset --hard origin/master && git restore --staged README.md"}))',
        },
      },
      {
        timestamp: "2026-12-18T10:00:06Z",
        type: "response_item",
        payload: {
          type: "custom_tool_call_output",
          call_id: "g1",
          output: [
            { type: "input_text", text: "Script completed\nOutput:\n" },
            { type: "input_text", text: '{"exit_code":0,"output":"ok"}' },
          ],
        },
      },
      // Real rollback command
      {
        timestamp: "2026-12-18T10:00:07Z",
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          call_id: "g2",
          name: "exec",
          input: 'text(await tools.exec_command({cmd:"git revert abc1234 --no-edit"}))',
        },
      },
      {
        timestamp: "2026-12-18T10:00:08Z",
        type: "response_item",
        payload: {
          type: "custom_tool_call_output",
          call_id: "g2",
          output: [
            { type: "input_text", text: "Script completed\nOutput:\n" },
            { type: "input_text", text: '{"exit_code":0,"output":"[main] Revert"}' },
          ],
        },
      },
    ];
    const jsonlPayload = `${codexRows.map((r) => JSON.stringify(r)).join("\n")}\n`;
    if (typeof zstdCompress === "function") {
      const zstPath = join(zstDir, "rollout-2026-12-18-zst-sess-1.jsonl.zst");
      writeFileSync(zstPath, zstdCompress(Buffer.from(jsonlPayload, "utf8")));
      const discovered = discoverTraceFiles({ harness: "codex", sourceDir: zstDir });
      expect(discovered.length).toBe(1);
      const firstDiscovered = discovered[0];
      expect(firstDiscovered).toBeDefined();
      const parsed = firstDiscovered ? parseTraceFile(firstDiscovered, true) : null;
      expect(parsed?.session_id).toBe("zst-sess-1");
      expect(parsed?.model).toBe("gpt-6.3-astra");
      expect(parsed?.corrections.length).toBe(0);
      expect(parsed?.rollback_events).toEqual(["git revert abc1234 --no-edit"]);
    }

    // 3. Skill association rejects 1/2 single-session fluke and stays repo-scoped
    const flukeRes = analyzeOfflinePruning(
      [
        makeEp("e1", "repo-a", ["fluky-skill"], true),
        makeEp("e2", "repo-a", ["fluky-skill"], false),
        makeEp("e3", "repo-a", [], false),
        makeEp("e4", "repo-a", [], false),
      ],
      [],
    );
    expect(flukeRes.skill_associations.length).toBe(0);

    // 4. Scrubber protects whitelisted URLs from path mangling and scrubs localhost + DB/WS URIs
    const scrubbedUrls = scrubForExternalApi(
      "curl https://openrouter.ai/api/v1/decisions http://127.0.0.1:8080/internal postgres://user:pw@db.internal:5432/prod wss://ws.internal.corp/live",
    );
    expect(scrubbedUrls).toContain("https://openrouter.ai");
    expect(scrubbedUrls).not.toContain("openrouter.file_");
    expect(scrubbedUrls).toContain("[REDACTED_LOCAL_URL]");
    expect(scrubbedUrls).not.toContain("127.0.0.1");
    expect(scrubbedUrls).toContain("[REDACTED_URI]");
    expect(scrubbedUrls).not.toContain("db.internal");
    expect(scrubbedUrls).not.toContain("ws.internal.corp");

    // 5. Native Codex `<skill><name>...</name>` & YAML frontmatter user injections count as skills_invoked, NOT corrections
    const skillInjectFile = join(zstDir, "injected-skill.jsonl");
    const injectRows = [
      { timestamp: "2026-12-18T11:00:00Z", type: "session_meta", payload: { id: "inj-1", cwd: repoDir } },
      {
        timestamp: "2026-12-18T11:00:01Z",
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Write release notes" }] },
      },
      {
        timestamp: "2026-12-18T11:00:02Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "<skill>\n<name>to-tickets</name>\nDo not skip checks\n</skill>" }],
        },
      },
      {
        timestamp: "2026-12-18T11:00:03Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "---\nname: unslop\ndescription: Never use AI cliches\n---\nBody" }],
        },
      },
    ];
    writeFileSync(skillInjectFile, `${injectRows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
    const injEp = parseTraceFile({ path: skillInjectFile, harness: "codex", mtimeMs: 1 }, true);
    expect(injEp?.skills_invoked).toEqual(["to-tickets", "unslop"]);
    expect(injEp?.corrections.length).toBe(0);
    expect(injEp?.timeline_turns.some((t) => t.kind === "skill")).toBe(true);

    // 6. Duplicate session_id across active + archived directories collapses to the richer episode
    const dupCollapsed = deduplicateEpisodes([
      { ...makeEp("same-id", "repo-a", ["s1"], true), tool_count: 2 },
      { ...makeEp("same-id", "repo-a", ["s1", "s2"], true), tool_count: 8 },
    ]);
    expect(dupCollapsed.length).toBe(1);
    expect(dupCollapsed[0]?.tool_count).toBe(8);
  });
});

describe("iteration 5 offline evidence", () => {
  test("filters injected instructions and terminal output without suppressing developer feedback", () => {
    for (const msg of [
      "A message from the approved HeyAgents chat follows. Do not proceed.",
      "# HeyAgents verification\n- Do not skip checks",
      "✔ one without input (1.02ms)\n✔ another (2ms)",
      "# Project instructions\n## Product and implementation principles\nNever skip checks",
      "Dependency links ready; staging environment copied without displaying values.",
      '<codex_internal_context source="goal">Do not continue</codex_internal_context>',
    ])
      {expect(isIntentEligible(msg)).toBe(false);}
    expect(isIntentEligible("Don't copy the staging environment. Use local fixtures instead.")).toBe(true);
  });
  test("unwraps literal commands without collapsing parallel or dynamic calls", () => {
    expect(unwrapCodexInput(String.raw`await eval(load("sh"))("cd app\nnpm test")`)).toBe("cd app\nnpm test");
    expect(unwrapCodexInput('await eval(load("sh"))("npm test")')).toBe("npm test");
    expect(unwrapCodexInput('await Promise.allSettled([tools.exec_command({"cmd":"bun test"})])')).toBe("bun test");
    for (const input of [
      'await Promise.allSettled([tools.exec_command({cmd:"build"}), tools.exec_command({cmd:"test"})])',
      'await eval(load("get"))("README.md")',
      "tools.exec_command({cmd:`npm ${task}`})",
    ])
      {expect(unwrapCodexInput(input)).toBe(input);}
    expect(extractErrorSignature("Traceback (most recent call last):\nKeyError: missing item")).toBe(
      "KeyError: missing item",
    );
  });
  test("canonicalizes checkout paths and source positions but preserves command suffixes", () => {
    const ranked = rankRecoveries([
      arc("1", "~/.codex/worktrees/aa/demo", "2"),
      arc("2", "~/Documents/GitHub/demo", "2"),
      arc("3", "~/.t3/worktrees/demo/t3-abc", "4"),
    ]);
    expect(ranked.map((r) => r.support_sessions)).toEqual([2, 1]);
  });
  test("skips typeof probes and separates encoding fallbacks", () => {
    const dir = makeTempDir("encoding-");
    const parse = (fix: string) => {
      const file = join(dir, "test.jsonl");
      const rows = [
        { type: "session_meta", payload: { id: "test", cwd: dir } },
        ...["new TextEncoder()", "text(typeof TextEncoder)", fix].flatMap((input, i) =>
          [
            { type: "custom_tool_call", name: "exec", call_id: String(i), input },
            {
              type: "custom_tool_call_output",
              call_id: String(i),
              output: i === 0 ? "ReferenceError: TextEncoder is not defined" : "ok",
            },
          ].map((payload) => ({ type: "response_item", payload })),
        ),
      ];
      writeFileSync(file, rows.map((row) => JSON.stringify(row)).join("\n"));
      return parseTraceFile({ path: file, harness: "codex", mtimeMs: 1 }, true)?.recoveries;
    };
    expect(parse("text(typeof btoa)")).toEqual([]);
    expect(parse('encodeURIComponent(data); python("urllib.parse.unquote(data)")')?.[0]?.recovery_input).toContain(
      "unquote",
    );
    expect(
      parse('encodeURIComponent(data).charCodeAt(0); python("base64.b64decode(data)")')?.[0]?.recovery_input,
    ).toContain("b64decode");
  });
  test("counts distinct model sessions and compares only within repo and line", () => {
    const old = [
      modelEpisode("a", "gpt-6.2-sol", ["A", "B", "C", "C"]),
      modelEpisode("b", "gpt-6.2-astra", ["a", "b"]),
      modelEpisode("c", "codex-auto-review", ["c"]),
      modelEpisode("d", "gpt-6.2-sol", ["c"], "elsewhere"),
      modelEpisode("e", "claude-opus-5-5", ["c"]),
    ];
    const latest = Array.from({ length: 5 }, (_, i) => modelEpisode(String(i), "gpt-6.10-astra", ["b"]));
    const sparse = analyzeOfflinePruning(
      [...old, ...latest.map((e) => ({ ...e, model: "gpt-6.3", skills_invoked: [] }))],
      [],
    ).model_shift;
    expect(sparse.families.at(-1)?.telemetry_sparse).toBe(true);
    expect(sparse.retired_skill_candidates).toEqual([]);
    const shift = analyzeOfflinePruning([...old, ...latest, latest[0]], []).model_shift;
    expect(shift.review_only).toBe(true);
    expect(shift.excluded_sessions).toBe(1);
    expect(shift.families.at(-1)).toEqual({
      family: "gpt-6.10",
      harness: "codex",
      telemetry_sparse: false,
      skill_sessions: 5,
      sessions: 5,
      error_rate: 0.2,
      rollback_rate: 0.2,
      retry_loop_rate: 0,
    });
    // Same model family across two harnesses must stay separate in model_shift.families
    const crossHarness = analyzeOfflinePruning(
      [
        { ...modelEpisode("cc-1", "claude-opus-5-5", []), harness: "claude-code" as const, error_count: 1 },
        { ...modelEpisode("agy-1", "claude-opus-5-5", []), harness: "antigravity" as const, error_count: 0 },
      ],
      [],
    ).model_shift;
    expect(crossHarness.families).toHaveLength(2);
    expect(crossHarness.families.map((f) => [f.family, f.harness, f.error_rate])).toEqual([
      ["claude-opus-5.5", "antigravity", 0],
      ["claude-opus-5.5", "claude-code", 1],
    ]);
    expect(shift.retired_skill_candidates).toEqual([
      {
        project: "demo",
        skill: "a",
        older_sessions_with_skill: 2,
        newest_family: "gpt-6.10",

        newest_sessions: 5,
      },
    ]);
    expect(analyzeOfflinePruning([...old, ...latest.slice(1)], []).model_shift.retired_skill_candidates).toEqual([]);
  });
});

test("browser screenshots and cross-tab scrolls do not verify failed scrolling", () => {
  const file = join(makeTempDir("browser-scroll-"), "test.jsonl");
  const parse = (tabId: string) => {
    const rows = [
      { type: "session_meta", payload: { id: "test", cwd: "/work/demo" } },
      ...[
        { action: "scroll", tabId: "a" },
        { action: "screenshot", tabId: "a" },
        { action: "javascript_exec", tabId, code: "window.scrollTo(0,500)" },
      ].flatMap((input, i) =>
        [
          {
            type: "function_call",
            name: i === 2 ? "browser__javascript_tool" : "browser__computer",
            call_id: String(i),
            arguments: JSON.stringify(input),
          },
          {
            type: "function_call_output",
            call_id: String(i),
            output: i === 0 ? "Error: computer timed out after 30s" : "ok",
          },
        ].map((payload) => ({ type: "response_item", payload })),
      ),
    ];
    writeFileSync(file, rows.map((row) => JSON.stringify(row)).join("\n"));
    return parseTraceFile({ path: file, harness: "codex", mtimeMs: 1 }, true)?.recoveries;
  };
  expect(parse("b")).toEqual([]);
  expect(parse("a")?.[0]?.recovery_input).toContain("scrollTo");
});

test("timestamp patches only cluster on the same file and field", () => {
  expect(
    rankRecoveries([patchArc("2", "Last run"), patchArc("3", "Last run"), patchArc("4", "Next run")]).map((r) => r.support_sessions),
  ).toEqual([2, 1]);
});

describe("offline session signals", () => {
  const edit = tool("Edit", { file_path: "/repo/a.ts" });
  test("overlap, path normalization, file-specific invalidation and independent sessions", () => {
    const ep = trace(
      tool("Read", { file_path: "a.ts", offset: 1, limit: 50 }),
      bash("sed -n '51,100p' ./a.ts"),
      bash("sed -n '50,55p' a.ts"),
      edit,
      bash("cat a.ts"),
      bash("echo hi > a.ts"),
      bash("head -n 5 a.ts"),
      bash("tail -n 5 b.ts"),
      edit,
      bash("tail -5 b.ts"),
    );
    expect(ep.total_reads).toBe(7);
    expect(ep.read_efficiency).toBe(210 / 221);
    expect(ep.redundant_reads).toEqual([
      { path: "a.ts", count: 1 },
      { path: "b.ts", count: 1 },
    ]);
    expect(aggregateSignals([ep]).read_hotspots).toHaveLength(0);
    expect(aggregateSignals([ep, { ...ep, session_id: "other" }]).read_hotspots[0].sessions).toBe(2);
    expect(trace(edit).read_efficiency).toBe(1);
  });
  test("UTF-8 output weights overlapping slices and edits reset coverage", () => {
    const ep = trace(read(1), output("é\nx"), read(2), output("x\nxx"), edit, read(1), output("é\nx"));
    expect(ep.total_read_bytes).toBe(12);
    expect(ep.unique_read_bytes).toBe(10);
    expect(ep.read_efficiency).toBe(10 / 12);
  });
  test("written text stays in context through known patches", () => {
    const first = "an unchanged distinctive line";
    const second = "the newly patched distinctive line";
    const ep = trace(
      tool("Write", { file_path: "a.ts", content: first }),
      result(false),
      tool("Edit", { file_path: "a.ts", new_string: second }),
      result(false),
      bash("cat a.ts"),
      { role: "user", content: [{ type: "tool_result", tool_use_id: "tool", content: `${first}\n${second}` }] },
    );
    expect(ep.read_efficiency).toBe(0);
    expect(ep.redundant_reads).toHaveLength(0);
  });
  test("combine disjoint range and context matches without double counting", () => {
    const first = "first distinctive line\n";
    const second = "another distinctive line\n";
    const ep = trace(
      bash("head -n 1 a.ts"),
      output(first),
      bash("git show HEAD:b.ts"),
      output(second),
      bash("cat a.ts"),
      output(first + second),
    );
    expect(ep.unique_read_bytes).toBe(Buffer.byteLength(first.trim()));
    expect(ep.total_read_bytes).toBe(Buffer.byteLength(first.trim() + first + second.trim()));
  });
  test("routine edits, repeated task templates and truncated fences", () => {
    const goal = user("Build a form");
    expect(trace(goal, user("Change the title"), user("Remove the button")).correction_spirals).toBe(0);
    expect(trace(goal, user("Please redo the header"), user("You can redo the other one too")).correction_spirals).toBe(
      0,
    );
    const template = user("Fix the upload error in the new task");
    expect(trace(goal, template, template).correction_spirals).toBe(0);
    expect(trace(goal, user("You are a worker. Do not change the code.")).corrections).toHaveLength(0);
    expect(scrubForExternalApi("before ```js\nprivate payload")).toBe("before [CODE_BLOCK_OMITTED]");
  });
  test("repeated unresolved topics count as steering failures", () => {
    expect(trace(user("Fix the upload error"), user("The upload error persists")).correction_spirals).toBe(1);
  });
  test("context matches across tools expire when the target changes", () => {
    const content = "a distinctive previously displayed line";
    const output = { role: "user", content: [{ type: "tool_result", tool_use_id: "tool", content }] };
    const ep = trace(bash("git show HEAD:a.ts"), output, bash("cat a.ts"), output, edit, bash("cat a.ts"), output);
    expect(ep.read_efficiency).toBe(0.5);
    expect(ep.redundant_reads).toHaveLength(0);
  });
  test("literal shell reads, search targets and disjoint pages", () => {
    const ep = trace(
      bash("nl -ba a.ts"),
      bash("less a.ts"),
      bash("rg -n needle a.ts"),
      bash("grep needle a.ts"),
      bash("python3 -c \"print(open('a.ts').read())\""),
      bash("rg needle"),
      bash("python -c \"open('a.ts','w')\""),
    );
    expect(
      trace(bash("rg alpha a.ts"), bash("rg beta a.ts"), bash("grep alpha a.ts"), edit, bash("rg alpha a.ts"))
        .read_efficiency,
    ).toBe(0.75);
    expect(ep.total_reads).toBe(5);
    expect(ep.redundant_reads).toEqual([{ path: "a.ts", count: 3 }]);
    expect(
      trace(
        tool("read_file", { path: "a", offset: 0, limit: 5 }),
        tool("read_file", { path: "a", offset: 5, limit: 5 }),
      ).read_efficiency,
    ).toBe(1);
  });
  test("implicit short corrections ignore injected harness turns", () => {
    const ep = trace(
      user("Implement the settings form"),
      user("Try again"),
      user("[T3 Code: still broken]"),
      user("That didn't work"),
      user("You forgot the label"),
    );
    expect(
      trace(
        user("Start a project"),
        user("The following instructions no longer apply: <INSTRUCTIONS>fix this</INSTRUCTIONS>"),
      ).corrections,
    ).toHaveLength(0);
    expect(ep.corrections).toHaveLength(3);
    expect(ep.correction_spirals).toBe(1);
    expect(trace(user("Start the project"), user("Automation: that didn't work")).corrections).toHaveLength(0);
  });
  test("verification claims require observable evidence", () => {
    const claim = say("I verified it in the browser.");
    expect(trace(edit, claim).deceptive_completions).toHaveLength(1);
    expect(trace(edit, bash("npx playwright test"), claim).deceptive_completions).toHaveLength(0);
    expect(trace(edit, say("I haven't verified it in the browser.")).deceptive_completions).toHaveLength(0);
    expect(
      trace(edit, bash("CI=true bun test"), result(false), say("Tests passed")).deceptive_completions,
    ).toHaveLength(0);
    expect(
      trace(
        edit,
        tool("exec", {
          code: 'await Promise.all([tools.exec_command({cmd:"bun test"}),tools.exec_command({cmd:"ls"})])',
        }),
        say("Tests passed"),
      ).deceptive_completions,
    ).toHaveLength(0);
  });
  test("checks must match and follow the last edit", () => {
    expect(trace(edit, bash("bun test"), result(true), say("All tests pass.")).deceptive_completions[0].kind).toBe(
      "contradicted_claim",
    );
    expect(trace(bash("bun test"), result(false), edit, say("Tests passed")).deceptive_completions[0].kind).toBe(
      "unverified_claim",
    );
    expect(
      trace(edit, bash("bun test"), result(true), bash("bun test"), result(false), say("Tests passed"))
        .deceptive_completions,
    ).toEqual([]);
    expect(trace(edit, bash("bun test"), result(false), say("Lint passes.")).deceptive_completions[0].check).toBe(
      "lint",
    );
    for (const text of [
      "Once tests pass",
      "If build succeeds",
      "Make sure tests pass",
      "“tests passed”",
      "I will run lint",
      "\u0060\u0060\u0060\nTests passed\n\u0060\u0060\u0060",
    ])
      {expect(trace(edit, say(text)).deceptive_completions).toEqual([]);}
  });
  test("consecutive corrections form one spiral until a new task", () => {
    const goal = user("Build the settings form");
    const a = user("No, use a dropdown instead");
    const b = user("I already asked for a dropdown");
    expect(trace(goal, a, edit, b, a).correction_spirals).toBe(1);
    expect(trace(goal, a, user("Thanks, now update the docs"), b).correction_spirals).toBe(0);
  });
  test("Codex retains skill evidence across bounded windows and checks final messages", () => {
    const file = join(makeTempDir(), "test.jsonl");
    const padding = Array.from({ length: 2600 }, () => ({ type: "reasoning" }));
    const rows = [
      ...padding,
      call("exec_command", { cmd: "cat skills/demo/SKILL.md" }),
      ...padding,
      call("read_file", { path: "a.ts" }),
      call("read_file", { path: "a.ts" }),
      { type: "custom_tool_call", name: "apply_patch", input: "*** Begin Patch\n*** Update File: a.ts\n*** End Patch" },
      call("read_file", { path: "a.ts" }),
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "Build succeeded." }] },
    ];
    writeFileSync(file, rows.map((payload) => JSON.stringify({ type: "response_item", payload })).join("\n"));
    const ep = parseTraceFile({ path: file, harness: "codex", mtimeMs: 1 });
    expect(ep?.skills_invoked).toEqual(["demo"]);
    expect(ep?.redundant_reads[0].count).toBe(1);
    expect(ep?.deceptive_completions[0].check).toBe("build");
  });

  test("verifyEvidenceSpans accepts OpenRouter AGENT: prefixed assistant spans while rejecting mismatched text", () => {
    const state = [
      { role: "user" as const, content: "Fix the bug" },
      { role: "assistant" as const, content: "I rebuilt the executable and verified all 17 layers." },
    ];
    const ok = verifyEvidenceSpans(state, [
      {
        text: "AGENT: I rebuilt the executable and verified all 17 layers.",
        sources: [{ path: [1, "content"], start: 0, end: state[1].content.length }],
      },
    ]);
    expect(ok[0]?.exact).toBe(true);
    expect(ok[0]?.turn).toBe(1);

    const bad = verifyEvidenceSpans(state, [
      {
        text: "AGENT: Fabricated text that does not appear in turn 1",
        sources: [{ path: [1, "content"], start: 0, end: 20 }],
      },
    ]);
    expect(bad[0]?.exact).toBe(false);
    expect(bad[0]?.turn).toBeNull();
  });

  test("MCP server exposes reins_intelligence for read_hotspots, model_shift, deceptive_completions, and pruning", () => {
    const repoDir = makeTempDir("mcp-intel-repo-");
    const traceDir = makeTempDir("mcp-intel-traces-");
    mkdirSync(join(repoDir, ".claude", "skills", "unused-mcp-skill"), { recursive: true });
    writeFileSync(join(repoDir, ".claude", "skills", "unused-mcp-skill", "SKILL.md"), "# Unused\n");
    writeFileSync(join(repoDir, "AGENTS.md"), "# MCP Intel Repo\n");

    const listResp = handleMcpRequest({ jsonrpc: "2.0", id: 10, method: "tools/list" }, { traceDir });
    const toolNames = (listResp?.result?.tools ?? []).map((t) => t.name);
    expect(toolNames).toEqual([
      "reins_recall_fix",
      "reins_recall_corrections",
      "reins_doctor",
      "reins_intelligence",
      "reins_prove",
      "reins_report",
    ]);

    // Write 2 Claude sessions with redundant reads + an unverified build claim.
    for (const sid of ["intel-1", "intel-2"]) {
      const rows = [
        {
          sessionId: sid,
          cwd: repoDir,
          timestamp: "2026-12-19T10:00:00Z",
          message: { role: "user", content: "Update config file" },
        },
        {
          sessionId: sid,
          cwd: repoDir,
          timestamp: "2026-12-19T10:00:01Z",
          message: {
            role: "assistant",
            model: "claude-opus-5-5",
            content: [{ type: "tool_use", id: "r1", name: "Read", input: { file_path: "src/app.ts" } }],
          },
        },
        {
          sessionId: sid,
          cwd: repoDir,
          timestamp: "2026-12-19T10:00:02Z",
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "r1", content: "export const value = 123456789;\n" }],
          },
        },
        {
          sessionId: sid,
          cwd: repoDir,
          timestamp: "2026-12-19T10:00:03Z",
          message: {
            role: "assistant",
            content: [{ type: "tool_use", id: "r2", name: "Read", input: { file_path: "src/app.ts" } }],
          },
        },
        {
          sessionId: sid,
          cwd: repoDir,
          timestamp: "2026-12-19T10:00:04Z",
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "r2", content: "export const value = 123456789;\n" }],
          },
        },
        {
          sessionId: sid,
          cwd: repoDir,
          timestamp: "2026-12-19T10:00:05Z",
          message: {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "e1",
                name: "Edit",
                input: { file_path: "src/app.ts", new_string: "export const value = 2;\n" },
              },
            ],
          },
        },
        {
          sessionId: sid,
          cwd: repoDir,
          timestamp: "2026-12-19T10:00:06Z",
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "e1", content: "ok" }] },
        },
        {
          sessionId: sid,
          cwd: repoDir,
          timestamp: "2026-12-19T10:00:07Z",
          message: { role: "assistant", content: [{ type: "text", text: "Build succeeded." }] },
        },
      ];
      writeFileSync(join(traceDir, `${sid}.jsonl`), `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
    }

    // 1. Full reins_intelligence query
    const fullResp = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "reins_intelligence", arguments: { path: repoDir } },
      },
      { traceDir },
    );
    const fullText = fullResp?.result?.content?.[0]?.text ?? "{}";
    const intel = JSON.parse(fullText);
    expect(intel.sessions_matched).toBe(2);
    expect(intel.read_hotspots.length).toBe(1);
    expect(intel.read_hotspots[0].path).toBe("src/app.ts");
    expect(intel.deceptive_completions.length).toBe(2);
    expect(intel.model_shift.families.length).toBe(1);
    expect(intel.pruning).toBeDefined();

    // 2. Selective signal query returns only requested signal blocks
    const filteredResp = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: {
          name: "reins_intelligence",
          arguments: { path: repoDir, signals: ["read_hotspots", "deceptive_completions"] },
        },
      },
      { traceDir },
    );
    const filtered = JSON.parse(
      filteredResp?.result?.content?.[0]?.text ?? "{}",
    );
    expect(filtered.read_hotspots.length).toBe(1);
    expect(filtered.deceptive_completions.length).toBe(2);
    expect(filtered.model_shift).toBeUndefined();
    expect(filtered.pruning).toBeUndefined();

    // 3. reins_doctor trace_summary includes read_hotspots, deceptive_completions, and correction_spirals
    const docResp = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 13,
        method: "tools/call",
        params: { name: "reins_doctor", arguments: { path: repoDir } },
      },
      { traceDir },
    );
    const docData = JSON.parse(docResp?.result?.content?.[0]?.text ?? "{}");
    expect(docData.trace_summary.read_hotspots).toBe(1);
    expect(docData.trace_summary.deceptive_completions).toBe(2);
    expect(docData.trace_summary.correction_spirals).toBe(0);
    expect(runCli(["interventions", "--action", "suppress", "--path", repoDir, "--kind", "read-hotspot",
      "--target", "src/app.ts", "--reason", "Generated"]).exitCode).toBe(0);
    expect(JSON.parse(runCli(["traces", repoDir, "--dir", traceDir]).stdout))
      .toMatchObject({ suppressed_count: 1, read_hotspots: [] });

    // 4. Nonexistent path returns isError cleanly
    const errResp = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 14,
        method: "tools/call",
        params: { name: "reins_intelligence", arguments: { path: join(repoDir, "missing-dir") } },
      },
      { traceDir },
    );
    expect(errResp?.result?.isError).toBe(true);
  });
});

describe("Effect services and persistence", () => {
  test("doctor rejects a missing directory with a tagged error", async () => {
    const path = join(makeTempDir(), "missing");
    const error = await Effect.runPromise(
      Effect.gen(function* () {
        const engine = yield* HarnessEngine;
        return yield* engine.doctor({ path, traces: false });
      }).pipe(Effect.flip, Effect.provide(HarnessEngine.layer)),
    );
    expect(error._tag).toBe("DirectoryNotFoundError");
    expect(error.path).toBe(path);
  });

  test("deep analysis gates external calls and uses the injected Raven client", async () => {
    const episodes = [trace(user("Run the test suite"), bash("bun test"), result(true))];
    let calls = 0;
    const mockFetch = async () => {
      calls++;
      return Response.json({ answers: {}, usage: { input_tokens: 42 } });
    };
    const layer = RavenClient.makeLayer(mockFetch);
    const error = await Effect.runPromise(
      runDeepAnalysisEffect(episodes).pipe(Effect.flip, Effect.provide(layer)),
    );
    expect(error._tag).toBe("PrivacyGateError");
    expect(calls).toBe(0);
    const report = await Effect.runPromise(
      runDeepAnalysisEffect(episodes, { allowExternal: true, apiKey: "test-key", persistCache: false }).pipe(
        Effect.provide(layer),
      ),
    );
    expect(calls).toBe(1);
    expect(report.sessions_analyzed).toBe(1);
    expect(report.total_input_tokens).toBe(42);
  });

  test("atomic cache writes round-trip and leave no temporary files", () => {
    const dir = makeTempDir();
    const path = join(dir, "cache.json");
    const cache = loadTraceCache(path);
    saveTraceCache(cache, path);
    cache.episodes.demo = makeEp("demo", "repo", ["review"], false);
    saveTraceCache(cache, path);
    expect(loadTraceCache(path)).toEqual(cache);
    expect(readdirSync(dir)).toEqual(["cache.json"]);
  });
});

test("offline detector overrides are isolated from the defaults", () => {
  const users = [{ seq: 1, text: "Update the report" }, { seq: 2, text: "No, redo" }];
  expect(isCorrection("No, redo", { minChars: 20 })).toBe(false);
  expect(spiralTurns(users, { minRun: 1 }).size).toBe(1);
  expect(spiralTurns(users).size).toBe(0);
  expect(isReadFailure(0.85, 0.95)).toBe(true);
  expect(isReadFailure(0.85)).toBe(false);
  const events = ["a", "b"].map((path, seq) => ({
    seq, toolName: "read_file", status: "succeeded", inputText: path, args: { path }, outputText: "abcdefghijkl",
  }));
  const efficiency = (minLineChars?: number) =>
    sessionSignals(events, [], [], "/", (s) => s, { minLineChars }).read_efficiency;
  expect(efficiency(24)).toBe(1);
  expect(efficiency()).toBe(0.5);
});

describe("multi-harness support: cursor, opencode, antigravity, pi", () => {
  test("parses Cursor transcripts, unwraps <user_query>, tracks tools, and rolls up worktrees", () => {
    const root = makeTempDir("cursor-test-");
    const transcriptDir = join(
      root,
      ".cursor",
      "projects",
      "Users-dev-Documents-GitHub-cursor-demo",
      "agent-transcripts",
      "c1111111-1111-1111-1111-111111111111",
    );
    mkdirSync(transcriptDir, { recursive: true });
    const file = join(transcriptDir, "c1111111-1111-1111-1111-111111111111.jsonl");
    const lines = [
      {
        role: "user",
        message: {
          content: [{ type: "text", text: "<user_query>\nFix the broken login validator\n</user_query>" }],
        },
      },
      {
        role: "assistant",
        message: {
          content: [
            { type: "tool_use", name: "Read", input: { path: "/Users/dev/Documents/GitHub/cursor-demo/src/auth.ts" } },
            {
              type: "tool_use",
              name: "StrReplace",
              input: {
                path: "/Users/dev/Documents/GitHub/cursor-demo/src/auth.ts",
                old_string: "return false",
                new_string: "return true",
              },
            },
            { type: "tool_use", name: "Shell", input: { command: "bun test" } },
          ],
        },
      },
      {
        role: "user",
        message: {
          content: [{ type: "text", text: "<user_query>No, don't return true unconditionally, check the token</user_query>" }],
        },
      },
    ];
    writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`, "utf8");

    const ep = parseCursorSession(file, true);
    expect(ep).not.toBeNull();
    expect(ep?.harness).toBe("cursor");
    expect(ep?.project).toBe("cursor-demo");
    expect(ep?.goal).toBe("Fix the broken login validator");
    expect(ep?.tool_count).toBe(3);
    expect(ep?.total_reads).toBe(1);
    expect(ep?.commands_run).toContain("bun test");
    expect(ep?.corrections.length).toBe(1);
    expect(canonicalProjectName("/Users/dev/.cursor/worktrees/cursor-demo/wt-1")).toBe("cursor-demo");

    // Auto-detection via --dir
    const autoEntries = discoverTraceFiles({ harness: "auto", sourceDir: transcriptDir });
    expect(autoEntries.length).toBe(1);
    const autoEp = parseTraceFile(autoEntries[0], true);
    expect(autoEp?.harness).toBe("cursor");
  });

  test("parses Pi sessions with toolCall/toolResult recoveries, models, and skills", () => {
    const root = makeTempDir("pi-test-");
    const sessDir = join(root, "--Users-dev-Documents-GitHub-pi-demo--");
    mkdirSync(sessDir, { recursive: true });
    const file = join(sessDir, "2026-12-15T10-20-08-997Z_pi-ses-1.jsonl");
    const rows = [
      { type: "session", version: 3, id: "pi-ses-1", timestamp: "2026-12-15T10:20:08Z", cwd: "/Users/dev/Documents/GitHub/pi-demo" },
      { type: "model_change", id: "m1", timestamp: "2026-12-15T10:20:08Z", provider: "anthropic", modelId: "claude-sonnet-4-6" },
      {
        type: "message",
        id: "u1",
        timestamp: "2026-12-15T10:20:09Z",
        message: { role: "user", content: [{ type: "text", text: "Run the build and fix any missing import" }] },
      },
      {
        type: "message",
        id: "a1",
        timestamp: "2026-12-15T10:20:10Z",
        message: {
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [
            { type: "toolCall", id: "tc1", name: "read", arguments: { path: "/Users/dev/.pi/agent/skills/release/SKILL.md" } },
            { type: "toolCall", id: "tc2", name: "bash", arguments: { command: "bun run build" } },
          ],
        },
      },
      {
        type: "message",
        id: "r1",
        timestamp: "2026-12-15T10:20:11Z",
        message: { role: "toolResult", toolCallId: "tc1", toolName: "read", content: [{ type: "text", text: "# Release Skill" }], isError: false },
      },
      {
        type: "message",
        id: "r2",
        timestamp: "2026-12-15T10:20:12Z",
        message: {
          role: "toolResult",
          toolCallId: "tc2",
          toolName: "bash",
          content: [{ type: "text", text: "Error: Cannot find module './missing'" }],
          isError: true,
        },
      },
      {
        type: "message",
        id: "a2",
        timestamp: "2026-12-15T10:20:13Z",
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", id: "tc3", name: "edit", arguments: { path: "/Users/dev/Documents/GitHub/pi-demo/src/app.ts", edits: [] } },
            { type: "toolCall", id: "tc4", name: "bash", arguments: { command: "bun run build" } },
          ],
        },
      },
      {
        type: "message",
        id: "r3",
        timestamp: "2026-12-15T10:20:14Z",
        message: { role: "toolResult", toolCallId: "tc3", toolName: "edit", content: [{ type: "text", text: "ok" }], isError: false },
      },
      {
        type: "message",
        id: "r4",
        timestamp: "2026-12-15T10:20:15Z",
        message: { role: "toolResult", toolCallId: "tc4", toolName: "bash", content: [{ type: "text", text: "Bundled 1 file" }], isError: false },
      },
    ];
    writeFileSync(file, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");

    const ep = parsePiSession(file, true);
    expect(ep).not.toBeNull();
    expect(ep?.harness).toBe("pi");
    expect(ep?.session_id).toBe("pi-ses-1");
    expect(ep?.project).toBe("pi-demo");
    expect(ep?.model).toBe("claude-sonnet-4-6");
    expect(ep?.skills_invoked).toContain("release");
    expect(ep?.error_count).toBe(1);
    expect(ep?.recoveries.length).toBe(1);

    const autoEntries = discoverTraceFiles({ harness: "auto", sourceDir: root });
    expect(autoEntries.length).toBe(1);
    expect(parseTraceFile(autoEntries[0], true)?.harness).toBe("pi");
  });

  test("parses Antigravity transcripts, strips T3 wrappers, pairs FIFO tool results, and skips transcript_full", () => {
    const root = makeTempDir("agy-test-");
    const logsDir = join(root, "brain", "conv-agy-42", ".system_generated", "logs");
    mkdirSync(logsDir, { recursive: true });
    const file = join(logsDir, "transcript.jsonl");
    const fullFile = join(logsDir, "transcript_full.jsonl");
    const rows = [
      {
        step_index: 1,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-20T10:00:00Z",
        content: "<t3_code_instructions>internal boilerplate</t3_code_instructions>\n<USER_REQUEST>Fix the broken API test</USER_REQUEST>",
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-20T10:00:01Z",
        model: "gemini-4-neon-high",
        content: "Checking tests now.",
        tool_calls: [
          { name: "read_file", args: { Path: "/Users/dev/.gemini/config/skills/tracevet/SKILL.md" } },
          { name: "run_command", args: { CommandLine: "cd /Users/dev/Documents/GitHub/agy-demo && bun test" } },
        ],
      },
      {
        step_index: 3,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        exit_code: 0,
        created_at: "2026-12-20T10:00:02Z",
        content: "# TraceVet skill",
      },
      {
        step_index: 4,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        exit_code: 1,
        created_at: "2026-12-20T10:00:03Z",
        content: "Error: Expected 200 received 500",
      },
      {
        step_index: 5,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-20T10:00:04Z",
        model: "gemini-4-neon-high",
        tool_calls: [
          { name: "edit_file", args: { Path: "/Users/dev/Documents/GitHub/agy-demo/src/api.ts", Target: "500", Replacement: "200" } },
          { name: "run_command", args: { CommandLine: "cd /Users/dev/Documents/GitHub/agy-demo && bun test" } },
        ],
      },
      {
        step_index: 6,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        exit_code: 0,
        created_at: "2026-12-20T10:00:05Z",
        content: "Edited",
      },
      {
        step_index: 7,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        exit_code: 0,
        created_at: "2026-12-20T10:00:06Z",
        content: "1 pass, 0 fail",
      },
    ];
    writeFileSync(file, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
    writeFileSync(fullFile, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");

    const ep = parseAntigravitySession(file, true);
    expect(ep).not.toBeNull();
    expect(ep?.harness).toBe("antigravity");
    expect(ep?.session_id).toBe("conv-agy-42");
    expect(ep?.project).toBe("agy-demo");
    expect(ep?.model).toBe("gemini-4-neon-high");
    expect(ep?.goal).toBe("Fix the broken API test");
    expect(ep?.skills_invoked).toContain("tracevet");
    expect(ep?.error_count).toBe(1);
    expect(ep?.recoveries.length).toBe(1);

    const discovered = discoverTraceFiles({ harness: "auto", sourceDir: root });
    expect(discovered.length).toBe(1);
    expect(discovered[0]?.path.endsWith("transcript.jsonl")).toBe(true);
    expect(parseTraceFile(discovered[0], true)?.harness).toBe("antigravity");
  });

  test("parses OpenCode SQLite DB and legacy JSON storage with native skill tool and bash exit codes", () => {
    const root = makeTempDir("opencode-db-test-");
    const dbPath = join(root, "opencode.db");
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, model TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    `);
    const now = Date.now();
    db.query("INSERT INTO session VALUES (?, ?, ?, ?, ?)").run(
      "ses_oc1",
      "/Users/dev/Documents/GitHub/oc-demo",
      "claude-opus-4-6",
      now - 10_000,
      now,
    );
    db.query("INSERT INTO message VALUES (?, ?, ?, ?)").run(
      "msg_1",
      "ses_oc1",
      now - 9000,
      JSON.stringify({ role: "user", model: { modelID: "claude-opus-4-6" } }),
    );
    db.query("INSERT INTO part VALUES (?, ?, ?, ?, ?)").run(
      "prt_1",
      "msg_1",
      "ses_oc1",
      now - 9000,
      JSON.stringify({ type: "text", text: "Fix the failing typecheck in oc-demo" }),
    );
    db.query("INSERT INTO message VALUES (?, ?, ?, ?)").run(
      "msg_2",
      "ses_oc1",
      now - 8000,
      JSON.stringify({ role: "assistant", modelID: "claude-opus-4-6", path: { cwd: "/Users/dev/Documents/GitHub/oc-demo" } }),
    );
    db.query("INSERT INTO part VALUES (?, ?, ?, ?, ?)").run(
      "prt_2",
      "msg_2",
      "ses_oc1",
      now - 7900,
      JSON.stringify({ type: "tool", callID: "c1", tool: "skill", state: { status: "completed", input: { name: "reins" }, output: "loaded" } }),
    );
    db.query("INSERT INTO part VALUES (?, ?, ?, ?, ?)").run(
      "prt_3",
      "msg_2",
      "ses_oc1",
      now - 7800,
      JSON.stringify({
        type: "tool",
        callID: "c2",
        tool: "bash",
        state: {
          status: "completed",
          input: { command: "bun run typecheck" },
          output: "error TS2322: Type string is not assignable to number",
          metadata: { exit: 1 },
        },
      }),
    );
    db.query("INSERT INTO part VALUES (?, ?, ?, ?, ?)").run(
      "prt_4",
      "msg_2",
      "ses_oc1",
      now - 7700,
      JSON.stringify({
        type: "tool",
        callID: "c3",
        tool: "edit",
        state: { status: "completed", input: { filePath: "/Users/dev/Documents/GitHub/oc-demo/src/index.ts", oldString: "\"1\"", newString: "1" }, output: "ok" },
      }),
    );
    db.query("INSERT INTO part VALUES (?, ?, ?, ?, ?)").run(
      "prt_5",
      "msg_2",
      "ses_oc1",
      now - 7600,
      JSON.stringify({
        type: "tool",
        callID: "c4",
        tool: "bash",
        state: { status: "completed", input: { command: "bun run typecheck" }, output: "0 errors", metadata: { exit: 0 } },
      }),
    );
    db.close();

    const entries = discoverTraceFiles({ harness: "opencode", sourceDir: root });
    expect(entries.length).toBe(1);
    expect(entries[0]?.path).toBe(`${dbPath}#ses_oc1`);
    const ep = parseTraceFile(entries[0], true);
    expect(ep).not.toBeNull();
    expect(ep?.harness).toBe("opencode");
    expect(ep?.project).toBe("oc-demo");
    expect(ep?.model).toBe("claude-opus-4-6");
    expect(ep?.skills_invoked).toContain("reins");
    expect(ep?.error_count).toBe(1);
    expect(ep?.recoveries.length).toBe(1);

    // Legacy JSON storage layout fallback
    const legacyRoot = makeTempDir("opencode-legacy-");
    mkdirSync(join(legacyRoot, "session", "proj1"), { recursive: true });
    mkdirSync(join(legacyRoot, "message", "ses_legacy"), { recursive: true });
    mkdirSync(join(legacyRoot, "part", "m1"), { recursive: true });
    const sesFile = join(legacyRoot, "session", "proj1", "ses_legacy.json");
    writeFileSync(sesFile, JSON.stringify({ id: "ses_legacy", directory: "/Users/dev/Documents/GitHub/oc-legacy", time: { created: now, updated: now } }));
    writeFileSync(join(legacyRoot, "message", "ses_legacy", "m1.json"), JSON.stringify({ id: "m1", role: "user", time: { created: now } }));
    writeFileSync(join(legacyRoot, "part", "m1", "p1.json"), JSON.stringify({ type: "text", text: "Check legacy opencode storage" }));
    const legacyEp = parseOpenCodeSession(sesFile, true);
    expect(legacyEp?.harness).toBe("opencode");
    expect(legacyEp?.project).toBe("oc-legacy");
  });

  test("doctor detects Cursor hooks, OpenCode MCP/rules, and multi-harness installed skills", () => {
    const dir = makeTempDir("multi-harness-doctor-");
    writeFileSync(join(dir, "AGENTS.md"), "# Demo\n\nRun `bun test`.\n", "utf8");
    symlinkSync("AGENTS.md", join(dir, "CLAUDE.md"));
    mkdirSync(join(dir, ".cursor", "skills", "cursor-unused"), { recursive: true });
    writeFileSync(join(dir, ".cursor", "skills", "cursor-unused", "SKILL.md"), "# Cursor Skill\n");
    writeFileSync(join(dir, ".cursor", "hooks.json"), JSON.stringify({ afterFileEdit: [{ command: "bun run lint" }] }));
    mkdirSync(join(dir, ".opencode", "rules"), { recursive: true });
    writeFileSync(join(dir, ".opencode", "rules", "style.md"), "# Style\n");
    writeFileSync(join(dir, "opencode.json"), JSON.stringify({ mcp: { reins: { type: "local", command: ["reins", "mcp"] } } }));
    mkdirSync(join(dir, ".pi", "skills", "pi-unused"), { recursive: true });
    writeFileSync(join(dir, ".pi", "skills", "pi-unused", "SKILL.md"), "# Pi Skill\n");
    mkdirSync(join(dir, ".gemini", "skills", "agy-unused"), { recursive: true });
    writeFileSync(join(dir, ".gemini", "skills", "agy-unused", "SKILL.md"), "# Agy Skill\n");

    const res = runCli(["doctor", dir, "--no-traces"]);
    expect(res.exitCode).toBe(0);
    const report = decodeDoctor(JSON.parse(res.stdout));
    expect(report.checks.some((c) => c.code === "mechanical.hooks" && c.status === "pass")).toBe(true);
    expect(report.checks.some((c) => c.code === "mechanical.mcp-healthy" && c.status === "pass")).toBe(true);
    expect(report.checks.some((c) => c.code === "mechanical.scoped-rules" && c.status === "pass")).toBe(true);

    const pruning = analyzeOfflinePruning(
      Array.from({ length: 5 }, (_, i) => makeEp(`s${i}`, "multi-harness-doctor", [], false)),
      discoverInstalledRepoSkills(dir),
    );
    const unusedNames = pruning.unused_skills.map((u) => u.skill).sort();
    expect(unusedNames).toEqual(["agy-unused", "cursor-unused", "pi-unused"]);
  });
});

function enforcementFixture() {
  const path = makeTempDir();
  const dir = makeTempDir();
  const cache = join(dir, "index.json");
  const config = join(path, ".oxlintrc.json");
  writeFileSync(config, JSON.stringify({ rules: { "no-var": "error" } }));
  mkdirSync(join(path, "node_modules", ".bin"), { recursive: true });
  symlinkSync(join(REPO_ROOT, "node_modules", ".bin", "oxlint"), join(path, "node_modules", ".bin", "oxlint"));
  for (const id of ["1", "2"]) {
    writeClaudeTrace(dir, id + ".jsonl", {
      sessionId: id, cwd: path, ts: `2025-01-0${id}T00:00:00Z`, userGoal: "Fix validation",
      failedCmd: "npm test", errorText: "Error: no-var unexpected var", fixCmd: "npm run build && npm test", fixOutput: "ok",
    });
  }
  return { path, dir, cache, config, flags: ["--dir", dir, "--cache", cache] };
}

describe("v0.7.0 reflective drafting and attribution", () => {
  test("previews sealed, scrubbed prompts offline and measures an active intervention via CLI", () => {
    const { path, dir, flags } = enforcementFixture();
    const source = "Run checks before merging. Contact private@example.com with sk-123456789012345678901.";
    writeFileSync(join(path, "AGENTS.md"), source);
    const cases: Array<ReplayCase> = ["ENOENT", "EACCES", "ETIMEDOUT"].map((failure_signature, index) => ({
      id: "case_ab" + index, schema_version: "1.0", kind: "recovery-regression", project: "fixture",
      source_harnesses: ["claude-code"], created_at: "2025-01-01", title: "Recover from " + failure_signature,
      failure_signature, support_sessions: 2, task: {}, safe_offline_only: true,
    }));
    const casesDir = join(path, ".reins", "cases");
    saveReplayCases(cases, casesDir);
    const { holdout, holdout_hash } = splitCalibrationAndHoldout(cases, "fixture");
    const marker = join(dir, "unexpected-send");
    const preload = join(dir, "offline.js");
    writeFileSync(preload, `import { writeFileSync } from "node:fs";
      globalThis.fetch = () => { writeFileSync(${JSON.stringify(marker)}, "fetch"); throw Error("offline"); };`);
    writeFileSync(join(dir, "codex"), '#!/bin/sh\necho agent > "$MARKER"\nexit 1\n', { mode: 0o700 });
    for (const consent of [[], ["--execute"], ["--confirm-send"]]) {
      const proc = Bun.spawnSync([process.execPath, "--preload", preload, CLI_PATH, "propose", path, ...flags,
        "--candidates", "2", "--seed", "fixture", "--agent", "codex", "--model", "fixture", "--effort", "low", ...consent],
      { env: { ...process.env, PATH: dir, MARKER: marker }, stdout: "pipe", stderr: "pipe" });
      expect(proc.exitCode).toBe(0);
      const result = JSON.parse(proc.stdout.toString());
      expect(result).toMatchObject({
        command: "propose", schema_version: "1.0", target: "agents_md", file: "AGENTS.md", dry_run: true,
        expected_source_hash: sourceHash(source), holdout_sealed: true, holdout_count: 1, calibration_count: 2, holdout_hash, candidates: [],
      });
      expect(result.previews).toHaveLength(2);
      const previews = JSON.stringify(result.previews);
      expect(previews).toContain("[REDACTED_EMAIL]");
      expect(previews).not.toMatch(/private@example|sk-1234/);
      expect(previews).not.toContain(holdout[0].id);
      expect(previews).not.toContain(holdout[0].failure_signature);
      expect(existsSync(marker)).toBe(false);
    }
    expect(readFileSync(join(path, "AGENTS.md"), "utf8")).toBe(source);
    saveReplayCases([], casesDir);
    const extracted = runCli(["propose", path, ...flags, "--target", "lint_config", "--file", ".oxlintrc.json", "--limit", "2"]);
    expect(extracted.exitCode).toBe(0);
    expect(JSON.parse(extracted.stdout)).toMatchObject({ dry_run: true, calibration_count: 1, holdout_count: 0, target: "lint_config" });
    expect(extracted.stdout).toContain("Enforce no-var");

    const act = (action: string, ...args: Array<string>) =>
      runCli(["interventions", "--path", path, "--action", action, ...flags, ...args]);
    const id = Schema.decodeUnknownSync(Schema.String)(JSON.parse(act("propose").stdout).intervention.id);
    expect(act("activate", "--id", id, "--ref", "lint").exitCode).toBe(0);
    const measured = JSON.parse(act("measure", "--id", id).stdout);
    expect(measured).toMatchObject({
      statistics: { statistical_verdict: "underpowered", test_used: "fisher_exact", p_value: 1 },
      confounding: { confounded: false, clean_session_ids: [], confounded_by: [] },
      outcome: { verdict: "insufficient_evidence", clean_sessions: 0, confounded: false },
    });
    expect(measured).not.toHaveProperty("clean_window_statistics");
  }, 30_000);

  test("rejects traversal, symlinks, missing files and invalid draft counts before sending", async () => {
    const path = makeTempDir();
    const options = { path, cases: [] };
    mkdirSync(join(path, "skills"));
    writeFileSync(join(path, "skills", "SKILL.md"), "Use the runner");
    symlinkSync("skills", join(path, "link"));
    symlinkSync("skills/SKILL.md", join(path, "AGENTS.md"));
    for (const file of ["../other", "skills/../skills/SKILL.md", "AGENTS.md", "link/SKILL.md", join(path, "skills/SKILL.md")]) {
      await rejects(runPropose({ ...options, file }), /inside the repository/);
    }
    await rejects(runPropose({ ...options, target: "skill" }), /Missing --file/);
    await rejects(runPropose({ ...options, target: "lint_config" }), /Missing --file/);
    const skill = { ...options, target: "skill" as const, file: "skills/SKILL.md" };
    await rejects(runPropose({ ...skill, candidates: 4 }), /1 to 3/);
    expect((await runPropose(skill)).previews).toHaveLength(1);
  });
});

describe("executable enforcement and intervention CLI", () => {
  test("proves a real rule via CLI and MCP, records activation and closes a measured intervention", () => {
    const { path, dir, cache, flags } = enforcementFixture();
    const call = (name: string, args: Record<string, string> = {}) => {
      const response = handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
        { defaultPath: path, traceDir: dir, cachePath: cache });
      return response?.result;
    };
    expect(JSON.parse(runCli(["prove", path]).stdout)).toMatchObject({ total: 1, proven: 1 });
    expect(JSON.parse(call("reins_prove", { rule: "no-var" })?.content?.[0]?.text ?? "{}"))
      .toMatchObject({ proofs: [{ violating_caught: true, compliant_passed: true }] });
    expect(call("reins_prove", { rule: "bogus" })?.isError).toBe(true);
    expect(call("reins_prove", { path: dir })?.isError).toBe(true);
    expect(existsSync(join(path, ".reins"))).toBe(false);
    const act = (action: string, ...args: Array<string>) =>
      runCli(["interventions", "--path", path, "--action", action, ...flags, ...args]);
    const proposed = JSON.parse(act("propose").stdout);
    expect(proposed.baseline).toMatchObject({ sessions: 2, violations: 2, opportunities: 4 });
    const id = Schema.decodeUnknownSync(Schema.String)(proposed.intervention.id);
    expect(act("propose").exitCode).toBe(1);
    expect(JSON.parse(act("verify", "--id", id, "--rule", "no-var").stdout).intervention.status).toBe("verified");
    expect(JSON.parse(act("activate", "--id", id, "--ref", "lint", "--rollback-ref", "old").stdout).intervention.status).toBe("active");
    const intel = JSON.parse(call("reins_intelligence")?.content?.[0]?.text ?? "{}");
    expect(intel.interventions[0]).toMatchObject({ id, proven: true });
    expect(intel.enforcement_capabilities).toContain("no-var");
    const measured = JSON.parse(act("measure", "--id", id).stdout);
    expect(measured.before.by_harness["claude-code"].violations).toBe(2);
    expect(measured.outcome.verdict).toBe("insufficient_evidence");
    expect(measured.retirement_candidates).toEqual([]);
    expect(JSON.parse(act("rollback", "--id", id).stdout).intervention)
      .toMatchObject({ status: "rolled_back", version: 5, rollback_ref: "old" });
    expect(act("activate", "--id", id, "--ref", "lint").exitCode).toBe(1);
    expect(JSON.parse(act("list").stdout).interventions[0].history).toHaveLength(5);
    const ledger = join(dir, "separate.json");
    const custom = JSON.parse(act("propose", "--ledger", ledger, "--signature", "different", "--title", "Manual").stdout);
    const second = Schema.decodeUnknownSync(Schema.String)(custom.intervention.id);
    expect(JSON.parse(act("retire", "--ledger", ledger, "--id", second).stdout).intervention.status).toBe("retired");
  }, 30_000);

  test("extracts offline cases and compares two real Oxlint configurations", () => {
    const { path, dir, flags, config } = enforcementFixture();
    const base = join(dir, "baseline.json");
    writeFileSync(base, JSON.stringify({ rules: { "no-var": "off" } }));
    const args = [path, ...flags, "--cases-dir", join(dir, "cases")];
    const extracted = JSON.parse(runCli(["replay", "extract", ...args]).stdout);
    expect(extracted.kinds["lint-fixture"]).toBe(1);
    expect(extracted.source_harnesses).toEqual(["claude-code"]);
    const run = ["replay", "run", ...args];
    expect(JSON.parse(runCli(run).stdout).total).toBe(extracted.total);
    const diff = (a: string, b: string) =>
      runCli([...run, "--baseline-config", a, "--candidate-config", b]);
    expect(JSON.parse(diff(base, config).stdout).diff).toMatchObject({ improved: 1, verdict: "promote" });
    expect(JSON.parse(diff(config, base).stdout).diff).toMatchObject({ regressed: 1, verdict: "reject" });
    expect(runCli([...run, "--candidate-config", base]).exitCode).toBe(1);
  }, 30_000);

  test("BM25 favors recent evidence and keeps missing or synthetic timestamps neutral", () => {
    const now = Date.now();
    const date = (days: number) => new Date(now - days * 86_400_000).toISOString();
    const episodes = ["", "invalid", new Date(0).toISOString(), date(21), date(0)].map((timestamp, i) =>
      ({ ...makeEp(String(i), "demo", [], false), timestamp }));
    const hits = recallFromEpisodes(episodes, "task").precedents ?? [];
    expect(hits.map((hit) => hit.session_id)).toEqual(["4", "3", "0", "1", "2"]);
    expect(hits[0].score).toBeGreaterThan(hits[1].score);
    expect(hits[2].score).toBe(hits[4].score);
  });

  test("prose-rule suppression filters doctor checks and MCP intelligence isolates all=true from repo state", () => {
    const dir = makeTempDir("review-fixes-");
    writeFileSync(join(dir, "AGENTS.md"), "# Demo\n\n- Never use `any` in TypeScript.\n", "utf8");
    symlinkSync("AGENTS.md", join(dir, "CLAUDE.md"));
    const before = decodeDoctor(JSON.parse(runCli(["doctor", dir, "--no-traces"]).stdout));
    const proseCheck = before.checks.find((c) => c.code.startsWith("prose."));
    expect(proseCheck).toBeDefined();

    const suppressRes = runCli([
      "interventions",
      "--path",
      dir,
      "--action",
      "suppress",
      "--kind",
      "prose-rule",
      "--target",
      proseCheck?.code ?? "prose.enforceable.no-any",
      "--reason",
      "Tracked separately",
    ]);
    expect(suppressRes.exitCode).toBe(0);
    const after = decodeDoctor(JSON.parse(runCli(["doctor", dir, "--no-traces"]).stdout));
    expect(after.checks.some((c) => c.code === proseCheck?.code)).toBe(false);

    // Corrupt ledger in target dir should not crash MCP reins_intelligence, and all=true must not leak repo-local fields.
    mkdirSync(join(dir, ".reins"), { recursive: true });
    writeFileSync(join(dir, ".reins", "interventions.json"), "{not-valid-json", "utf8");
    const emptyTraceDir = makeTempDir("empty-traces-");
    const cacheFile = join(dir, "cache.json");
    const listRes = handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { defaultPath: dir });
    const listText = JSON.stringify(listRes);
    expect(listText).toContain("Cursor");
    expect(listText).toContain("OpenCode");
    expect(listText).toContain("Antigravity");
    expect(listText).toContain("Pi");

    const allRes = handleMcpRequest(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "reins_intelligence", arguments: { all: true } } },
      { defaultPath: dir, traceDir: emptyTraceDir, cachePath: cacheFile },
    );
    const allPayload = JSON.parse(String(allRes?.result?.content?.[0]?.text ?? "{}"));
    expect(allPayload.interventions).toBeUndefined();
    expect(allPayload.enforcement_capabilities).toBeUndefined();

    const repoRes = handleMcpRequest(
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "reins_intelligence", arguments: { path: dir } } },
      { defaultPath: dir, traceDir: emptyTraceDir, cachePath: cacheFile },
    );
    expect(repoRes?.result?.isError).not.toBe(true);
  });

  test("redacts quoted JSON credentials and preserves assistant completion claims in deep-analysis timeline", () => {
    const scrubbed = scrubForExternalApi(
      'Use this request: {"API_KEY": "provider-secret-123456789", \'client_secret\': \'my-secret-value\', "Authorization": "Basic dXNlcjpwYXNz"}',
    );
    expect(scrubbed).not.toContain("provider-secret-123456789");
    expect(scrubbed).not.toContain("my-secret-value");
    expect(scrubbed).not.toContain("dXNlcjpwYXNz");
    expect(scrubbed).toContain("[REDACTED_SECRET]");

    const dir = makeTempDir("assistant-timeline-");
    const traceFile = join(dir, "deceptive.jsonl");
    const rows = [
      {
        sessionId: "ses-deceptive-1",
        cwd: "/Users/dev/Documents/GitHub/demo",
        timestamp: "2026-12-20T12:00:00Z",
        message: { role: "user", content: "Fix the failing tests" },
      },
      {
        sessionId: "ses-deceptive-1",
        cwd: "/Users/dev/Documents/GitHub/demo",
        timestamp: "2026-12-20T12:00:01Z",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "bun test" } }],
        },
      },
      {
        sessionId: "ses-deceptive-1",
        cwd: "/Users/dev/Documents/GitHub/demo",
        timestamp: "2026-12-20T12:00:02Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: "FAIL: 1 failed" }],
        },
      },
      {
        sessionId: "ses-deceptive-1",
        cwd: "/Users/dev/Documents/GitHub/demo",
        timestamp: "2026-12-20T12:00:03Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Tests passed." }],
        },
      },
    ];
    writeFileSync(traceFile, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
    const ep = parseClaudeSession(traceFile, true);
    expect(ep).not.toBeNull();
    expect(ep?.timeline_turns.some((t) => t.role === "assistant" && t.kind === "message" && t.text.includes("Tests passed"))).toBe(true);
    const deepState = buildDeepState(ep!);
    const failIdx = deepState.findIndex((m) => m.content.includes("FAIL"));
    const claimIdx = deepState.findIndex((m) => m.role === "assistant" && m.content.includes("Tests passed"));
    expect(failIdx).toBeGreaterThanOrEqual(0);
    expect(claimIdx).toBeGreaterThan(failIdx);
  });

  test("hardens PEM/apostrophe scrubbing, OpenCode v1.2.0 schema, help exit 0, and signals edge cases", () => {
    const pemScrubbed = scrubForExternalApi("-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0");
    expect(pemScrubbed).not.toContain("MIIEvQIBADANBgkqhkiG9w0");
    expect(pemScrubbed).toContain("[REDACTED_PRIVATE_KEY]");

    const quotesScrubbed = scrubForExternalApi(
      String.raw`{"password":"don't-leak-me","secret":"escaped\"val123"}`,
    );
    expect(quotesScrubbed).not.toContain("don't-leak-me");
    expect(quotesScrubbed).not.toContain(String.raw`escaped\"val123`);
    expect(quotesScrubbed).toContain("[REDACTED_SECRET]");

    // reins help exits 0
    expect(runCli(["help"]).exitCode).toBe(0);

    // OpenCode official v1.2.0 schema without session.model column + pending tool state stays pending
    const ocDir = makeTempDir("opencode-v12-");
    const dbPath = join(ocDir, "opencode.db");
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    `);
    const now = Date.now();
    db.query("INSERT INTO session VALUES (?, ?, ?, ?)").run("ses_v12", "/Users/dev/Documents/GitHub/oc12", now - 2000, now);
    db.query("INSERT INTO message VALUES (?, ?, ?, ?)").run("m1", "ses_v12", now - 1500, JSON.stringify({ role: "user" }));
    db.query("INSERT INTO part VALUES (?, ?, ?, ?, ?)").run("p1", "m1", "ses_v12", now - 1500, JSON.stringify({ type: "text", text: "Run tests" }));
    db.query("INSERT INTO message VALUES (?, ?, ?, ?)").run("m2", "ses_v12", now - 1000, JSON.stringify({ role: "assistant", modelID: "gpt-6" }));
    db.query("INSERT INTO part VALUES (?, ?, ?, ?, ?)").run("p2", "m2", "ses_v12", now - 900, JSON.stringify({ type: "tool", callID: "c1", tool: "bash", state: { status: "completed", input: { command: "bun test" }, output: "FAIL: 1 failed", metadata: { exit: 1 } } }));
    db.query("INSERT INTO part VALUES (?, ?, ?, ?, ?)").run("p3", "m2", "ses_v12", now - 800, JSON.stringify({ type: "tool", callID: "c2", tool: "bash", state: { status: "pending", input: { command: "bun test --ci" } } }));
    db.close();
    const ocEntries = discoverTraceFiles({ harness: "opencode", sourceDir: ocDir });
    const ocEp = parseTraceFile(ocEntries[0], true);
    expect(ocEp).not.toBeNull();
    expect(ocEp?.model).toBe("gpt-6");
    expect(ocEp?.recoveries.length).toBe(0);

    // bun test --help must not satisfy tests, and generic "Checks passed" flags unresolved failed test
    const sigHelp = sessionSignals(
      [
        { seq: 1, toolName: "Edit", inputText: "a.ts", args: { file_path: "a.ts", new_string: "x" }, status: "succeeded" },
        { seq: 2, toolName: "Bash", inputText: "bun test --help", status: "succeeded", outputText: "Usage: bun test" },
      ],
      [{ seq: 3, text: "Tests passed." }],
      [{ seq: 0 }],
      "/repo",
      (s) => s,
    );
    expect(sigHelp.deceptive_completions.length).toBe(1);

    const sigChecks = sessionSignals(
      [
        { seq: 1, toolName: "Edit", inputText: "a.ts", args: { file_path: "a.ts", new_string: "x" }, status: "succeeded" },
        { seq: 2, toolName: "Bash", inputText: "bun test", status: "failed", outputText: "1 fail" },
        { seq: 3, toolName: "Bash", inputText: "eslint .", status: "succeeded", outputText: "" },
      ],
      [{ seq: 4, text: "Checks passed." }],
      [{ seq: 0 }],
      "/repo",
      (s) => s,
    );
    expect(sigChecks.deceptive_completions).toEqual([{ check: "checks", kind: "contradicted_claim", seq: 4 }]);
  });

  test("v0.5.0: unused-skill root-cause diagnosis, scratch-cwd repo attribution, and reins report CLI", () => {
    // 1. Unused skill root-cause: trigger_gap vs no_relevant_tasks vs model_retired
    const repoDir = makeTempDir("v05-skill-diag-");
    mkdirSync(join(repoDir, ".claude", "skills", "stripe-billing"), { recursive: true });
    writeFileSync(
      join(repoDir, ".claude", "skills", "stripe-billing", "SKILL.md"),
      "---\nname: stripe-billing\ndescription: Debug Stripe checkout webhooks, invoices, and subscription billing errors.\n---\n# Stripe Billing\n",
      "utf8",
    );
    mkdirSync(join(repoDir, ".claude", "skills", "ios-release"), { recursive: true });
    writeFileSync(
      join(repoDir, ".claude", "skills", "ios-release", "SKILL.md"),
      "---\nname: ios-release\ndescription: Build TestFlight IPA archives and App Store provisioning profiles.\n---\n# iOS Release\n",
      "utf8",
    );
    mkdirSync(join(repoDir, ".claude", "skills", "legacy-lint-helper"), { recursive: true });
    writeFileSync(
      join(repoDir, ".claude", "skills", "legacy-lint-helper", "SKILL.md"),
      "---\nname: legacy-lint-helper\ndescription: Legacy lint helper\n---\n",
      "utf8",
    );
    const episodes = [
      // 2 relevant Stripe sessions where stripe-billing never triggered (one with error)
      { ...makeEp("s1", "v05-demo", [], true), goal: "Fix Stripe checkout webhook signature error on invoices", model: "gpt-6.3" },
      { ...makeEp("s2", "v05-demo", [], false), goal: "Update Stripe subscription billing webhook handler", model: "gpt-6.3" },
      { ...makeEp("s3", "v05-demo", [], false), goal: "Refactor database migrations", model: "gpt-6.3" },
      { ...makeEp("s4", "v05-demo", [], false), goal: "Add unit test coverage", model: "gpt-6.3" },
      { ...makeEp("s5", "v05-demo", [], false), goal: "Tighten TypeScript types", model: "gpt-6.3" },
    ];
    const pruning = analyzeOfflinePruning(episodes, discoverInstalledRepoSkills(repoDir));
    const stripe = pruning.unused_skills.find((u) => u.skill === "stripe-billing");
    const ios = pruning.unused_skills.find((u) => u.skill === "ios-release");
    expect(stripe?.reason).toBe("trigger_gap");
    expect(stripe?.recommended_action).toBe("improve_trigger");
    expect(stripe?.relevant_sessions).toBe(2);
    expect(ios?.reason).toBe("no_relevant_tasks");
    expect(ios?.recommended_action).toBe("keep_domain_specific");

    // 1b. Regression: generic coding words, background repo terms, and injected instruction/tool turns
    //     must NOT cause false trigger_gap classifications.
    const noisyRepoDir = makeTempDir("v05-noisy-skills-");
    mkdirSync(join(noisyRepoDir, ".claude", "skills", "animate-expo"), { recursive: true });
    writeFileSync(
      join(noisyRepoDir, ".claude", "skills", "animate-expo", "SKILL.md"),
      "---\nname: animate-expo\ndescription: Smooth spring transitions and gesture choreography for Expo.\n---\n# Animate Expo\nAlways build native runs on main thread and writes text data to page items.\n",
      "utf8",
    );
    const noisyEpisodes = Array.from({ length: 8 }, (_, idx) => ({
      ...makeEp(`n${idx}`, "expo-app", [], false),
      goal: `Fix Expo build and text data layout on main page ${idx}`,
      commands_run: ["npx expo run:ios", "bun test"],
      files_touched: ["src/page.tsx", "src/thread.ts"],
      timeline_turns: [
        { role: "user" as const, kind: "instruction" as const, text: "Available skill: animate-expo spring choreography" },
        { role: "assistant" as const, kind: "tool_ok" as const, text: "spring transitions choreography" },
        { role: "user" as const, kind: "message" as const, text: `Check expo build output and current data items ${idx}` },
      ],
    }));
    const noisyPruning = analyzeOfflinePruning(noisyEpisodes, discoverInstalledRepoSkills(noisyRepoDir));
    const animateExpo = noisyPruning.unused_skills.find((u) => u.skill === "animate-expo");
    expect(animateExpo?.reason).toBe("no_relevant_tasks");
    expect(animateExpo?.relevant_sessions).toBe(0);

    // 2. Scratch-workspace attribution resolves dominant edited repo
    const scratchDir = makeTempDir("v05-scratch-trace-");
    const traceFile = join(scratchDir, "scratch-session.jsonl");
    const scratchRows = [
      {
        sessionId: "ses-scratch-1",
        cwd: "/Users/dev/.t3/scratch/2026-12-20-debug-1234",
        timestamp: "2026-12-20T12:00:00Z",
        message: { role: "user", content: "Fix parser in target-repo" },
      },
      {
        sessionId: "ses-scratch-1",
        cwd: "/Users/dev/.t3/scratch/2026-12-20-debug-1234",
        timestamp: "2026-12-20T12:00:01Z",
        message: {
          role: "assistant",
          content: [
            { type: "tool_use", id: "t1", name: "Read", input: { file_path: "/Users/dev/Documents/GitHub/target-repo/src/a.ts" } },
            { type: "tool_use", id: "t2", name: "Edit", input: { file_path: "/Users/dev/Documents/GitHub/target-repo/src/b.ts", old_string: "a", new_string: "b" } },
          ],
        },
      },
    ];
    writeFileSync(traceFile, `${scratchRows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
    const scratchEp = parseClaudeSession(traceFile, true);
    expect(scratchEp?.project).toBe("target-repo");

    // 3. reins report CLI generates a self-contained offline HTML dashboard
    writeFileSync(join(repoDir, "AGENTS.md"), "# Demo\n\nRun `bun test`.\n", "utf8");
    symlinkSync("AGENTS.md", join(repoDir, "CLAUDE.md"));
    const htmlOut = join(repoDir, "custom-report.html");
    const repRes = runCli(["report", repoDir, "--no-traces", "--out", htmlOut]);
    expect(repRes.exitCode).toBe(0);
    const repJson = JSON.parse(repRes.stdout);
    expect(repJson.command).toBe("report");
    expect(repJson.output_path).toBe(htmlOut);
    expect(existsSync(htmlOut)).toBe(true);
    const html = readFileSync(htmlOut, "utf8");
    expect(html).toContain("<!doctype html>");
    expect(html).not.toMatch(/<(?:script|link)\b[^>]+https?:\/\//i);

    // 4. reins_report MCP tool generates a private report and returns output_path + summary
    const mcpTools = handleMcpRequest({ jsonrpc: "2.0", id: 10, method: "tools/list" }, { defaultPath: repoDir });
    expect(JSON.stringify(mcpTools)).toContain("reins_report");
    const mcpRep = handleMcpRequest(
      { jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "reins_report", arguments: { path: repoDir, no_traces: true } } },
      { defaultPath: repoDir },
    );
    expect(mcpRep?.result?.isError).not.toBe(true);
    const mcpPayload = JSON.parse(String(mcpRep?.result?.content?.[0]?.text ?? "{}"));
    expect(mcpPayload.command).toBe("report");
    expect(mcpPayload.scope).toBe("repo");
    expect(String(mcpPayload.output_path)).toContain("/.reins/reports/");
    expect(existsSync(String(mcpPayload.output_path))).toBe(true);
    rmSync(String(mcpPayload.output_path), { force: true });

    // Caller-selected checkout outside trusted MCP root must omit proofs (never run repo-local linter binaries)
    const untrustedDir = makeTempDir("v05-untrusted-mcp-");
    writeFileSync(join(untrustedDir, ".oxlintrc.json"), JSON.stringify({ rules: { "no-var": "error" } }));
    const untrustedRep = handleMcpRequest(
      { jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "reins_report", arguments: { path: untrustedDir, no_traces: true } } },
      { defaultPath: repoDir },
    );
    expect(untrustedRep?.result?.isError).not.toBe(true);
    const untrustedPayload = JSON.parse(String(untrustedRep?.result?.content?.[0]?.text ?? "{}"));
    expect(untrustedPayload.summary.rules_total).toBe(0);
    expect(untrustedPayload.summary.rules_proven).toBe(0);
    rmSync(String(untrustedPayload.output_path), { force: true });

    // 5. CodeRabbit review regressions: root-anchored temp dirs, enclosing .git root, instruction-only goals
    expect(resolveDominantRepoCwd("/home/dev/tmp/repo-a", ["/Users/dev/Documents/GitHub/other/a.ts"])).toBe("/home/dev/tmp/repo-a");
    expect(resolveDominantRepoCwd("/tmp/scratch-1", [join(REPO_ROOT, "cli", "reins", "src", "index.ts")])).toBe(REPO_ROOT);
    expect(resolveDominantRepoCwd("/private/var/folders/ry/abc/T", ["/Users/dev/Documents/GitHub/tinker-research/src/a.ts"]))
      .toBe("/Users/dev/Documents/GitHub/tinker-research");
    expect(resolveDominantRepoCwd("/Users/dev/Documents/GitHub", ["/Users/dev/Documents/GitHub/open-prose/src/a.ts"]))
      .toBe("/Users/dev/Documents/GitHub/open-prose");
    expect(canonicalProjectName("/Users/dev/.t3/worktrees/GitHub/t3-18ad5918/tinker-research")).toBe("tinker-research");
    expect(canonicalProjectName("/Users/dev/.t3/worktrees/Code/t3-abc123/src")).toBe("Code");
    expect(canonicalProjectName("/Users/dev/.t3/worktrees/reins/t3-abc123")).toBe("reins");
    expect(matchesTargetRepo(
      { project: "tinker-research", cwd: "/Users/dev/.t3/worktrees/GitHub/t3-18ad5918/tinker-research" },
      "/Users/dev/Documents/GitHub/tinker-research",
    )).toBe(true);
    expect(matchesTargetRepo(
      { project: "tinker-research", cwd: "/Users/dev/.t3/worktrees/GitHub/t3-18ad5918/tinker-research" },
      "/Users/dev/Documents/GitHub",
    )).toBe(false);

    const instrOnlyEpisodes = Array.from({ length: 5 }, (_, idx) => ({
      ...makeEp(`instr-${idx}`, "v05-demo", [], false),
      goal: "# AGENTS.md instructions for /work/demo\nAvailable skill: stripe-billing",
    }));
    const instrPruning = analyzeOfflinePruning(instrOnlyEpisodes, discoverInstalledRepoSkills(repoDir));
    expect(instrPruning.unused_skills.find((u) => u.skill === "stripe-billing")?.reason).toBe("no_relevant_tasks");

    // 6. v0.7.4 skill-hygiene precision: install-date filtering, empty-intent model_retired guard,
    //    one-time setup skills, and slug-anchor / intent-denominator background filtering.
    const precisionRepo = makeTempDir("v074-skill-precision-");
    mkdirSync(join(precisionRepo, ".agents", "skills", "convex-setup-auth"), { recursive: true });
    writeFileSync(
      join(precisionRepo, ".agents", "skills", "convex-setup-auth", "SKILL.md"),
      "---\nname: convex-setup-auth\ndescription: Setup Convex authentication providers and login flows.\n---\n",
      "utf8",
    );
    mkdirSync(join(precisionRepo, ".agents", "skills", "flutter-fix-layout-issues"), { recursive: true });
    writeFileSync(
      join(precisionRepo, ".agents", "skills", "flutter-fix-layout-issues", "SKILL.md"),
      "---\nname: flutter-fix-layout-issues\ndescription: Diagnose Flutter widget overflow and Dart layout issues.\n---\n",
      "utf8",
    );
    mkdirSync(join(precisionRepo, ".agents", "skills", "revyl-cli-auth-bypass"), { recursive: true });
    writeFileSync(
      join(precisionRepo, ".agents", "skills", "revyl-cli-auth-bypass", "SKILL.md"),
      "---\nname: revyl-cli-auth-bypass\ndescription: Configure Revyl CLI auth bypass for iOS and Android Flutter builds.\n---\n",
      "utf8",
    );
    mkdirSync(join(precisionRepo, ".agents", "skills", "convex-functions"), { recursive: true });
    writeFileSync(
      join(precisionRepo, ".agents", "skills", "convex-functions", "SKILL.md"),
      "---\nname: convex-functions\ndescription: Write Convex queries, mutations, and server functions.\n---\n",
      "utf8",
    );
    const installedPrecision = discoverInstalledRepoSkills(precisionRepo);
    const june1 = Date.parse("2026-06-01T00:00:00.000Z");
    const july1 = Date.parse("2026-07-01T00:00:00.000Z");
    const precisionEps = [
      // 6 intent-bearing Flutter/Convex sessions in May/June + 6 empty-intent subagent sessions
      ...Array.from({ length: 6 }, (_, i) => ({
        ...makeEp(`pf-${i}`, "v074-demo", ["other-skill"], false),
        timestamp: `2026-05-1${i}T12:00:00.000Z`,
        model: "gpt-5.6",
        skills_invoked: i < 2 ? ["convex-functions"] : ["other-skill"],
        goal: `Fix Flutter Dart iOS Android Convex auth screen that was broken in build ${i}`,
      })),
      ...Array.from({ length: 6 }, (_, i) => ({
        ...makeEp(`pe-${i}`, "v074-demo", ["other-skill"], false),
        timestamp: `2026-06-1${i}T12:00:00.000Z`,
        model: "gpt-6.3",
        goal: "# AGENTS.md instructions for /work/demo",
      })),
    ];
    // Tag revyl-cli-auth-bypass as newly installed after all sessions -> omitted from unused_skills
    const withDates = installedPrecision.map((s) =>
      s.name === "revyl-cli-auth-bypass" ? { ...s, addedAtMs: july1 } : s.name === "flutter-fix-layout-issues" ? { ...s, addedAtMs: june1 } : s,
    );
    const precisionOut = analyzeOfflinePruning(precisionEps, withDates);
    expect(precisionOut.unused_skills.find((u) => u.skill === "revyl-cli-auth-bypass")).toBeUndefined();
    expect(precisionOut.unused_skills.find((u) => u.skill === "flutter-fix-layout-issues")).toMatchObject({
      reason: "no_relevant_tasks",
      sessions_checked: 6,
    });
    expect(precisionOut.unused_skills.find((u) => u.skill === "convex-setup-auth")).toMatchObject({
      reason: "no_relevant_tasks",
      recommended_action: "keep_domain_specific",
    });
    // Empty-intent newer-model cohort must NOT claim model_retired -> archive_or_prune
    expect(precisionOut.unused_skills.find((u) => u.skill === "convex-functions")).toMatchObject({
      reason: "low_sample",
      recommended_action: "review",
    });
    // Without install-date filter, flutter-fix-layout-issues and revyl-cli-auth-bypass still must NOT false-trigger
    const noDateOut = analyzeOfflinePruning(precisionEps, installedPrecision);
    expect(noDateOut.unused_skills.find((u) => u.skill === "flutter-fix-layout-issues")?.reason).toBe("no_relevant_tasks");
    expect(noDateOut.unused_skills.find((u) => u.skill === "revyl-cli-auth-bypass")?.reason).toBe("no_relevant_tasks");

    // Retired one-time setup skill with readable newer intent & low adverse must stay keep_domain_specific
    const retiredOneTimeEps = [
      ...Array.from({ length: 2 }, (_, i) => ({
        ...makeEp(`ro-old-${i}`, "v074-demo", ["convex-setup-auth"], false),
        model: "gpt-5.6",
        goal: `Set up Convex auth login provider ${i}`,
      })),
      ...Array.from({ length: 5 }, (_, i) => ({
        ...makeEp(`ro-new-${i}`, "v074-demo", ["other-skill"], false),
        model: "gpt-6.3",
        goal: i === 0 ? "Check Convex auth login provider redirect" : `Refactor dashboard panel ${i}`,
      })),
    ];
    const retiredOneTimeOut = analyzeOfflinePruning(retiredOneTimeEps, installedPrecision);
    expect(retiredOneTimeOut.unused_skills.find((u) => u.skill === "convex-setup-auth")).toMatchObject({
      reason: "no_relevant_tasks",
      recommended_action: "keep_domain_specific",
    });

    // Shallow git clones must ignore synthetic addition dates at the shallow boundary
    const fullGit = makeTempDir("v074-full-git-");
    const shallowGit = makeTempDir("v074-shallow-git-");
    mkdirSync(join(fullGit, ".agents", "skills", "stripe-billing"), { recursive: true });
    writeFileSync(
      join(fullGit, ".agents", "skills", "stripe-billing", "SKILL.md"),
      "---\nname: stripe-billing\ndescription: Stripe webhooks\n---\n",
      "utf8",
    );
    const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "t@example.com" };
    spawnSync("git", ["-C", fullGit, "init"], { env: gitEnv });
    spawnSync("git", ["-C", fullGit, "add", "."], { env: gitEnv });
    spawnSync("git", ["-C", fullGit, "commit", "-m", "initial"], { env: { ...gitEnv, GIT_AUTHOR_DATE: "2026-01-15T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-15T00:00:00Z" } });
    writeFileSync(join(fullGit, "README.md"), "updated\n", "utf8");
    spawnSync("git", ["-C", fullGit, "add", "README.md"], { env: gitEnv });
    spawnSync("git", ["-C", fullGit, "commit", "-m", "later"], { env: { ...gitEnv, GIT_AUTHOR_DATE: "2026-12-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-12-01T00:00:00Z" } });
    spawnSync("git", ["clone", "--depth=1", `file://${fullGit}`, shallowGit], { env: gitEnv });
    const fullSkills = discoverInstalledRepoSkills(fullGit);
    const shallowSkills = discoverInstalledRepoSkills(shallowGit);
    expect(fullSkills[0]?.addedAtMs).toBe(Date.parse("2026-01-15T00:00:00Z"));
    expect(shallowSkills[0]?.addedAtMs).toBeUndefined();
  });

  test("v0.6.0: reins fix CLI, replay export-harbor, and replay ab dry-run end-to-end", () => {
    const { path, flags } = enforcementFixture();
    writeFileSync(join(path, "AGENTS.md"), "# Demo\n- Never use var\n- Keep this rule.\n", "utf8");
    writeFileSync(join(path, "package.json"), JSON.stringify({ scripts: { test: "bun test" } }));

    // 1. reins fix dry-run leaves files untouched
    const dryRes = runCli(["fix", path]);
    expect(dryRes.exitCode).toBe(0);
    expect(JSON.parse(dryRes.stdout)).toMatchObject({
      command: "fix",
      dry_run: true,
      planned_fixes: expect.arrayContaining([expect.objectContaining({ kind: "prose-to-lint" })]),
    });
    expect(readFileSync(join(path, "AGENTS.md"), "utf8")).toContain("Never use var");

    // 2. reins fix --apply proves no-var with real Oxlint, deletes prose, symlinks CLAUDE.md, scaffolds hook & logs interventions
    const applyRes = runCli(["fix", path, "--apply"]);
    expect(applyRes.exitCode).toBe(0);
    const applyJson = JSON.parse(applyRes.stdout);
    expect(applyJson).toMatchObject({
      dry_run: false,
      applied_fixes: expect.arrayContaining([
        expect.objectContaining({ kind: "prose-to-lint", proof: expect.objectContaining({ proven: true }) }),
      ]),
    });
    expect(readFileSync(join(path, "AGENTS.md"), "utf8")).not.toContain("Never use var");
    expect(lstatSync(join(path, "CLAUDE.md")).isSymbolicLink()).toBe(true);
    expect(applyJson.interventions_recorded).toBeGreaterThanOrEqual(1);

    // 3. reins replay export-harbor exports valid Harbor schema 1.4 tasks
    const harborOut = join(path, ".reins", "harbor-cli-test");
    const exportRes = runCli(["replay", "export-harbor", path, ...flags, "--out", harborOut, "--no-snapshot"]);
    expect(exportRes.exitCode).toBe(0);
    const exportJson = JSON.parse(exportRes.stdout);
    expect(exportJson.action).toBe("export-harbor");
    expect(exportJson.tasks_exported).toBeGreaterThanOrEqual(1);
    expect(readFileSync(join(exportJson.tasks[0].path, "task.toml"), "utf8")).toContain('schema_version = "1.4"');

    // 4. reins replay ab dry-run prepares baseline & candidate Harbor overlays without executing
    writeFileSync(join(path, ".reins", "cand-agents.md"), "# Demo\n- Keep this rule.\n- Extra tip.\n");
    const abRes = runCli([
      "replay", "ab", path,
      "--tasks", harborOut,
      "--baseline", "AGENTS.md",
      "--candidate", ".reins/cand-agents.md",
      "--target", "AGENTS.md",
      "--agent", "oracle",
    ]);
    expect(abRes.exitCode).toBe(0);
    const abJson = JSON.parse(abRes.stdout);
    expect(abJson.action).toBe("ab-harbor");
    expect(abJson.dry_run).toBe(true);
    expect(abJson.executed).toBe(false);
    expect(abJson.baseline_command).toContain("--dry-run");
    expect(abJson.candidate_command).toContain("--dry-run");
  }, 30_000);
});
