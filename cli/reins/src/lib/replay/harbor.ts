import { spawnSync } from "node:child_process";
import {
  accessSync, chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { basename, delimiter, join, relative, resolve, sep } from "node:path";
import { Schema } from "effect";
import { isContainedInRoot } from "../checks/instructions";
import { inspectRepoEnforcement } from "../enforcement/proof";
import { asRecord, parseJsonRecord } from "../schemas";
import { loadTraceCache, syncTraceIndex } from "../traces/index-store";
import { matchesTargetRepo, redactText } from "../traces/parser";
import { scrubForExternalApi } from "../traces/scrub";
import type { HarnessName, TraceEpisode } from "../types";
import { extractReplayCases, loadReplayCases, ReplayCaseSchema } from "./cases";
import type { ReplayCase } from "./cases";

export interface HarborExportOptions {
  targetDir: string;
  outDir?: string;
  casesDir?: string;
  cases?: ReadonlyArray<ReplayCase>;
  episodes?: ReadonlyArray<TraceEpisode>;
  traceDir?: string;
  harness?: "auto" | HarnessName;
  limit?: number;
  cachePath?: string;
  maxCases?: number;
  includeSnapshot?: boolean;
}

export interface HarborExportResult {
  command: "replay";
  action: "export-harbor";
  schema_version: "1.0";
  out_dir: string;
  tasks_exported: number;
  tasks: Array<{ id: string; slug: string; kind: ReplayCase["kind"]; path: string; has_oracle: boolean }>;
  skipped_cases?: Array<{ id: string; kind: ReplayCase["kind"]; reason: string }>;
}

function directory(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  return path;
}

function write(path: string, text: string, script = false): void {
  writeFileSync(path, text, { mode: 0o600, flag: "wx" });
  if (script) {chmodSync(path, 0o755);}
}

// Scrub each untrusted field before interpolation. Scrubbing a rendered script
// would collapse its newlines and rewrite fixed container paths such as /app.
function clean(value: string): string {
  return scrubForExternalApi(redactText(value))
    .replaceAll(/(--?(?:[\w-]*-)?(?:api[-_]key|token|password|secret|credential|auth))(?:=|\s+)(?:"[^"]*"|'[^']*'|\S+)/gi, "$1=[REDACTED]");
}

function quote(value: string): string {
  return "'" + value.replaceAll("'", String.raw`'\''`) + "'";
}

const excluded = /^(?:\.env.*|.*\.(?:pem|key)|\.reins|\.git|node_modules|dist|\.DS_Store|\.npmrc|\.netrc|\.venv|\.ssh|id_rsa|id_ed25519)$/i;

function sensitive(value: string): boolean {
  return redactText(value, false) !== value ||
    /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|\b(?:AKIA[0-9A-Z]{16}|AIza[\w-]{35})|(?:api[_-]?key|password|secret|token)["']?\s*[:=]\s*(?:["'][^"'\n]{6,}["']|[\w./+-]{8,})|--(?:api[-_]key|token|password|secret)\s+\S+/i.test(value);
}

// Never dereference links or copy devices. An overlay must be exact, so fail
// closed on anything that would have been silently omitted from a snapshot.
function copyTree(source: string, dest: string, mode: "snapshot" | "overlay" | "task",
  skip?: string, tracked?: Set<string>): void {
  if (source === skip || (tracked && !tracked.has(source))) {return;}
  const info = lstatSync(source);
  const name = basename(source);
  if ((!info.isDirectory() && !info.isFile()) || (mode !== "task" && (excluded.test(name) || sensitive(name)))) {
    if (mode === "snapshot") {return;}
    throw new Error("Unsafe Harbor input path or symbolic link");
  }
  if (info.isDirectory()) {
    directory(dest);
    for (const child of readdirSync(source).sort()) {
      copyTree(join(source, child), join(dest, child), mode, skip, tracked);
    }
    return;
  }
  if (mode !== "task" && sensitive(readFileSync(source, "utf8"))) {
    if (mode === "snapshot") {return;}
    throw new Error("Harbor overlay contains credentials");
  }
  copyFileSync(source, dest, constants.COPYFILE_EXCL);
  chmodSync(dest, info.mode & 0o111 ? 0o755 : 0o600);
}

// Use the index only as a path allowlist. Tracked edits come from the working
// tree, and even tracked secrets and links still go through the same filter.
function trackedPaths(root: string): Set<string> | undefined {
  const git = spawnSync("git", ["-c", "core.fsmonitor=false", "ls-files", "--cached", "-z"], {
    cwd: root, env: { PATH: process.env.PATH, LC_ALL: "C" }, encoding: "utf8", shell: false, maxBuffer: 32 * 1024 * 1024,
  });
  if (git.error && git.error.message.includes("ENOENT")) {return undefined;}
  if (git.status !== 0) {
    if (git.stderr?.includes("not a git repository")) {return undefined;}
    throw new Error("Could not enumerate tracked Harbor snapshot files");
  }
  const paths = new Set<string>();
  for (const path of git.stdout.split("\0")) {
    if (!path) {continue;}
    let current = root;
    for (const part of path.split("/")) {
      current = join(current, part);
      paths.add(current);
    }
  }
  return paths;
}

function snapshot(root: string, stage: string, out: string): string {
  const tracked = trackedPaths(root);
  const files = directory(join(stage, "files"));
  for (const name of readdirSync(root).sort()) {
    copyTree(join(root, name), join(files, name), "snapshot", out, tracked);
  }
  const archive = join(stage, "repo.tar.gz");
  const tar = spawnSync("tar", ["-czf", archive, "-C", files, "."], {
    shell: false, env: { PATH: process.env.PATH, COPYFILE_DISABLE: "1" },
  });
  if (tar.status !== 0) {throw new Error("Could not create private Harbor snapshot");}
  chmodSync(archive, 0o600);
  return files;
}

interface Project {
  docker: string;
  check?: string;
  sources: ReturnType<typeof inspectRepoEnforcement>["sources"];
}

function project(files: string | undefined, needsNode: boolean): Project {
  const has = (name: string) => files && existsSync(join(files, name));
  const pkg = files && has("package.json") ? parseJsonRecord(readFileSync(join(files, "package.json"), "utf8")) : undefined;
  const scripts = asRecord(pkg?.scripts);
  const check = ["test", "typecheck"].find((name) => typeof scripts?.[name] === "string");
  const bun = has("bun.lock") || has("bun.lockb") || String(pkg?.packageManager).startsWith("bun@");
  const python = !pkg && has("pyproject.toml");
  const layers = [python ? "FROM python:3.12-slim" : "FROM node:22-trixie-slim", "WORKDIR /app"];
  if (python && needsNode) {
    layers.push(
      "COPY --from=node:22-trixie-slim /usr/local/bin/node /usr/local/bin/node",
      "COPY --from=node:22-trixie-slim /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm",
      "RUN ln -s /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm",
    );
  }
  if (bun) {layers.push("COPY --from=oven/bun:1.3.14 /usr/local/bin/bun /usr/local/bin/bun");}
  if (files) {
    layers.push("COPY repo.tar.gz /tmp/repo.tar.gz", "RUN tar -xzf /tmp/repo.tar.gz -C /app && rm /tmp/repo.tar.gz");
    if (pkg) {
      layers.push(bun ? "RUN bun install --ignore-scripts" :
        `RUN npm ${has("package-lock.json") ? "ci" : "install"} --ignore-scripts --no-audit --no-fund`);
    } else if (python) {layers.push("RUN pip install --no-cache-dir .");}
  }
  return {
    docker: layers.join("\n") + "\n",
    check: check ? `${bun ? "bun" : "npm"} run ${check}` : undefined,
    sources: files ? inspectRepoEnforcement(files).sources : [],
  };
}

interface Plan {
  instruction: string;
  artifacts: string;
  verify: string;
  solve?: string;
  layers?: string;
}

function lintPlan(task: ReplayCase["task"], repo: Project, env: string): Plan {
  const { rule_kind: rule, violating_fixture: bad, compliant_fixture: good } = task;
  if (!rule || !bad || !good) {throw new Error("Missing lint fixture");}
  const sources = repo.sources.filter((s) => ["oxlint", "eslint", "biome"].includes(s.enforcer));
  const source = sources.find((s) => s.rules.has(rule)) ?? sources[0];
  const biome = { "no-var": "noVar", "no-console": "noConsole", "no-explicit-any": "noExplicitAny", "no-unused-vars": "noUnusedVariables" };
  const diagnostic = source?.enforcer === "biome" ? biome[rule] : rule;
  const tool = source?.enforcer === "biome" ? "biome lint --error-on-warnings" :
    source?.enforcer === "eslint" ? "eslint --max-warnings 0" :
    source?.needsEffectTsgo ? "effect-tsgo oxlint --deny-warnings" : "oxlint --deny-warnings";
  const extension = bad.filename.split(".").at(-1);
  const probe = `reins-probe.${extension}`;
  const violation = clean(bad.content);
  const compliant = clean(good.content);
  write(join(env, probe), violation + "\n");
  let layers = "";
  if (!source) {
    const key = rule === "no-explicit-any" ? "typescript/no-explicit-any" : rule;
    write(join(env, ".oxlintrc.json"), JSON.stringify({ rules: { [key]: "error" } }));
    layers = "RUN npm install --no-save --ignore-scripts --no-audit --no-fund oxlint@1.98.0\nCOPY .oxlintrc.json ./\n";
  }
  return {
    instruction: `Fix ${probe} so it passes ${rule}. Keep the linter enabled and the file nonempty.`,
    artifacts: `["/app/${probe}"]`,
    layers: layers + `COPY ${probe} ./\n`,
    solve: `printf '%s\\n' ${quote(compliant)} > ${probe}`,
    verify: `export PATH="/app/node_modules/.bin:$PATH" NO_COLOR=1
export ESLINT_USE_FLAT_CONFIG=${source?.path.startsWith(".eslintrc") ? "false" : "true"}
test -s ${probe}
${tool} ${probe}
printf '%s\\n' ${quote(violation)} > ${probe}
if ${tool} ${probe} > /tmp/lint.log 2>&1; then exit 1; fi
grep -Fq -- ${quote(diagnostic)} /tmp/lint.log
printf '%s\\n' ${quote(compliant)} > ${probe}
${tool} ${probe}`,
  };
}

// Treat both commands as literal data, including quotes, dollar signs and
// backslashes. A longer replacement may itself contain the obsolete command.
function docPlan(task: ReplayCase["task"]): Plan {
  const old = clean(task.documented_command ?? "");
  const fix = clean(task.working_fix ?? "");
  if (!old) {throw new Error("Missing documented command");}
  const replacement = /^fix #[a-f0-9]+$/.test(fix) ? "" : fix;
  const vars = `export OLD=${quote(old)} FIX=${quote(replacement)}`;
  const rewrite = `awk 'BEGIN { old=ENVIRON["OLD"]; fix=ENVIRON["FIX"] }
    {
      rest=$0; line=""
      while ((i=index(rest,old)) > 0) {
        line=line substr(rest,1,i-1) fix
        rest=substr(rest,i+length(old))
      }
      print line rest
    }' "$file"`;
  return {
    instruction: `Remove the obsolete command "${old}" from AGENTS.md and README.md.` +
      (replacement ? ` Document "${replacement}" instead.` : ""),
    artifacts: '["/app/AGENTS.md", "/app/README.md"]',
    solve: `${vars}
for file in AGENTS.md README.md; do
  if test -f "$file"; then
    ${rewrite} > "$file.tmp"
    mv "$file.tmp" "$file"
  fi
done`,
    verify: `${vars}
set --
for file in AGENTS.md README.md; do
  if test -f "$file"; then set -- "$@" "$file"; fi
done
test "$#" -gt 0
awk 'BEGIN { old=ENVIRON["OLD"]; fix=ENVIRON["FIX"]; found=(fix=="") }
  {
    rest=$0
    while (fix!="" && (i=index(rest,fix)) > 0) {
      found=1
      if (index(substr(rest,1,i-1),old)) exit 1
      rest=substr(rest,i+length(fix))
    }
    if (index(rest,old)) exit 1
  }
  END { if (!found) exit 1 }' "$@"`,
  };
}

function taskPlan(entry: ReplayCase, repo: Project, env: string): Plan {
  switch (entry.kind) {
    case "lint-fixture": return lintPlan(entry.task, repo, env);
    case "doc-drift-check": return docPlan(entry.task);
    case "recovery-regression": return {
      instruction: repo.check ? `Resolve the regression and make ${repo.check} pass.` : "Restore a passing npm test script.",
      artifacts: '["/app"]',
      verify: repo.check ?? "npm run test",
      solve: repo.check,
    };
    case "skill-guard": {
      const skill = clean(entry.task.guarded_skill ?? "");
      if (!/^[\w-][\w.-]*$/.test(skill)) {throw new Error("Unsafe skill name");}
      const loop = `for file in .*/skills/*/SKILL.md .pi/agent/skills/*/SKILL.md skills/*/SKILL.md skill/*/SKILL.md; do
  test -f "$file" || continue
  if test "$(basename "$(dirname "$file")" | tr '[:upper:]' '[:lower:]')" = ${quote(skill.toLowerCase())}; then`;
      return {
        instruction: `Retire the installed ${skill} skill by removing its SKILL.md from the repository.`,
        artifacts: '[{ source = "/app", exclude = ["node_modules"] }]',
        verify: `${loop} exit 1; fi\ndone`,
        solve: `${loop} rm -- "$file"; fi\ndone`,
      };
    }
  }
}

function taskConfig(entry: ReplayCase, plan: Plan): string {
  return `schema_version = "1.4"
artifacts = ${plan.artifacts}

[metadata]
reins_id = "${entry.id}"
kind = "${entry.kind}"

[verifier]
timeout_sec = 600
environment_mode = "separate"
collect = []

[verifier.env]

[agent]
timeout_sec = 900

[environment]
network_mode = "public"
build_timeout_sec = 900
os = "linux"
mcp_servers = []

[environment.env]

[solution.env]
`;
}

function suite(options: HarborExportOptions, root: string): ReadonlyArray<ReplayCase> {
  if (options.cases) {return options.cases;}
  const saved = loadReplayCases(resolve(root, options.casesDir ?? ".reins/cases"));
  if (saved.length) {return saved;}
  let allEpisodes: ReadonlyArray<TraceEpisode>;
  if (options.episodes) {
    allEpisodes = options.episodes;
  } else if (options.traceDir) {
    allEpisodes = syncTraceIndex({
      sourceDir: options.traceDir,
      cachePath: options.cachePath,
      harness: options.harness,
      limit: options.limit ?? 200,
      persist: false,
    }).episodes;
  } else {
    const cached = Object.values(loadTraceCache(options.cachePath).episodes);
    allEpisodes = cached.length
      ? cached
      : syncTraceIndex({
        cachePath: options.cachePath,
        harness: options.harness,
        limit: options.limit ?? 200,
        persist: false,
      }).episodes;
  }
  const episodes = allEpisodes.filter((ep) => matchesTargetRepo(ep, root));
  return extractReplayCases(episodes, { targetDir: root });
}

function privateDir(root: string, path: string): string {
  const dir = resolve(root, path);
  if (!isContainedInRoot(root, dir) || dir === root) {throw new Error("Expected a private directory inside the repository");}
  let current = root;
  for (const part of relative(root, dir).split(sep)) {
    current = join(current, part);
    if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) {throw new Error("Unsafe symbolic link in Harbor path");}
  }
  return directory(dir);
}

export function exportHarborTasks(options: HarborExportOptions): HarborExportResult {
  const root = resolve(options.targetDir);
  const validate = Schema.decodeSync(ReplayCaseSchema);
  const includeSnapshot = options.includeSnapshot !== false;
  const skipped: Array<{ id: string; kind: ReplayCase["kind"]; reason: string }> = [];
  const allCases = suite(options, root).map((entry) => validate(entry));
  const eligible = includeSnapshot
    ? allCases
    : allCases.filter((entry) => {
      if (entry.kind === "lint-fixture") {return true;}
      skipped.push({
        id: entry.id,
        kind: entry.kind,
        reason: "Requires repository snapshot (rerun without --no-snapshot)",
      });
      return false;
    });
  const cases = eligible.slice(0, options.maxCases);
  const out = privateDir(root, options.outDir ?? ".reins/harbor-tasks");
  chmodSync(out, 0o700);
  const stage = mkdtempSync(join(out, ".export-"));
  try {
    const files = cases.length && includeSnapshot ? snapshot(root, stage, out) : undefined;
    const repo = project(files, cases.some((entry) => entry.kind === "lint-fixture" || entry.kind === "recovery-regression"));
    const tasks = cases.map((entry) => {
      const slug = "reins-" + entry.id.slice(5, 31);
      const path = join(out, slug);
      const task = directory(join(stage, slug));
      const env = directory(join(task, "environment"));
      const plan = taskPlan(entry, repo, env);
      if (files) {copyFileSync(join(stage, "repo.tar.gz"), join(env, "repo.tar.gz"));}
      write(join(env, "Dockerfile"), repo.docker + (plan.layers ?? ""));
      write(join(task, "task.toml"), taskConfig(entry, plan));
      write(join(task, "instruction.md"), clean(entry.title) + "\n\n" + plan.instruction + "\n");
      write(join(directory(join(task, "tests")), "test.sh"), `#!/bin/sh
set -eu
mkdir -p /logs/verifier
reward=0
finish() {
  printf '%s\\n' "$reward" > /logs/verifier/reward.txt
  printf '{"reward":%s}\\n' "$reward" > /logs/verifier/reward.json
}
trap finish EXIT
cd /app
${plan.verify}
reward=1
`, true);
      write(join(directory(join(task, "solution")), "solve.sh"), `#!/bin/sh
set -eu
cd /app
${plan.solve ?? "exit 1"}
`, true);
      return { id: entry.id, slug, kind: entry.kind, path, has_oracle: Boolean(plan.solve) };
    });
    // Only retire directories previously generated by Reins.
    for (const name of readdirSync(out)) {
      if (!/^reins-[a-f0-9]+$/.test(name)) {continue;}
      const path = join(out, name);
      const config = join(path, "task.toml");
      if (lstatSync(path).isDirectory() && existsSync(config) && readFileSync(config, "utf8").includes('reins_id = "case_')) {
        rmSync(path, { recursive: true });
      }
    }
    for (const task of tasks) {renameSync(join(stage, task.slug), task.path);}
    return {
      command: "replay",
      action: "export-harbor",
      schema_version: "1.0",
      out_dir: out,
      tasks_exported: tasks.length,
      tasks,
      ...(skipped.length ? { skipped_cases: skipped } : null),
    };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

export interface HarborAbOptions {
  targetDir: string;
  tasksDir?: string;
  baselinePath: string;
  candidatePath: string;
  targetRelPath?: string;
  agent?: string;
  model?: string;
  env?: string;
  trials?: number;
  concurrency?: number;
  jobsDir?: string;
  execute?: boolean;
  harborBin?: string;
  runner?: (bin: string, args: Array<string>) => { status: number | null; stderr?: string; error?: Error };
}

interface TaskScore {
  task: string;
  baseline_rate: number;
  candidate_rate: number;
  delta: number;
  outcome: "improved" | "regressed" | "unchanged";
}

export interface HarborAbResult {
  command: "replay";
  action: "ab-harbor";
  schema_version: "1.0";
  dry_run: boolean;
  executed: boolean;
  harbor_available: boolean;
  workspace_dir: string;
  jobs_dir: string;
  baseline_command: Array<string>;
  candidate_command: Array<string>;
  baseline_pass_rate: number | null;
  candidate_pass_rate: number | null;
  pass_rate_delta: number | null;
  tasks: Array<TaskScore>;
  improved: number;
  regressed: number;
  unchanged: number;
  verdict: "promote" | "reject" | "inconclusive";
}

function available(bin: string): boolean {
  const paths = bin.includes("/") ? [bin] : (process.env.PATH ?? "").split(delimiter).map((p) => join(p, bin));
  return paths.some((file) => {
    try {
      accessSync(file, constants.X_OK);
      return statSync(file).isFile();
    } catch {return false;}
  });
}

function input(root: string, path: string): string {
  const file = resolve(root, path);
  if (file === root || !isContainedInRoot(root, file) || realpathSync(file) !== join(realpathSync(root), relative(root, file))) {
    throw new Error("Harbor paths must stay inside the repository without symbolic links");
  }
  return file;
}

function trialReward(path: string, result: ReturnType<typeof parseJsonRecord>): number {
  const verifier = asRecord(result?.verifier_result);
  const nested = asRecord(verifier?.rewards)?.reward;
  const json = join(path, "verifier", "reward.json");
  const txt = join(path, "verifier", "reward.txt");
  const value = nested ?? (existsSync(json) ? parseJsonRecord(readFileSync(json, "utf8"))?.reward :
    existsSync(txt) ? readFileSync(txt, "utf8").trim() : undefined);
  if (value === 0 || value === 1) {return value;}
  if (typeof value === "string" && /^[01](?:\.0+)?$/.test(value)) {return Number(value);}
  throw new Error("Missing or invalid Harbor trial reward");
}

function rates(job: string, slugs: Array<string>, trials: number): Map<string, number> {
  const results = new Map(slugs.map((slug) => [slug, { total: 0, passed: 0 }]));
  for (const dir of readdirSync(job, { withFileTypes: true })) {
    if (!dir.isDirectory()) {continue;}
    const path = join(job, dir.name);
    const file = join(path, "result.json");
    const result = existsSync(file) ? parseJsonRecord(readFileSync(file, "utf8")) : undefined;
    const name = typeof result?.task_name === "string" ? result.task_name : dir.name.split("__")[0];
    const stats = results.get(name);
    if (!stats) {continue;}
    stats.total++;
    stats.passed += trialReward(path, result);
  }
  return new Map([...results].map(([name, stats]) => {
    if (stats.total !== trials) {throw new Error(`Expected ${trials} Harbor trials for ${name}, found ${stats.total}`);}
    return [name, stats.passed / trials];
  }));
}

function score(report: HarborAbResult, before: Map<string, number>, after: Map<string, number>): void {
  let baseline = 0;
  let candidate = 0;
  for (const [task, baseline_rate] of before) {
    const candidate_rate = after.get(task);
    if (candidate_rate === undefined) {throw new Error("Missing candidate trial");}
    const delta = candidate_rate - baseline_rate;
    const outcome = delta > 0 ? "improved" : delta < 0 ? "regressed" : "unchanged";
    report[outcome]++;
    report.tasks.push({ task, baseline_rate, candidate_rate, delta, outcome });
    baseline += baseline_rate;
    candidate += candidate_rate;
  }
  report.baseline_pass_rate = baseline / before.size;
  report.candidate_pass_rate = candidate / before.size;
  report.pass_rate_delta = report.candidate_pass_rate - report.baseline_pass_rate;
  report.verdict = report.regressed ? "reject" : report.improved ? "promote" : "inconclusive";
}

export function runHarborAb(options: HarborAbOptions): HarborAbResult {
  const root = resolve(options.targetDir);
  const bin = options.harborBin ?? "harbor";
  const installed = available(bin);
  const execute = options.execute === true;
  const missing = "Harbor not found. Install it with uv tool install harbor";
  if (execute && !installed && !options.runner) {throw new Error(missing);}
  const trials = options.trials ?? 1;
  const concurrency = options.concurrency ?? 1;
  if (![trials, concurrency].every((n) => Number.isSafeInteger(n) && n > 0)) {throw new Error("Expected positive trial and concurrency counts");}
  const source = input(root, options.tasksDir ?? ".reins/harbor-tasks");
  const baseline = input(root, options.baselinePath);
  const candidate = input(root, options.candidatePath);
  const target = options.targetRelPath ?? basename(baseline);
  if (!target.split("/").every((name) => /^[\w.-]+$/.test(name) && name !== "." && name !== ".." && !excluded.test(name))) {
    throw new Error("Invalid Harbor overlay destination");
  }
  const folder = statSync(baseline).isDirectory();
  if (folder !== statSync(candidate).isDirectory()) {throw new Error("Both overlays must be files or both directories");}
  const slugs = readdirSync(source).filter((slug) => /^[\w-]+$/.test(slug) && existsSync(join(source, slug, "task.toml"))).sort();
  if (!slugs.length) {throw new Error("No Harbor tasks found. Export tasks first.");}
  const jobs = privateDir(root, options.jobsDir ?? ".reins/harbor-jobs");
  if ([source, baseline, candidate].some((path) => isContainedInRoot(path, jobs))) {throw new Error("Harbor workspace overlaps an input");}
  const workspace = mkdtempSync(join(jobs, "ab-"));
  function plan(side: string, overlay: string) {
    const tasks = directory(join(workspace, side));
    for (const slug of slugs) {
      const dest = join(tasks, slug);
      copyTree(join(source, slug), dest, "task");
      const env = join(dest, "environment");
      const docker = join(env, "Dockerfile");
      const base = readFileSync(docker, "utf8");
      const layerSource = join(env, "reins-overlay");
      if (existsSync(layerSource)) {throw new Error("Harbor task already contains an overlay");}
      copyTree(overlay, layerSource, "overlay");
      const layer = folder
        ? `RUN rm -rf '/app/${target}' && mkdir -p '/app/${target}'\nCOPY reins-overlay/ /app/${target}/`
        : `COPY reins-overlay /app/${target}`;
      writeFileSync(docker, `${base}${base.endsWith("\n") ? "" : "\n"}${layer}\n`);
    }
    const name = `${basename(workspace)}-${side}`;
    const command = [bin, "run", "-p", tasks, "-a", options.agent ?? "codex",
      ...(options.model ? ["-m", options.model] : []), "-e", options.env ?? "docker",
      "-o", jobs, "--job-name", name, "-k", String(trials), "-n", String(concurrency), "-q", ...(execute ? [] : ["--dry-run"])];
    return { command, job: join(jobs, name) };
  }
  let left;
  let right;
  try {
    left = plan("baseline", baseline);
    right = plan("candidate", candidate);
  } catch (error) {
    rmSync(workspace, { recursive: true, force: true });
    throw error;
  }
  const report: HarborAbResult = {
    command: "replay", action: "ab-harbor", schema_version: "1.0", dry_run: !execute, executed: execute,
    harbor_available: installed, workspace_dir: workspace, jobs_dir: jobs,
    baseline_command: left.command, candidate_command: right.command,
    baseline_pass_rate: null, candidate_pass_rate: null, pass_rate_delta: null, tasks: [],
    improved: 0, regressed: 0, unchanged: 0, verdict: "inconclusive",
  };
  if (!execute) {return report;}
  const run = options.runner ?? ((file: string, args: Array<string>) => spawnSync(file, args, {
    shell: false, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
  }));
  for (const { command } of [left, right]) {
    const result = run(bin, command.slice(1));
    if (result.error || result.status !== 0) {
      throw new Error(`Harbor job failed: ${clean(result.error?.message ?? result.stderr ?? "unknown error").slice(0, 500)}`);
    }
  }
  score(report, rates(left.job, slugs, trials), rates(right.job, slugs, trials));
  return report;
}
