import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { saveReplayCases } from "./cases";
import type { ReplayCase } from "./cases";
import { exportHarborTasks, runHarborAb } from "./harbor";
import type { HarborAbOptions } from "./harbor";

const temp: Array<string> = [];
function repo(): string {
  const root = mkdtempSync(join(tmpdir(), "reins-harbor-"));
  temp.push(root);
  return root;
}

afterEach(() => {
  for (const root of temp.splice(0)) {rmSync(root, { recursive: true, force: true });}
});

function put(root: string, path: string, data: string) {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
}

function read(root: string, path: string) {
  return readFileSync(join(root, path), "utf8");
}

const secret = "sk-" + "sensitive".repeat(4);
const lint: ReplayCase = {
  id: "case_aa", schema_version: "1.0", project: "private", created_at: "2026-01-01", source_harnesses: ["codex"],
  title: `Fix lint ${secret} alice@example.com --token hiddenvalue`, failure_signature: "no-var",
  safe_offline_only: true, support_sessions: 2, kind: "lint-fixture",
  task: {
    rule_kind: "no-var",
    violating_fixture: { filename: "fixture.js", content: "export var x = 1;" },
    compliant_fixture: { filename: "fixture.js", content: "export const x = 1;" },
  },
};
const docs: ReplayCase = {
  ...lint, id: "case_bb", kind: "doc-drift-check", task: { documented_command: "npm run old", working_fix: "npm test" },
};
const recovery: ReplayCase = {
  ...lint, id: "case_cc", kind: "recovery-regression", task: { expected_recovery_pattern: "echo dangerous > pwned" },
};
const skill: ReplayCase = {
  ...lint, id: "case_dd", kind: "skill-guard", task: { guarded_skill: "legacy" },
};

test("exports a saved private Harbor 1.4 suite and separate-verifier artifacts for every kind", () => {
  const root = repo();
  put(root, "package.json", JSON.stringify({ scripts: { typecheck: "tsc" } }));
  put(root, "bun.lock", "");
  put(root, "eslint.config.js", "export default [{rules:{'no-var':'error'}}]");
  saveReplayCases([lint, docs, recovery, skill], join(root, ".reins/cases"));
  const result = exportHarborTasks({ targetDir: root });
  expect(result).toMatchObject({ command: "replay", action: "export-harbor", schema_version: "1.0", tasks_exported: 4 });
  expect(statSync(result.out_dir).mode & 0o777).toBe(0o700);
  for (const task of result.tasks) {
    expect(task.has_oracle).toBe(true);
    const config = read(task.path, "task.toml");
    expect(Bun.TOML.parse(config)).toMatchObject({
      schema_version: "1.4", metadata: { kind: task.kind, reins_id: task.id },
      verifier: { environment_mode: "separate", collect: [] },
      environment: { network_mode: "public", os: "linux", mcp_servers: [] },
    });
    expect(config).toContain("/app");
    for (const path of ["task.toml", "instruction.md", "tests/test.sh", "solution/solve.sh", "environment/Dockerfile"]) {
      const script = path.endsWith(".sh");
      expect(statSync(join(task.path, path)).mode & 0o777).toBe(script ? 0o755 : 0o600);
      const content = read(task.path, path);
      expect(content).not.toContain(secret);
      expect(content).not.toMatch(/alice|hiddenvalue|dangerous/);
      if (script) {expect(spawnSync("sh", ["-n", join(task.path, path)]).status).toBe(0);}
    }
    const verify = read(task.path, "tests/test.sh");
    expect(verify).toContain("/logs/verifier/reward.txt");
    expect(verify).toContain("/logs/verifier/reward.json");
    expect(read(task.path, "environment/Dockerfile")).toContain("bun install");
  }
  expect(read(result.tasks[0].path, "tests/test.sh")).toContain("eslint");
  expect(read(result.tasks[2].path, "tests/test.sh")).toContain("bun run typecheck");
  expect(read(result.tasks[3].path, "solution/solve.sh")).toContain("legacy");
  const smaller = exportHarborTasks({ targetDir: root, cases: [lint], includeSnapshot: false });
  expect(readdirSync(smaller.out_dir)).toEqual([smaller.tasks[0].slug]);
  expect(existsSync(join(smaller.tasks[0].path, "environment/repo.tar.gz"))).toBe(false);
  expect(read(smaller.tasks[0].path, "environment/Dockerfile")).toContain("COPY reins-probe.js");
  const mixedNoSnap = exportHarborTasks({
    targetDir: root,
    cases: [lint, docs, recovery, skill],
    includeSnapshot: false,
  });
  expect(mixedNoSnap.tasks.map((t) => t.kind)).toEqual(["lint-fixture"]);
  expect(mixedNoSnap.skipped_cases?.map((s) => s.kind)).toEqual([
    "doc-drift-check",
    "recovery-regression",
    "skill-guard",
  ]);
});

test("the archive excludes nested secrets, tokens in source code, symlinks and generated directories", () => {
  const root = repo();
  put(root, "src/main.js", "ok");
  for (const name of [".env", ".env.prod", "cert.pem", "private.key", ".reins/cache", ".git/config", "node_modules/bin", "dist/out", ".DS_Store"]) {
    put(root, "src/" + name, "sensitive");
  }
  put(root, "token.js", `export const key = "${secret}"`);
  put(root, "config.json", '{"api_key":"exampleverysecret"}');
  symlinkSync(join(root, "src/.env"), join(root, "link"));
  const [task] = exportHarborTasks({ targetDir: root, cases: [lint], outDir: "custom" }).tasks;
  const archive = join(task.path, "environment/repo.tar.gz");
  expect(statSync(archive).mode & 0o777).toBe(0o600);
  const unpacked = repo();
  expect(spawnSync("tar", ["-xzf", archive, "-C", unpacked]).status).toBe(0);
  expect(readdirSync(unpacked)).toEqual(["src"]);
  expect(readdirSync(join(unpacked, "src"))).toEqual(["main.js"]);
  expect(read(unpacked, "src/main.js")).toBe("ok");
});

test("oracle corrects literal docs without executing trace text, verifier reports both outcomes", () => {
  const root = repo();
  const command = "npm run old '$(touch pwned)'";
  const [task] = exportHarborTasks({ targetDir: root, cases: [{ ...docs, task: {
    documented_command: command, working_fix: "npm test",
  } }] }).tasks;
  put(root, "AGENTS.md", "Run " + command);
  function run(path: string) {
    const input = read(task.path, path).replaceAll("/logs/verifier", "logs").replace("cd /app", "cd .");
    return spawnSync("sh", [], { cwd: root, input }).status;
  }
  expect(run("tests/test.sh")).toBe(1);
  expect(read(root, "logs/reward.txt")).toBe("0\n");
  expect(run("solution/solve.sh")).toBe(0);
  expect(read(root, "AGENTS.md")).toBe("Run npm test\n");
  expect(run("tests/test.sh")).toBe(0);
  expect(read(root, "logs/reward.json")).toBe('{"reward":1}\n');
  expect(existsSync(join(root, "pwned"))).toBe(false);
});

function setup(): HarborAbOptions {
  const root = repo();
  put(root, "baseline.md", "old");
  put(root, "candidate.md", "new");
  exportHarborTasks({ targetDir: root, cases: [lint, docs] });
  return { targetDir: root, baselinePath: "baseline.md", candidatePath: "candidate.md", targetRelPath: "AGENTS.md" };
}

test("default dry run never starts Harbor and appends just one final overlay layer per task", () => {
  const options = setup();
  const result = runHarborAb({ ...options, model: "test-model", agent: "oracle", trials: 2, concurrency: 3,
    runner: () => {throw new Error("Unexpected invocation");} });
  expect(result.dry_run).toBe(true);
  expect(result.executed).toBe(false);
  for (const side of ["baseline", "candidate"] as const) {
    const tasks = join(result.workspace_dir, side);
    const job = result.workspace_dir.split("/").at(-1) + "-" + side;
    expect(result[`${side}_command`]).toEqual(["harbor", "run", "-p", tasks, "-a", "oracle", "-m", "test-model",
      "-e", "docker", "-o", result.jobs_dir, "--job-name", job, "-k", "2", "-n", "3", "-q", "--dry-run"]);
    for (const slug of readdirSync(tasks)) {
      const env = join(tasks, slug, "environment");
      expect(read(env, "reins-overlay")).toBe(side === "baseline" ? "old" : "new");
      const original = read(options.targetDir, `.reins/harbor-tasks/${slug}/environment/Dockerfile`);
      expect(read(env, "Dockerfile")).toBe(original + "COPY reins-overlay /app/AGENTS.md\n");
    }
  }
});

test("directory overlays reject traversal, credentials, and links even in dry runs", () => {
  const options = { ...setup(), baselinePath: "before", candidatePath: "after", targetRelPath: ".agents/skills/example" };
  const root = options.targetDir;
  put(root, "before/SKILL.md", "before");
  put(root, "after/SKILL.md", "after");
  const result = runHarborAb(options);
  expect(read(result.workspace_dir, "candidate/reins-aa/environment/reins-overlay/SKILL.md")).toBe("after");
  for (const side of ["baseline", "candidate"] as const) {
    const dockerfile = read(result.workspace_dir, `${side}/reins-aa/environment/Dockerfile`);
    expect(dockerfile).toContain(
      "RUN rm -rf '/app/.agents/skills/example' && mkdir -p '/app/.agents/skills/example'\nCOPY reins-overlay/ /app/.agents/skills/example/",
    );
  }
  for (const targetRelPath of ["../escape", "/abs", "inside/../escape", "a\nRUN false", ".env"]) {
    expect(() => runHarborAb({ ...options, targetRelPath })).toThrow();
  }
  expect(() => runHarborAb({ ...options, baselinePath: "../outside" })).toThrow();
  put(root, "after/.env", "private");
  expect(() => runHarborAb(options)).toThrow();
  rmSync(join(root, "after/.env"));
  symlinkSync(join(root, "baseline.md"), join(root, "after/link"));
  expect(() => runHarborAb(options)).toThrow();
});

function paired(baseline: Array<Array<number>>, candidate: Array<Array<number>>) {
  const options = setup();
  let calls = 0;
  const report = runHarborAb({ ...options, execute: true, trials: baseline[0].length, runner: (bin, args) => {
    expect(bin).toBe("harbor");
    expect(args).not.toContain("--dry-run");
    const arg = (name: string) => args[args.indexOf(name) + 1];
    const job = join(arg("-o"), arg("--job-name"));
    const scores = calls++ === 0 ? baseline : candidate;
    for (const [i, slug] of readdirSync(arg("-p")).sort().entries()) {
      for (const [trial, reward] of scores[i].entries()) {
        const dir = join(job, `${slug}__${trial}`);
        if (trial > 0) {
          put(dir, "result.json", JSON.stringify({ task_name: slug, verifier_result: { rewards: { reward } } }));
        } else if (i === 0) {put(dir, "verifier/reward.txt", String(reward));}
        else {put(dir, "verifier/reward.json", JSON.stringify({ reward }));}
      }
    }
    return { status: 0 };
  } });
  expect(calls).toBe(2);
  return report;
}

test("paired scores average every trial and promote only gains without regressions", () => {
  const report = paired([[0, 0], [1, 0]], [[1, 0], [1, 0]]);
  expect(report).toMatchObject({
    baseline_pass_rate: 0.25, candidate_pass_rate: 0.5, pass_rate_delta: 0.25,
    improved: 1, regressed: 0, unchanged: 1, verdict: "promote",
  });
  expect(report.tasks[0]).toEqual({ task: "reins-aa", baseline_rate: 0, candidate_rate: 0.5, delta: 0.5, outcome: "improved" });
  expect(paired([[0, 0], [1, 1]], [[1, 1], [1, 0]])).toMatchObject({ improved: 1, regressed: 1, verdict: "reject" });
  expect(paired([[0], [1]], [[0], [1]])).toMatchObject({ unchanged: 2, verdict: "inconclusive" });
  expect(() => paired([[0], [1]], [[1], []])).toThrow("Expected 1 Harbor trials");
});

test("a missing Harbor executable is reported without blocking planning", () => {
  const options = { ...setup(), harborBin: "/missing/reins/harbor" };
  expect(runHarborAb(options).harbor_available).toBe(false);
  expect(() => runHarborAb({ ...options, execute: true })).toThrow("uv tool install harbor");
});

test("tracked secrets are excluded and untracked private files stay local in Git repositories", () => {
  const root = repo();
  const git = (args: Array<string>) => spawnSync("git", args, { cwd: root }).status;
  expect(git(["init", "-q"])).toBe(0);
  put(root, "src/index.js", "before");
  put(root, "src/.env.local", "secret");
  put(root, "untracked.md", "notes");
  expect(git(["add", "-f", "src"])).toBe(0);
  put(root, "src/index.js", "after");
  const [task] = exportHarborTasks({ targetDir: root, cases: [docs] }).tasks;
  const unpacked = repo();
  expect(spawnSync("tar", ["-xzf", join(task.path, "environment/repo.tar.gz"), "-C", unpacked]).status).toBe(0);
  expect(readdirSync(unpacked)).toEqual(["src"]);
  expect(readdirSync(join(unpacked, "src"))).toEqual(["index.js"]);
  expect(read(unpacked, "src/index.js")).toBe("after");
});

test("job failures and missing rewards cannot promote a candidate", () => {
  const options = { ...setup(), execute: true };
  expect(() => runHarborAb({ ...options, runner: () => ({ status: 1, stderr: "failed" }) })).toThrow("Harbor job failed");
  expect(() => runHarborAb({ ...options, runner: (_, args) => {
    const job = join(args[args.indexOf("-o") + 1], args[args.indexOf("--job-name") + 1]);
    put(job, "reins-aa__trial/result.json", "{}");
    return { status: 0 };
  } })).toThrow("Missing or invalid Harbor trial reward");
});

test("extracts a lint case on demand and provides Node tooling alongside a Python manifest", () => {
  const root = repo();
  put(root, "pyproject.toml", '[project]\nname = "demo"\nversion = "1"\n');
  const shared = { project: "demo", session_id: "one", timestamp: "2026-01-01" };
  const report = exportHarborTasks({ targetDir: root, episodes: [{
    ...shared, harness: "codex", cwd: root, source_path: "private.jsonl", source_mtime_ms: 1, goal: "",
    read_efficiency: 1, total_reads: 0, redundant_reads: [], deceptive_completions: [], correction_spirals: 0,
    commands_run: [], files_touched: [], skills_invoked: [], rollback_events: [], timeline_turns: [],
    tool_count: 2, error_count: 1, corrections: [], retry_loops: [],
    recoveries: [{
      ...shared, harness: "codex", arc_id: "arc", failed_tool: "Bash", failed_input: secret, error_signature: "no-var",
      recovery_tool: "Shell", recovery_input: "npm run lint", recovery_outcome: "ok",
    }],
  }] });
  expect(report.tasks_exported).toBe(1);
  expect(report.tasks[0].kind).toBe("lint-fixture");
  const docker = read(report.tasks[0].path, "environment/Dockerfile");
  expect(docker).toContain("FROM python:");
  expect(docker).toContain("pip install");
  expect(docker).toContain("COPY --from=node:");
  expect(read(report.tasks[0].path, "instruction.md")).not.toContain(secret);
});
