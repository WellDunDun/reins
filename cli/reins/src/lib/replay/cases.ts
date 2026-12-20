import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Option, Schema } from "effect";
import { inspectRepoEnforcement } from "../enforcement/proof";
import { detectStaticDocDrift, rankCorrections, rankRecoveries } from "../traces/analyzer";
import { loadTraceCache } from "../traces/index-store";
import { matchesTargetRepo } from "../traces/parser";
import { analyzeOfflinePruning, deduplicateEpisodes, discoverInstalledRepoSkills } from "../traces/pruning";
import { scrubForExternalApi } from "../traces/scrub";
import { HARNESS_NAMES } from "../types";
import type { TraceEpisode } from "../types";

const RuleSchema = Schema.Literals(["no-explicit-any", "no-var", "no-console", "no-unused-vars"]);
type Rule = typeof RuleSchema.Type;
const FixtureSchema = Schema.Struct({
  filename: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]+\.[cm]?[jt]sx?$/)),
  content: Schema.NonEmptyString,
});

export const ReplayCaseSchema = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^case_[a-f0-9]+$/)),
  schema_version: Schema.Literal("1.0"),
  kind: Schema.Literals(["lint-fixture", "doc-drift-check", "recovery-regression", "skill-guard"]),
  source_harnesses: Schema.mutable(Schema.Array(Schema.Literals(HARNESS_NAMES))).check(Schema.isNonEmpty()),
  project: Schema.NonEmptyString,
  created_at: Schema.NonEmptyString,
  title: Schema.NonEmptyString,
  failure_signature: Schema.NonEmptyString,
  support_sessions: Schema.Finite.check(Schema.isInt(), Schema.isGreaterThan(0)),
  task: Schema.Struct({
    violating_fixture: Schema.optionalKey(FixtureSchema),
    compliant_fixture: Schema.optionalKey(FixtureSchema),
    rule_kind: Schema.optionalKey(RuleSchema),
    documented_command: Schema.optionalKey(Schema.NonEmptyString),
    working_fix: Schema.optionalKey(Schema.NonEmptyString),
    expected_recovery_pattern: Schema.optionalKey(Schema.NonEmptyString),
    guarded_skill: Schema.optionalKey(Schema.NonEmptyString),
    baseline_adverse_rate: Schema.optionalKey(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
  }),
  safe_offline_only: Schema.Literal(true),
}).check(Schema.makeFilter(({ kind, task }) => {
  switch (kind) {
    case "lint-fixture": return Boolean(task.rule_kind && task.violating_fixture && task.compliant_fixture);
    case "doc-drift-check": return Boolean(task.documented_command);
    case "skill-guard": return Boolean(task.guarded_skill);
    case "recovery-regression": return true;
  }
}));

export type ReplayCase = typeof ReplayCaseSchema.Type;
const decodeCase = Schema.decodeUnknownOption(ReplayCaseSchema);

// Also cover command-line credentials supplied as separate arguments.
function scrub(text: string): string {
  return scrubForExternalApi(text)
    .replaceAll(/(--?(?:[\w-]*-)?(?:api[-_]key|token|password|secret|credential|auth))(?:=|\s+)(?:"[^"]*"|'[^']*'|\S+)/gi, "$1=[REDACTED]")
    .replaceAll(/\b(?:akia[0-9a-z]{16}|aiza[0-9a-z_-]{35})\b/gi, "[REDACTED_KEY]");
}

// Decode before scrubbing so unrecognized keys cannot smuggle trace data into the file.
function checkedCase(value: unknown): ReplayCase {
  const decoded = decodeCase(value);
  if (Option.isSome(decoded)) {
    const clean: unknown = JSON.parse(JSON.stringify(decoded.value, (_, field: unknown) =>
      typeof field === "string" ? scrub(field) : field,
    ));
    const result = decodeCase(clean);
    if (Option.isSome(result)) {return result.value;}
  }
  throw new Error("Invalid or unsafe replay case");
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 24);
}

const fixtures: Record<Rule, [string, string]> = {
  "no-explicit-any": ["export const value: any = 1;", "export const value = 1;"],
  "no-var": ["export var value = 1;", "export const value = 1;"],
  "no-console": ["console.log(1);", "export const value = 1;"],
  "no-unused-vars": ["const unused = 1; export const value = 2;", "export const value = 2;"],
};

function lintTask(rule: Rule): ReplayCase["task"] {
  const [violating, compliant] = fixtures[rule];
  const filename = rule === "no-explicit-any" ? "fixture.ts" : "fixture.js";
  return {
    rule_kind: rule,
    violating_fixture: { filename, content: violating },
    compliant_fixture: { filename, content: compliant },
  };
}

function ruleFor(text: string): Rule | undefined {
  if (/\b(?:no-?explicit-?any|unexpected any|TS2322|TS7006)\b/i.test(text)) {return "no-explicit-any";}
  if (/\b(?:no-?var|unexpected var)\b/i.test(text)) {return "no-var";}
  if (/\b(?:no-?console|unexpected console statement)\b/i.test(text)) {return "no-console";}
  if (/\b(?:no-?unused-?vars|noUnusedVariables|TS6133)\b/i.test(text)) {return "no-unused-vars";}
  return undefined;
}

// Preserve recognizable diagnostics. Unstructured errors and patch bodies may
// contain arbitrary names or source, so compare their normalized fingerprints.
function signature(raw: string): string {
  const clean = scrub(raw);
  const code = clean.match(/\b(?:TS\d{4,5}|EACCES|EPERM|ENOENT|ECONNRESET|ETIMEDOUT)\b/i)?.[0];
  if (code) {return code.toUpperCase();}
  const rule = ruleFor(raw);
  if (rule) {return rule;}
  const normalized = clean.toLowerCase().replaceAll(/['"`]/g, "").replaceAll(/\b(?:\d+|[a-f0-9]{7,})\b/g, "#");
  const family = normalized.match(/cannot find module|command not found|permission denied|syntaxerror|typeerror|build failed|test failed/)?.[0];
  return `${family ?? "failure"} #${digest(normalized)}`;
}

function fixPattern(input: string): string {
  const clean = scrub(input);
  return /^(?:npm|pnpm|bun|yarn|cargo|make|go|uv|python3?|pytest|git)(?: [\w:.-]+){1,5}$/.test(clean)
    ? clean : `fix #${digest(clean)}`;
}

function docs(dir: string): Array<string> {
  return ["AGENTS.md", "README.md"].flatMap((name) => existsSync(join(dir, name)) ? [join(dir, name)] : []);
}

interface Evidence {
  sessions: Set<TraceEpisode>;
  fixes: Map<string, Set<TraceEpisode>>;
  repeated: boolean;
}

function observe(groups: Map<string, Evidence>, key: string, ep: TraceEpisode, fix?: string, repeated = false) {
  const group = groups.get(key) ?? { sessions: new Set<TraceEpisode>(), fixes: new Map<string, Set<TraceEpisode>>(), repeated: false };
  group.sessions.add(ep);
  group.repeated ||= repeated;
  if (fix) {
    const supporters = group.fixes.get(fix) ?? new Set<TraceEpisode>();
    supporters.add(ep);
    group.fixes.set(fix, supporters);
  }
  groups.set(key, group);
}

function preferredFix(group: Evidence): string | undefined {
  return [...group.fixes].sort(([a, x], [b, y]) => y.size - x.size || a.localeCompare(b))[0]?.[0];
}

function uses(ep: TraceEpisode, skill: string): boolean {
  return ep.skills_invoked.some((name) => scrub(name.toLowerCase()) === skill);
}

function projectId(ep: TraceEpisode): string {
  return `project_${digest(ep.project)}`;
}

function collectCases(episodes: Array<TraceEpisode>, targetDir?: string): Array<ReplayCase> {
  const cases: Array<ReplayCase> = [];
  const project = projectId(episodes[0]);
  function add(
    kind: ReplayCase["kind"], key: string, title: string, task: ReplayCase["task"], sessions: Iterable<TraceEpisode>,
  ) {
    const rows = [...sessions];
    const harnesses = new Set(rows.map((ep) => ep.harness));
    const first = rows.flatMap((ep) => {
      const time = Date.parse(ep.timestamp);
      return Number.isFinite(time) ? [time] : [];
    }).sort((a, b) => a - b)[0];
    cases.push(checkedCase({
      id: `case_${digest(JSON.stringify([project, kind, key]))}`,
      schema_version: "1.0", kind, project, title, task,
      created_at: new Date(first ?? 0).toISOString(),
      source_harnesses: HARNESS_NAMES.filter((h) => harnesses.has(h)),
      support_sessions: rows.length, failure_signature: key, safe_offline_only: true,
    }));
  }

  const failures = new Map<string, Evidence>();
  const rules = new Map<Rule, Set<TraceEpisode>>();
  for (const ep of episodes) {
    for (const event of [...ep.recoveries, ...ep.retry_loops]) {
      if (!event.error_signature.trim()) {continue;}
      const key = signature(event.error_signature);
      observe(failures, key, ep, "recovery_input" in event ? fixPattern(event.recovery_input) : undefined,
        "repeat_count" in event && event.repeat_count >= 2);
      const rule = ruleFor(event.error_signature);
      if (rule) {
        const sessions = rules.get(rule) ?? new Set<TraceEpisode>();
        sessions.add(ep);
        rules.set(rule, sessions);
      }
    }
  }
  for (const [rule, sessions] of rules) {
    add("lint-fixture", rule, `Enforce ${rule}`, lintTask(rule), sessions);
  }
  for (const [key, group] of failures) {
    if (group.sessions.size < 2 && !group.repeated) {continue;}
    const fix = preferredFix(group);
    add("recovery-regression", key, `Recover from ${key}`, fix ? { expected_recovery_pattern: fix } : {}, group.sessions);
  }

  if (targetDir) {
    const alerts = detectStaticDocDrift(docs(targetDir), rankRecoveries(episodes.flatMap((ep) => ep.recoveries)),
      rankCorrections(episodes.flatMap((ep) => ep.corrections)));
    // The analyzer returns one representative per alert. Recover all its supporting sessions.
    const drift = new Map<string, Evidence>();
    for (const command of new Set(alerts.map((alert) => alert.documented_command))) {
      const key = scrub(command);
      const lower = key.toLowerCase();
      const flags = lower.match(/--[a-z0-9][a-z0-9-]{6,}/g) ?? [];
      for (const ep of episodes) {
        for (const rec of ep.recoveries) {
          if (scrub(rec.failed_input).toLowerCase().includes(lower)) {observe(drift, key, ep, fixPattern(rec.recovery_input));}
        }
        for (const cor of ep.corrections) {
          const text = scrub(cor.user_correction).toLowerCase();
          if (text.includes(lower) || flags.some((flag) => text.includes(flag))) {
            observe(drift, key, ep, fixPattern(cor.agent_followup));
          }
        }
      }
    }
    for (const [key, group] of drift) {
      add("doc-drift-check", key, `Remove obsolete command ${key}`,
        { documented_command: key, working_fix: preferredFix(group) }, group.sessions);
    }
  }

  const pruning = analyzeOfflinePruning(episodes, targetDir ? discoverInstalledRepoSkills(targetDir) : []);
  for (const { skill, adverse_rate_with_skill } of pruning.skill_associations) {
    const name = scrub(skill);
    add("skill-guard", `adverse ${name}`, `Check adverse sessions for ${name}`,
      { guarded_skill: name, baseline_adverse_rate: adverse_rate_with_skill }, episodes.filter((ep) => uses(ep, name)));
  }
  for (const { skill } of pruning.unused_skills) {
    const name = scrub(skill);
    add("skill-guard", `unused ${name}`, `Check retirement of ${name}`, { guarded_skill: name }, episodes);
  }
  return cases;
}

export function extractReplayCases(
  episodes: ReadonlyArray<TraceEpisode>, options: { targetDir?: string; maxCases?: number } = {},
): Array<ReplayCase> {
  const projects = new Map<string, Array<TraceEpisode>>();
  for (const ep of deduplicateEpisodes([...episodes])) {
    const key = ep.project;
    const group = projects.get(key) ?? [];
    group.push(ep);
    projects.set(key, group);
  }
  const cases = [...projects.values()].flatMap((group) => collectCases(group, options.targetDir));
  return [...new Map(cases.map((entry) => [entry.id, entry])).values()]
    .sort((a, b) => b.support_sessions - a.support_sessions || a.id.localeCompare(b.id))
    .slice(0, Math.max(0, options.maxCases ?? cases.length));
}

// The caller supplies the cases directory (normally <targetDir>/.reins/cases).
// Replace one snapshot atomically so a smaller suite never leaves stale cases behind.
export function saveReplayCases(cases: ReadonlyArray<ReplayCase>, dir: string): void {
  const data = JSON.stringify(cases.map(checkedCase), null, 2);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, `.cases-${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, `${data}\n`, { flag: "wx", mode: 0o600 });
    renameSync(temp, join(dir, "cases.json"));
  } finally {
    rmSync(temp, { force: true });
  }
}

export function loadReplayCases(dir: string): Array<ReplayCase> {
  const path = join(dir, "cases.json");
  if (!existsSync(path)) {return [];}
  const data: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!Array.isArray(data)) {throw new Error("Invalid replay suite");}
  return data.map(checkedCase);
}

export interface ReplayCaseResult {
  id: string;
  kind: ReplayCase["kind"];
  title: string;
  status: "passed" | "failed" | "skipped";
  reason: string;
}

export interface ReplayReport {
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  pass_rate: number;
  results: Array<ReplayCaseResult>;
}

export interface ReplayDiff {
  improved: number;
  regressed: number;
  unchanged: number;
  net_delta: number;
  verdict: "promote" | "reject" | "neutral";
}

interface ReplayOptions {
  targetDir: string;
  episodes?: ReadonlyArray<TraceEpisode>;
  allProjects?: boolean;
  linterConfigOverride?: string;
  cachePath?: string;
}

type Outcome = Pick<ReplayCaseResult, "status" | "reason">;
const biomeNames: Record<Rule, string> = {
  "no-console": "noConsole", "no-var": "noVar", "no-explicit-any": "noExplicitAny", "no-unused-vars": "noUnusedVariables",
};

function replayLint(task: ReplayCase["task"], options: ReplayOptions): Outcome {
  const { violating_fixture, compliant_fixture, rule_kind } = task;
  if (!violating_fixture || !compliant_fixture || !rule_kind) {throw new Error("Missing lint fixture");}
  const root = resolve(options.targetDir);
  const eligible = inspectRepoEnforcement(root).sources.filter((s) =>
    s.enforcer === "oxlint" || s.enforcer === "biome" || s.enforcer === "eslint");
  const source = options.linterConfigOverride
    ? eligible[0]
    : (eligible.find((s) => s.rules.has(rule_kind) && !s.dynamic) ??
      eligible.find((s) => s.rules.has(rule_kind)) ??
      eligible[0]);
  if (!source) {return { status: "skipped", reason: "No supported linter configuration" };}
  if (source.dynamic && !options.linterConfigOverride) {
    return { status: "skipped", reason: "Dynamic linter configuration requires explicit selection" };
  }
  const tool = source.enforcer;
  const config = resolve(root, options.linterConfigOverride ?? source.path);
  if (!existsSync(config)) {return { status: "failed", reason: "Missing linter configuration" };}
  const effectTsgoBin = join(root, "node_modules", ".bin", "effect-tsgo");
  const useEffectTsgo =
    tool === "oxlint" &&
    !options.linterConfigOverride &&
    Boolean(source.needsEffectTsgo) &&
    existsSync(effectTsgoBin);
  const binary = useEffectTsgo ? effectTsgoBin : join(root, "node_modules", ".bin", tool);
  const args = useEffectTsgo
    ? ["oxlint", "--config", config]
    : tool === "biome"
      ? ["lint", `--config-path=${config}`]
      : ["--config", config];
  // Flat ESLint configurations only apply to files inside the project.
  const dir = mkdtempSync(join(tool === "eslint" ? root : tmpdir(), "reins-replay-"));
  try {
    function lint(fixture: typeof FixtureSchema.Type) {
      const path = join(dir, fixture.filename);
      writeFileSync(path, fixture.content, { mode: 0o600 });
      return spawnSync(existsSync(binary) ? binary : tool, [...args, path], {
        cwd: root, shell: false, timeout: 15_000, killSignal: "SIGKILL", encoding: "utf8",
        env: { ...process.env, NO_COLOR: "1", ESLINT_USE_FLAT_CONFIG: source?.path.startsWith(".eslintrc") ? "false" : "true" },
      });
    }
    const bad = lint(violating_fixture);
    const good = lint(compliant_fixture);
    if (bad.error || good.error || bad.status === null || good.status === null) {
      return { status: "skipped", reason: `${tool} unavailable or interrupted` };
    }
    if (good.status !== 0) {return { status: "failed", reason: `${tool} rejected the compliant fixture` };}
    const diagnostics = `${bad.stdout} ${bad.stderr}`;
    const caught = bad.status !== 0 && diagnostics.includes(tool === "biome" ? biomeNames[rule_kind] : rule_kind);
    return caught
      ? { status: "passed", reason: `${tool} enforced ${rule_kind}` }
      : { status: "failed", reason: `${tool} did not enforce ${rule_kind}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function replayDocs(command: string, targetDir: string): Outcome {
  for (const file of docs(targetDir)) {
    const lines = readFileSync(file, "utf8").split("\n");
    for (const line of lines) {
      const chunks = line.split("`");
      if (chunks.some((chunk) => {
        const text = scrub(chunk);
        for (let index = text.indexOf(command); index >= 0; index = text.indexOf(command, index + 1)) {
          if (!/[\w:.-]/.test(text[index - 1] ?? "") && !/[\w:.-]/.test(text[index + command.length] ?? "")) {
            return true;
          }
        }
        return false;
      })) {
        return { status: "failed", reason: "Obsolete command is still documented" };
      }
    }
  }
  return { status: "passed", reason: "Obsolete command removed" };
}

// Index each session once. A fix in another session (including one from the
// historical cache) cannot hide a fresh unresolved recurrence.
function recoveryEvidence(episodes: Array<TraceEpisode>) {
  const index = new Map<string, Evidence>();
  for (const ep of episodes) {
    for (const rec of ep.recoveries) {
      observe(index, signature(rec.error_signature), ep, fixPattern(rec.recovery_input));
    }
    for (const loop of ep.retry_loops) {observe(index, signature(loop.error_signature), ep);}
    for (const turn of ep.timeline_turns) {
      if (turn.kind === "tool_fail") {observe(index, signature(turn.text.split(" -> FAIL: ").pop() ?? ""), ep);}
    }
  }
  return index;
}

function replayRecovery(entry: ReplayCase, recent: Map<string, Evidence>, hasSessions: boolean,
  recall: () => Map<string, Evidence>): Outcome {
  const key = entry.failure_signature;
  const expected = entry.task.expected_recovery_pattern;
  function matchCount(group: Evidence) {
    if (expected) {return group.fixes.get(expected)?.size ?? 0;}
    return new Set([...group.fixes.values()].flatMap((sessions) => [...sessions])).size;
  }
  const failures = recent.get(key);
  if (failures) {
    return matchCount(failures) === failures.sessions.size
      ? { status: "passed", reason: "Expected recovery observed" }
      : { status: "failed", reason: "Recurrence without the expected recovery" };
  }
  const cached = recall().get(key);
  if (cached && matchCount(cached)) {return { status: "passed", reason: "Matching recovery available in local recall" };}
  return hasSessions
    ? { status: "passed", reason: "No recurrence in recent sessions" }
    : { status: "skipped", reason: "No sessions or matching recall evidence" };
}

function replaySkill(task: ReplayCase["task"], recent: Array<TraceEpisode>, installed: Set<string>): Outcome {
  const skill = task.guarded_skill ?? "";
  const exposed = recent.filter((ep) => uses(ep, skill));
  if (!exposed.length && !installed.has(skill)) {return { status: "passed", reason: "Skill removed" };}
  if (!exposed.length) {
    return task.baseline_adverse_rate === undefined
      ? { status: "failed", reason: "Unused skill remains installed" }
      : { status: "skipped", reason: "No recent sessions invoking the skill" };
  }
  const adverse = exposed.filter((ep) => ep.retry_loops.length > 0 || ep.rollback_events.length > 0).length;
  return adverse === 0 || Math.round(1000 * adverse / exposed.length) / 1000 < (task.baseline_adverse_rate ?? 0)
    ? { status: "passed", reason: "Skill in use with fewer adverse sessions" }
    : { status: "failed", reason: "Adverse sessions persist" };
}

export function runReplaySuite(cases: ReadonlyArray<ReplayCase>, options: ReplayOptions): ReplayReport {
  // Keep cross-project comparisons within the same anonymous project as the source case.
  function groupEpisodes(rows: Array<TraceEpisode>) {
    const groups = new Map<string, Array<TraceEpisode>>();
    for (const ep of deduplicateEpisodes(rows)) {
      const key = options.allProjects ? projectId(ep) : "";
      const group = groups.get(key) ?? [];
      group.push(ep);
      groups.set(key, group);
    }
    return groups;
  }
  const groups = groupEpisodes([...(options.episodes ?? [])]);
  const evidence = new Map<string, Map<string, Evidence>>();
  const cached = new Map<string, Map<string, Evidence>>();
  let cacheGroups: ReturnType<typeof groupEpisodes> | undefined;
  function recall(key: string) {
    cacheGroups ??= groupEpisodes(Object.values(loadTraceCache(options.cachePath).episodes)
      .filter((ep) => options.allProjects || matchesTargetRepo(ep, options.targetDir)));
    const data = cached.get(key) ?? recoveryEvidence(cacheGroups.get(key) ?? []);
    cached.set(key, data);
    return data;
  }
  let installed: Set<string> | undefined;
  function evaluate(entry: ReplayCase): Outcome {
    const key = options.allProjects ? entry.project : "";
    const recent = groups.get(key) ?? [];
    switch (entry.kind) {
      case "lint-fixture": return replayLint(entry.task, options);
      case "doc-drift-check": return replayDocs(entry.task.documented_command ?? "", options.targetDir);
      case "recovery-regression": {
        const data = evidence.get(key) ?? recoveryEvidence(recent);
        evidence.set(key, data);
        return replayRecovery(entry, data, recent.length > 0, () => recall(key));
      }
      case "skill-guard": {
        if (options.allProjects && !recent.some((ep) => uses(ep, entry.task.guarded_skill ?? ""))) {
          return { status: "skipped", reason: "No matching skill exposure in this project" };
        }
        installed ??= new Set(discoverInstalledRepoSkills(options.targetDir).map((s) => scrub(s.name)));
        return replaySkill(entry.task, recent, installed);
      }
    }
  }
  const results = cases.map((value) => {
    const entry = checkedCase(value);
    return { id: entry.id, kind: entry.kind, title: entry.title, ...evaluate(entry) };
  });
  const passed = results.filter((r) => r.status === "passed").length;
  const failed = results.filter((r) => r.status === "failed").length;
  const total = results.length;
  return { total, passed, failed, skipped: total - passed - failed, pass_rate: passed / Math.max(1, passed + failed), results };
}

export function diffReplayResults(baseline: ReplayReport, candidate: ReplayReport): ReplayDiff {
  const before = new Map(baseline.results.map((result) => [result.id, result.status]));
  let improved = 0;
  let regressed = 0;
  let unchanged = 0;
  for (const { id, status } of candidate.results) {
    const previous = before.get(id);
    if (previous === "failed" && status === "passed") {improved++;}
    else if (previous === "passed" && (status === "failed" || status === "skipped")) {regressed++;}
    else if (previous === status) {unchanged++;}
  }
  return {
    improved, regressed, unchanged, net_delta: improved - regressed,
    verdict: regressed > 0 ? "reject" : improved > 0 ? "promote" : "neutral",
  };
}
