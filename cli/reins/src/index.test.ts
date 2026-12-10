import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { handleMcpRequest } from "./lib/commands/mcp";
import { classifyGraduation, collapseCorrelatedItems, computeEvidenceMetrics } from "./lib/traces/analyzer";
import {
  canonicalProjectName,
  extractErrorSignature,
  isIntentEligible,
  parseClaudeSession,
  redactText,
  unwrapCodexInput,
} from "./lib/traces/parser";

const CLI_PATH = resolve(import.meta.dir, "index.ts");
const REPO_ROOT = resolve(import.meta.dir, "../../..");

const tempDirs: string[] = [];

function makeTempDir(prefix = "reins-v2-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runCli(args: string[]): { stdout: string; stderr: string; exitCode: number } {
  const proc = Bun.spawnSync(["bun", CLI_PATH, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
    exitCode: proc.exitCode,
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
  writeFileSync(join(dir, filename), `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`, "utf-8");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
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

    const content = readFileSync(join(dir, "AGENTS.md"), "utf-8");
    expect(content).toContain("# demo-app");
    expect(content).toContain("bun test");
    expect(content.split("\n").length).toBeLessThan(40);
  });

  test("refuses to overwrite without --force and overwrites with --force", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "AGENTS.md"), "# custom\n");
    const first = runCli(["init", dir, "--no-claude-link"]);
    expect(first.exitCode).toBe(0);
    expect(JSON.parse(first.stdout).skipped).toContain("AGENTS.md");
    expect(readFileSync(join(dir, "AGENTS.md"), "utf-8")).toBe("# custom\n");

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
    const doc1 = JSON.parse(res1.stdout);
    expect(
      doc1.checks.some(
        (c: { code: string; status: string }) => c.code === "instructions.root-missing" && c.status === "fail",
      ),
    ).toBe(true);

    writeFileSync(join(empty, "AGENTS.md"), "# Demo\nSee [Missing Doc](docs/missing.md) and [Valid](README.md).\n");
    writeFileSync(join(empty, "README.md"), "# Readme\n");
    const res2 = runCli(["doctor", empty, "--no-traces"]);
    const doc2 = JSON.parse(res2.stdout);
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
    const mcpServers: Record<string, object> = {};
    for (let i = 0; i < 12; i++) mcpServers[`srv-${i}`] = {};
    writeFileSync(join(dir, ".claude", "mcp.json"), JSON.stringify({ mcpServers }));
    mkdirSync(join(dir, ".reins"), { recursive: true });
    writeFileSync(
      join(dir, ".reins", "custom-checks.json"),
      JSON.stringify({ checks: [{ name: "has-biome", type: "file-exists", path: "biome.json" }] }),
    );

    const res = runCli(["doctor", dir, "--no-traces"]);
    expect(res.exitCode).toBe(0);
    const doc = JSON.parse(res.stdout);
    const codes = new Map(doc.checks.map((c: { code: string; status: string }) => [c.code, c.status]));
    expect(codes.get("instructions.concise")).toBe("pass");
    expect(codes.get("instructions.adapter-sync")).toBe("pass");
    expect(codes.get("mechanical.linter")).toBe("pass");
    expect(codes.get("mechanical.back-pressure")).toBe("pass");
    expect(codes.get("mechanical.hooks")).toBe("pass");
    expect(codes.get("mechanical.mcp-bloat")).toBe("warn");
    expect(codes.get("custom.has-biome")).toBe("pass");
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
    writeFileSync(traceFile, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf-8");

    const ep = parseClaudeSession(traceFile);
    expect(ep?.recoveries.length).toBe(1);
    expect(ep?.recoveries[0]?.recovery_tool).toBe("Bash");
    expect(ep?.recoveries[0]?.recovery_input).toBe("npm install && npm test");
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

  test("classifies graduation targets (hook-or-script vs local-recall vs agents-md)", () => {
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
    const doc = JSON.parse(doctorRes.stdout);
    expect(doc.trace_summary.sessions_matched).toBe(2);
    expect(doc.trace_summary.verified_recoveries).toBe(1);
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
    expect((initResp?.result as { serverInfo?: { name?: string } })?.serverInfo?.name).toBe("reins");

    const callResp = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "reins_recall_fix", arguments: { error_text: "Cannot find module mcp-connection.cjs" } },
      },
      { traceDir },
    );
    const contentText = (callResp?.result as { content?: Array<{ text?: string }> })?.content?.[0]?.text ?? "[]";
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
    const readme = readFileSync(join(REPO_ROOT, "README.md"), "utf-8");
    const agents = readFileSync(join(REPO_ROOT, "AGENTS.md"), "utf-8");
    const skill = readFileSync(join(REPO_ROOT, "skill/Reins/SKILL.md"), "utf-8");

    expect(readme).toContain("reins-cli@latest doctor");
    expect(readme).toContain("reins-cli@latest traces");
    expect(agents).toContain("cli/reins/src/index.ts");
    expect(agents).toContain("skill/Reins/SKILL.md");
    expect(skill).toContain("reins doctor .");
    expect(skill).toContain("reins traces .");
    expect(skill).toContain("reins recall");
  });
});
