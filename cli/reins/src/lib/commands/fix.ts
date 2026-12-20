import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync,
  rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { isContainedInRoot } from "../checks/instructions";
import { inspectRepoEnforcement, proveEnforcementRule } from "../enforcement/proof";
import type { EnforcementProofResult, ProofRuleKind, RepoEnforcementContext } from "../enforcement/proof";
import {
  activateIntervention, loadInterventions, proposeIntervention, recordInterventionProof, saveInterventions,
} from "../interventions/store";
import type { InterventionRecord } from "../interventions/store";
import { asRecord, parseJsonRecord } from "../schemas";
import type { JsonObject } from "../schemas";
import type { HarnessCheck } from "../types";
import { buildDoctorReport } from "./doctor";
import { collectTracesReport } from "./traces";

export type CommandRunner = (args: Array<string>, cwd: string) => {
  status: number | null;
  stdout?: string;
  stderr?: string;
};

export interface FixOptions {
  path: string;
  apply?: boolean;
  force?: boolean;
  trustConfig?: boolean;
  createPr?: boolean;
  branchName?: string;
  recordInterventions?: boolean;
  traces?: boolean;
  traceDir?: string;
  cachePath?: string;
  ledgerPath?: string;
  suppressionsPath?: string;
  gitRunner?: CommandRunner;
  ghRunner?: CommandRunner;
}

export interface Fix {
  kind: "claude-symlink" | "claude-hook" | "prose-to-lint";
  code: string;
  path: string;
  description: string;
  files_touched: Array<string>;
  rule_kind?: ProofRuleKind;
  proof?: EnforcementProofResult;
}

export interface FixReport {
  command: "fix";
  target: string;
  dry_run: boolean;
  planned_fixes: Array<Fix>;
  applied_fixes: Array<Fix>;
  skipped_fixes: Array<Fix & { reason: string }>;
  manual_suggestions: Array<{ code: string; path: string; reason: string; suggestion: string }>;
  interventions_recorded: number;
  pr_url?: string;
  pr_excluded_files?: Array<string>;
}

interface Plan {
  fix: Fix;
  apply: () => EnforcementProofResult | undefined;
}

interface Context {
  root: string;
  options: FixOptions;
  report: FixReport;
  plans: Array<Plan>;
}

// Check parents too. realpath of the leaf alone misses a new file below a
// symlink, and existsSync treats a dangling symlink like an absent file.
function local(root: string, name: string): string {
  const path = resolve(root, name);
  if (!isContainedInRoot(root, path)) {throw new Error(`Path outside repository: ${name}`);}
  let current = root;
  for (const part of relative(root, path).split(sep)) {
    current = join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) {break;}
    if (stat.isSymbolicLink() && (!existsSync(current) || !isContainedInRoot(root, realpathSync(current)))) {
      throw new Error(`Unsafe symlink in repository: ${name}`);
    }
  }
  return path;
}

function writable(root: string, name: string): string {
  const path = local(root, name);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if ((stat && !stat.isFile()) || (existsSync(dirname(path)) && realpathSync(dirname(path)) !== dirname(path))) {
    throw new Error(`Expected a regular file in the repository: ${name}`);
  }
  return path;
}

// Doctor's mechanical checks read these inputs directly, including package
// manifests discovered by following directories up to two levels deep.
function checkDoctorInputs(root: string): void {
  for (const name of [
    "Makefile", "pyproject.toml", ".reins/custom-checks.json", ".claude/settings.json",
    ".gemini/settings.json", ".cursor/hooks.json", "mcp.json", ".mcp.json", "opencode.json",
    ".opencode/opencode.json", ".claude/mcp.json", ".cursor/mcp.json", ".claude/rules",
    ".cursor/rules", ".opencode/rules", ".github/workflows",
  ]) {local(root, name);}
  const ignored = new Set(["node_modules", ".git", "dist", "build", ".next", ".expo"]);
  function scan(dir: string, depth: number): void {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (ignored.has(entry.name)) {continue;}
      const path = join(dir, entry.name);
      if (entry.isSymbolicLink() && (entry.name === "package.json" || dir === join(root, ".github/workflows") || depth < 2)) {
        local(root, path);
        if (depth < 2 && lstatSync(realpathSync(path)).isDirectory()) {scan(path, depth + 1);}
      } else if (entry.isDirectory() && depth < 2) {scan(path, depth + 1);}
    }
  }
  scan(root, 0);
}

function replaceText(root: string, name: string, text: string): void {
  const path = writable(root, name);
  mkdirSync(dirname(path), { recursive: true });
  const temp = local(root, path + "." + randomUUID() + ".tmp");
  try {
    writeFileSync(temp, text, { flag: "wx", mode: lstatSync(path, { throwIfNoEntry: false })?.mode ?? 0o644 });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

function json(value: unknown): string {
  return JSON.stringify(value, null, 2) + "\n";
}

function planAdapter(ctx: Context, code: string, directory: string): void {
  const { root, report } = ctx;
  const agents = join(directory, "AGENTS.md");
  const claude = join(directory, "CLAUDE.md");
  const migrate = code === "instructions.adapter-only";
  const drift = code === "instructions.adapter-drift";
  const fix: Fix = {
    kind: "claude-symlink", code, path: claude,
    description: migrate ? "Move Claude instructions to AGENTS.md and link CLAUDE.md" : "Link CLAUDE.md to AGENTS.md",
    files_touched: migrate ? [agents, claude] : [claude],
  };
  if (drift && ctx.options.force !== true) {
    report.skipped_fixes.push({ ...fix, reason: "CLAUDE.md diverges from AGENTS.md. Review it before using --force." });
    return;
  }
  const source = local(root, agents);
  const adapter = local(root, claude);
  if (migrate && (existsSync(source) || !lstatSync(adapter).isFile())) {
    report.skipped_fixes.push({ ...fix, reason: "Migration requires a regular CLAUDE.md and absent AGENTS.md." });
    return;
  }
  ctx.plans.push({ fix, apply() {
    if (migrate) {renameSync(adapter, source);}
    try {
      if (drift) {
        const temp = local(root, adapter + "." + randomUUID() + ".tmp");
        symlinkSync("AGENTS.md", temp);
        try {renameSync(temp, adapter);} finally {rmSync(temp, { force: true });}
      } else {
        symlinkSync("AGENTS.md", adapter);
      }
    } catch (error) {
      if (migrate) {renameSync(source, adapter);}
      throw error;
    }
    return undefined;
  } });
}

function checkCommand(root: string): string | undefined {
  const path = local(root, "package.json");
  if (!existsSync(path)) {return undefined;}
  const pkg = parseJsonRecord(readFileSync(path, "utf8"));
  const scripts = asRecord(pkg?.scripts);
  const script = ["typecheck", "lint", "test"].find((key) => {
    const value = scripts?.[key];
    return typeof value === "string" && value.trim() && !value.includes("no test specified");
  });
  if (!script) {return undefined;}
  const manager = typeof pkg?.packageManager === "string" && pkg.packageManager.match(/^(bun|pnpm|yarn|npm)@/)?.[1];
  const lock = ["bun.lock", "bun.lockb", "pnpm-lock.yaml", "yarn.lock"].find((file) => existsSync(local(root, file)));
  const runner = manager || lock?.split(/[.-]/)[0] || "npm";
  return `${runner} run ${script}`;
}

function planHook(ctx: Context): void {
  const { root, report } = ctx;
  const path = ".claude/settings.json";
  const command = checkCommand(root);
  const fix: Fix = {
    kind: "claude-hook", code: "mechanical.hooks-missing", path, files_touched: [path],
    description: `Run ${command ?? "a local check"} after Claude edits`,
  };
  const file = local(root, path);
  if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() ||
      (existsSync(dirname(file)) && realpathSync(dirname(file)) !== dirname(file))) {
    report.skipped_fixes.push({ ...fix, reason: "Review linked Claude settings manually" });
    return;
  }
  const settings = existsSync(file) ? parseJsonRecord(readFileSync(file, "utf8")) : {};
  const hooks = settings?.hooks === undefined ? {} : asRecord(settings.hooks);
  if (!settings || !hooks || settings.disableAllHooks === true || !command) {
    const reason = !settings || !hooks ? "Invalid JSON or hooks object in .claude/settings.json"
      : !command ? "No typecheck, lint or test script found" : "Claude hooks are explicitly disabled";
    report.skipped_fixes.push({ ...fix, reason });
    return;
  }
  const post = [{ matcher: "Edit|Write|MultiEdit", hooks: [{ type: "command", command }] }];
  ctx.plans.push({ fix, apply() {
    replaceText(root, path, json({ ...settings, hooks: { ...hooks, PostToolUse: post } }));
    return undefined;
  } });
}

// Doctor gives us a file and line number. Only replace a whole, standalone
// instruction that matches the scope of the proof fixture.
function standaloneRule(line: string): ProofRuleKind | undefined {
  const text = line.trim().toLowerCase().replace(/^(?:[-*+]|\d+[.)])\s+/, "")
    .replaceAll("`", "").replaceAll("**", "").replace(/[.!]$/, "").replaceAll(/\s+/g, " ");
  const ban = text.replace(/^(?:never|don't|do not|avoid|forbid|no) (?:use |leave |keep |declare )?/, "");
  if (text !== ban) {
    if (ban === "var") {return "no-var";}
    if (/^any(?: types?)?$/.test(ban)) {return "no-explicit-any";}
    if (/^console\.log(?:\(\))?$/.test(ban)) {return "no-console";}
    if (/^print\(\)$/.test(ban)) {return "no-console";}
    if (/^unused (?:vars?|variables?)$/.test(ban)) {return "no-unused-vars";}
    if (/^unused imports?$/.test(ban)) {return "no-unused-imports";}
    if (/^default exports?$/.test(ban)) {return "no-default-export";}
    if (/^(?:import|require) ['"][^'"]+['"]$/.test(ban)) {return "no-restricted-imports";}
  }
  if (/^(?:always|prefer) (?:use )?const over let$/.test(text)) {return "prefer-const";}
  if (/^prefer named exports?$/.test(text)) {return "no-default-export";}
  if (/^(?:sort imports? alphabetically|keep imports? sorted)$/.test(text)) {return "sort-imports";}
  return undefined;
}

const oxlint: Partial<Record<ProofRuleKind, string>> = {
  "no-explicit-any": "typescript/no-explicit-any", "no-console": "no-console", "no-var": "no-var",
  "prefer-const": "prefer-const", "no-unused-vars": "no-unused-vars", "sort-imports": "sort-imports",
  "no-default-export": "import/no-default-export",
};
const biome: Partial<Record<ProofRuleKind, string>> = {
  "no-explicit-any": "suspicious.noExplicitAny", "no-console": "suspicious.noConsole",
  "no-var": "suspicious.noVar", "prefer-const": "style.useConst", "no-unused-vars": "correctness.noUnusedVariables",
  "no-unused-imports": "correctness.noUnusedImports", "no-default-export": "style.noDefaultExport",
};

function patchedConfig(original: string, name: string, kind: ProofRuleKind): string | undefined {
  const config = parseJsonRecord(original);
  if (!config) {return undefined;}
  const key = name === ".oxlintrc.json" ? oxlint[kind] : biome[kind];
  if (!key) {return undefined;}
  if (name === "biome.json" && asRecord(config.linter)?.enabled === false) {return undefined;}
  const keys = (name === ".oxlintrc.json" ? "rules." : "linter.rules.") + key;
  const parts = keys.split(".");
  const parents = [];
  let node: JsonObject = config;
  for (const part of parts.slice(0, -1)) {
    const child = node[part] === undefined ? {} : asRecord(node[part]);
    if (!child) {return undefined;}
    parents.push({ node, part });
    node = child;
  }
  const rule = parts.at(-1);
  if (!rule || (node[rule] !== undefined && node[rule] !== "off" && node[rule] !== 0 && node[rule] !== "allow")) {
    return undefined;
  }
  let updated: JsonObject = { ...node, [rule]: "error" };
  for (const parent of parents.reverse()) {updated = { ...parent.node, [parent.part]: updated };}
  return json(updated);
}

interface ProseEdit {
  path: string;
  index: number;
  line: string;
  kind: ProofRuleKind;
  config?: string;
  syncedAdapter?: string;
}

function syncedRegularAdapter(root: string, path: string, content: string): string | undefined {
  if (path !== "AGENTS.md") {return undefined;}
  const adapter = "CLAUDE.md";
  const file = local(root, adapter);
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) {return undefined;}
  return readFileSync(file, "utf8") === content ? adapter : undefined;
}

function applyProse(ctx: Context, edit: ProseEdit): EnforcementProofResult {
  const { root } = ctx;
  const { config, path, index, line, kind, syncedAdapter } = edit;
  const before = readFileSync(writable(root, path), "utf8");
  const lines = before.split(/(?<=\n)/);
  if (lines[index]?.replace(/\n$/, "") !== line) {throw new Error(`Instruction changed since inspection: ${path}`);}
  if (syncedAdapter && (!lstatSync(writable(root, syncedAdapter), { throwIfNoEntry: false })?.isFile() ||
    readFileSync(writable(root, syncedAdapter), "utf8") !== before)) {
    throw new Error(`Synchronized adapter changed since inspection: ${syncedAdapter}`);
  }
  const original = config && readFileSync(writable(root, config), "utf8");
  let updated: string | undefined;
  let complete = false;
  try {
    if (config && original && !inspectRepoEnforcement(root).sources.some((s) => s.path === config && s.rules.has(kind))) {
      updated = patchedConfig(original, config, kind);
      if (!updated) {throw new Error(`Cannot safely edit ${config}`);}
      replaceText(root, config, updated);
    }
    const proof = proveEnforcementRule({ targetDir: root, ruleKind: kind, trustConfig: ctx.options.trustConfig });
    if (!proof.proven) {return proof;}
    if ((config && proof.config_path !== config) || (kind === "no-console" && /print\(/i.test(line) !== (proof.enforcer === "ruff"))) {
      return { ...proof, proven: false, diagnostic_excerpt: "Proof covers a different configuration or language" };
    }
    const provenSource = inspectRepoEnforcement(root).sources.find((s) => s.path === proof.config_path);
    if (provenSource?.scopedExemptions?.has(kind)) {
      return { ...proof, proven: false, diagnostic_excerpt: "Linter config has scoped overrides disabling this rule for some files" };
    }
    if (config && updated && readFileSync(writable(root, config), "utf8") !== updated) {
      throw new Error("Linter configuration changed during proof");
    }
    if (readFileSync(writable(root, path), "utf8") !== before) {throw new Error("Instructions changed during proof");}
    lines.splice(index, 1);
    const nextText = lines.join("");
    replaceText(root, path, nextText);
    if (syncedAdapter) {
      try {
        replaceText(root, syncedAdapter, nextText);
      } catch (error) {
        replaceText(root, path, before);
        throw error;
      }
    }
    complete = true;
    return proof;
  } finally {
    if (!complete && updated && config && original && readFileSync(writable(root, config), "utf8") === updated) {
      replaceText(root, config, original);
    }
  }
}

function planProse(ctx: Context, check: HarnessCheck, enforcement: RepoEnforcementContext): void {
  const { root, report } = ctx;
  const location = check.path ?? "";
  const match = location.match(/^(.+):(\d+)$/);
  if (!match) {return;}
  const [, path, number] = match;
  const index = Number(number) - 1;
  function review(reason: string): void {
    report.manual_suggestions.push({ code: check.code, path: location, reason, suggestion: check.fix });
  }
  if (path.split(sep).includes(".reins")) {return;}
  if (path !== "AGENTS.md" || !lstatSync(local(root, path)).isFile()) {
    review("Review nested, scoped, or adapter instructions manually");
    return;
  }
  const content = readFileSync(local(root, path), "utf8");
  const line = content.split("\n")[index] ?? "";
  const syncedAdapter = syncedRegularAdapter(root, path, content);
  const kind = standaloneRule(line);
  if (!kind) {
    review("No exact standalone rule with a matching proof fixture");
    return;
  }
  const duplicate = check.code === "prose.duplicate-enforced" || check.code === "prose.duplicate-lint";
  if (duplicate && enforcement.sources.some((s) => s.rules.has(kind) && s.scopedExemptions?.has(kind))) {
    review("Linter config has scoped overrides disabling this rule for some files — review manually");
    return;
  }
  let config: string | undefined;
  if (!duplicate) {
    const dynamic = enforcement.sources.some((s) => s.enforcer !== "hook" && /\.[cm]?[jt]s$/.test(s.path));
    if (!dynamic && !/print\(/i.test(line)) {
      config = enforcement.sources.map((s) => s.path).find((name) =>
        (name === ".oxlintrc.json" || name === "biome.json") &&
        lstatSync(local(root, name)).isFile() &&
        patchedConfig(readFileSync(local(root, name), "utf8"), name, kind) !== undefined);
    }
    if (!config) {
      review(dynamic ? "Edit the JS/TS linter configuration manually" : "No safe JSON configuration for this rule");
      return;
    }
  }
  if (kind === "no-restricted-imports") {
    const moduleName = line.match(/['"]([^'"]+)['"]\.?\s*$/)?.[1];
    const source = enforcement.sources.find((s) => s.rules.has(kind) && (!s.dynamic || ctx.options.trustConfig));
    if (!moduleName || moduleName !== source?.restrictedImport) {
      review("The proof must cover this exact restricted module");
      return;
    }
  }
  const filesTouched = [...(config ? [config] : []), path, ...(syncedAdapter ? [syncedAdapter] : [])];
  const fix: Fix = {
    kind: "prose-to-lint", rule_kind: kind, code: check.code, path: location,
    description: `${config ? "Enable and prove" : "Prove"} ${kind} before removing prose`,
    files_touched: filesTouched,
  };
  ctx.plans.push({ fix, apply: () => applyProse(ctx, { path, index, line, kind, config, syncedAdapter }) });
}

function traceSuggestions(ctx: Context, suppressionsPath: string): void {
  const { root, options } = ctx;
  const traceDir = options.traceDir ? resolve(root, options.traceDir) : undefined;
  const cachePath = options.cachePath ? resolve(root, options.cachePath) : undefined;
  const traces = collectTracesReport({
    path: root, traceDir, cachePath, persistCache: false, suppressionsPath, maxItems: Number.MAX_SAFE_INTEGER,
  });
  for (const skill of traces.unused_skills) {
    if (skill.reason === "trigger_gap" || skill.reason === "model_retired") {
      ctx.report.manual_suggestions.push({
        code: "traces.unused-skill", path: skill.path, reason: skill.reason,
        suggestion: skill.reason === "trigger_gap" ? "Review the skill's trigger description" : "Review usage before archiving this skill",
      });
    }
  }
}

function runner(tool: "git" | "gh"): CommandRunner {
  return (args, cwd) => spawnSync(tool, args, {
    cwd, shell: false, encoding: "utf8", env: { ...process.env, GIT_LITERAL_PATHSPECS: "1" },
  });
}

function run(command: CommandRunner, root: string, args: Array<string>): string {
  const result = command(args, root);
  if (result.status !== 0) {throw new Error(`${args[0]} failed: ${result.stderr?.trim() ?? "command unavailable"}`);}
  return result.stdout ?? "";
}

function cleanPublishableFiles(ctx: Context, git: CommandRunner): Set<string> {
  const adapterTargets = ctx.plans
    .filter(({ fix }) => fix.kind === "claude-symlink" && fix.code !== "instructions.adapter-only")
    .map(({ fix }) => join(dirname(fix.path), "AGENTS.md"));
  const dependencies = [
    ...inspectRepoEnforcement(ctx.root).sources.filter((s) => s.enforcer !== "hook").map((s) => s.path),
    ...adapterTargets,
  ];
  const touched = new Set(ctx.plans.flatMap(({ fix }) => fix.files_touched));
  const names = [...new Set([...touched, ...dependencies])]
    .filter((name) => !name.split(sep).includes(".reins"));
  if (!names.length) {return new Set();}
  const eligible = new Set(run(git, ctx.root, ["ls-files", "-z", "--", ...names]).split("\0").filter(Boolean));
  // Freshly created fix targets (e.g. a new CLAUDE.md symlink or .claude/settings.json hook)
  // did not exist before applyPlans and are safe to include in the fix PR.
  for (const name of touched) {
    if (!name.split(sep).includes(".reins") && !lstatSync(local(ctx.root, name), { throwIfNoEntry: false })) {
      eligible.add(name);
    }
  }
  for (const scope of [[], ["--cached"]]) {
    const dirty = run(git, ctx.root, ["diff", ...scope, "--name-only", "--relative", "-z", "--no-renames", "--", ...names]);
    for (const name of dirty.split("\0")) {eligible.delete(name);}
  }
  return eligible;
}

function createPr(ctx: Context, git: CommandRunner, tracked: Set<string>): void {
  const { report, options, root } = ctx;
  // Keep multi-file changes together. Never publish half of a migration or
  // remove instructions without also committing their replacement rule.
  // A single AGENTS.md can contain removals from several different rules.
  // Exclude the entire connected set of files if one dependency is dirty.
  let previousSize;
  do {
    previousSize = tracked.size;
    for (const fix of report.applied_fixes) {
      const adapterTarget = fix.kind === "claude-symlink" && fix.code !== "instructions.adapter-only"
        ? join(dirname(fix.path), "AGENTS.md")
        : undefined;
      if ((fix.proof?.config_path && !tracked.has(fix.proof.config_path)) ||
          (adapterTarget && !tracked.has(adapterTarget)) ||
          fix.files_touched.some((name) => !tracked.has(name))) {
        for (const name of fix.files_touched) {tracked.delete(name);}
      }
    }
  } while (tracked.size !== previousSize);
  const fixes = report.applied_fixes.filter((fix) => fix.files_touched.every((name) => tracked.has(name)));
  const names = [...new Set(fixes.flatMap((fix) => fix.files_touched))];
  const excluded = report.applied_fixes.flatMap((fix) => fix.files_touched).filter((name) => !names.includes(name));
  if (excluded.length) {report.pr_excluded_files = [...new Set(excluded)];}
  if (!names.length) {return;}
  const stamp = new Date().toISOString().slice(0, 19).replaceAll(/[-:]/g, "").replace("T", "-");
  const branch = options.branchName ?? `reins/fix-${stamp}`;
  const summary = [...new Set(fixes.map((fix) => fix.rule_kind ?? fix.kind))].join(", ");
  const title = `Apply Reins fixes: ${summary}`;
  const body = [
    "| Fix | Proof |", "| --- | --- |",
    ...fixes.map((fix) => `| ${fix.description} | ${fix.proof?.proven ? "Verified by " + fix.proof.enforcer : "Not applicable"} |`),
  ].join("\n");
  run(git, root, ["checkout", "-b", branch]);
  run(git, root, ["add", "--", ...names]);
  run(git, root, ["commit", "--only", "-m", title, "--", ...names]);
  run(git, root, ["push", "-u", "origin", branch]);
  report.pr_url = run(options.ghRunner ?? runner("gh"), root,
    ["pr", "create", "--head", branch, "--title", title, "--body", body]).trim();
}

function recordFix(fix: Fix, ledger: Array<InterventionRecord>, rollbackRef?: string): boolean {
  const target = { "claude-hook": "hook-or-script", "claude-symlink": "agents-md", "prose-to-lint": "lint-or-type" } as const;
  const signature = fix.rule_kind ?? `${fix.kind}:${fix.path}`;
  const proposed = proposeIntervention({
    finding_kind: fix.rule_kind ? "prose-rule" : "doc-drift",
    finding_id: `${signature}:${ledger.length}`, signature, scope: "repo", target: target[fix.kind],
    title: fix.description, harnesses: [], supporting_sessions: [],
    enforcement_ref: fix.proof?.config_path ?? fix.path,
    ...(rollbackRef && { rollback_ref: rollbackRef }),
  });
  if (ledger.some((row) => row.status === "active" && row.signature === proposed.signature)) {return false;}
  const verified = fix.proof?.proven ? recordInterventionProof(proposed, fix.proof) : proposed;
  ledger.push(activateIntervention(verified));
  return true;
}

function applyPlans(ctx: Context): void {
  const { options, root, report } = ctx;
  const git = options.gitRunner ?? runner("git");
  const store = options.recordInterventions === false ? undefined
    : { ledgerPath: writable(root, options.ledgerPath ?? ".reins/interventions.json") };
  if (store && ctx.plans.some(({ fix }) => fix.files_touched.some((name) => local(root, name) === store.ledgerPath))) {
    throw new Error("Intervention ledger cannot be a fix target");
  }
  const ledger = store && loadInterventions(store);
  const head = ledger && git(["rev-parse", "--verify", "HEAD"], root);
  const rollbackRef = head?.status === 0 ? head.stdout?.trim() : undefined;
  const tracked = options.createPr ? cleanPublishableFiles(ctx, git) : undefined;
  for (const { fix, apply } of ctx.plans) {
    const proof = apply();
    if (proof && !proof.proven) {
      report.skipped_fixes.push({ ...fix, proof, reason: "Proof failed — prose preserved" });
      continue;
    }
    const applied = proof ? { ...fix, proof } : fix;
    report.applied_fixes.push(applied);
    if (ledger && store && recordFix(applied, ledger, rollbackRef)) {
      saveInterventions(ledger, store);
      report.interventions_recorded++;
    }
  }
  if (tracked && report.applied_fixes.length) {createPr(ctx, git, tracked);}
}

export function runFix(options: FixOptions): FixReport {
  const root = realpathSync(resolve(options.path));
  const report: FixReport = {
    command: "fix", target: root, dry_run: options.apply !== true,
    planned_fixes: [], applied_fixes: [], skipped_fixes: [], manual_suggestions: [], interventions_recorded: 0,
  };
  const ctx: Context = { root, report, options, plans: [] };
  checkDoctorInputs(root);
  const suppressionsPath = local(root, options.suppressionsPath ?? ".reins/suppressions.json");
  const { checks } = buildDoctorReport({ path: root, traces: false, persistCache: false, suppressionsPath });
  const enforcement = inspectRepoEnforcement(root);
  if (options.traces) {traceSuggestions(ctx, suppressionsPath);}
  const plannedAdapters = new Set<string>();
  for (const check of checks) {
    const dir = dirname(check.path ?? ".");
    if (dir.split(sep).includes(".reins")) {continue;}
    if ((check.code === "instructions.concise" || check.code === "instructions.budget") &&
      !existsSync(local(root, join(dir, "CLAUDE.md")))) {
      if (!plannedAdapters.has(dir)) {
        plannedAdapters.add(dir);
        planAdapter(ctx, "instructions.adapter-missing", dir);
      }
    } else if (["instructions.adapter-missing", "instructions.adapter-only", "instructions.adapter-drift"].includes(check.code)) {
      if (!plannedAdapters.has(dir)) {
        plannedAdapters.add(dir);
        planAdapter(ctx, check.code, dir);
      }
    } else if (check.code === "mechanical.hooks-missing" || (check.code === "mechanical.hooks" && check.status !== "pass")) {
      planHook(ctx);
    }
  }
  // Doctor scans each file top to bottom. Reverse order keeps original line
  // numbers valid even when several proofs succeed in the same file.
  for (const check of checks.toReversed()) {
    if (check.code.startsWith("prose.enforceable.") || check.code === "prose.duplicate-enforced" ||
      check.code === "prose.duplicate-lint") {planProse(ctx, check, enforcement);}
  }
  report.planned_fixes = ctx.plans.map(({ fix }) => fix);
  if (options.apply === true && ctx.plans.length) {applyPlans(ctx);}
  return report;
}
