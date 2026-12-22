#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect, Layer, Option } from "effect";
import { Argument, CliError, Command, Flag } from "effect/cli";
import { ACTIONS, FINDINGS } from "./lib/commands/interventions";
import { PROOF_RULE_KINDS } from "./lib/enforcement/proof";
import { runMcpServer } from "./lib/commands/mcp";
import { HarnessEngine, ReinsLiveLayer } from "./lib/services";
import { renderTracesMarkdown } from "./lib/traces/analyzer";
import { HARNESS_NAMES } from "./lib/types";
import type { HarnessName } from "./lib/types";

const VERSION = "0.7.4";

const harnessFlag = Flag.Literals("harness", ["auto", ...HARNESS_NAMES] as const).pipe(
  Flag.withDefault("auto" as "auto" | HarnessName),
  Flag.withDescription("Filter trace source: auto | claude-code | codex | cursor | opencode | antigravity | pi"),
);

const dirFlag = Flag.String("dir").pipe(
  Flag.optional,
  Flag.withDescription("Override trace directory instead of default harness session paths"),
);

const cacheFlag = Flag.String("cache").pipe(
  Flag.optional,
  Flag.withDescription("Override local trace cache path (default: ~/.reins/trace-index.json)"),
);

const limitFlag = (fallback: number, desc: string) =>
  Flag.Int("limit").pipe(Flag.withDefault(fallback), Flag.withDescription(desc));

const optionalText = (name: string) => Flag.String(name).pipe(Flag.optional, Flag.map(Option.getOrUndefined));

const initCommand = Command.make(
  "init",
  {
    path: Argument.String("path").pipe(Argument.withDefault("."), Argument.withDescription("Target repository path")),
    name: Flag.String("name").pipe(Flag.optional, Flag.withDescription("Project name for AGENTS.md")),
    force: Flag.Boolean("force").pipe(Flag.withDefault(false), Flag.withDescription("Overwrite existing files")),
    noClaudeLink: Flag.Boolean("no-claude-link").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Skip creating CLAUDE.md -> AGENTS.md symlink"),
    ),
  },
  ({ path, name, force, noClaudeLink }) =>
    Effect.gen(function* () {
      const engine = yield* HarnessEngine;
      const result = yield* engine.init({
        path,
        name: Option.getOrUndefined(name),
        force,
        symlinkClaude: !noClaudeLink,
      });
      console.log(JSON.stringify(result, null, 2));
    }),
).pipe(Command.withDescription("init [path] — Scaffold a lean AGENTS.md (<40 lines) and CLAUDE.md symlink"));

const doctorCommand = Command.make(
  "doctor",
  {
    path: Argument.String("path").pipe(Argument.withDefault("."), Argument.withDescription("Target repository path")),
    noTraces: Flag.Boolean("no-traces").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Skip local trace scanning (recommended for CI)"),
    ),
    suppressionsPath: optionalText("suppressions"),
    limit: limitFlag(200, "Max trace files to scan (default: 200)"),
    harness: harnessFlag,
    dir: dirFlag,
    cache: cacheFlag,
  },
  ({ path, noTraces, limit, harness, dir, cache, suppressionsPath }) =>
    Effect.gen(function* () {
      const engine = yield* HarnessEngine;
      const report = yield* engine.doctor({
        path,
        traces: !noTraces,
        suppressionsPath,
        limit: limit > 0 ? limit : 200,
        harness,
        traceDir: Option.getOrUndefined(dir),
        cachePath: Option.getOrUndefined(cache),
      });
      console.log(JSON.stringify(report, null, 2));
    }),
).pipe(
  Command.withDescription(
    "doctor [path] — Check lean AGENTS.md links/parity, prose-to-lint rules, hooks, dead skills, retry loops & traces",
  ),
);

const tracesCommand = Command.make(
  "traces",
  {
    path: Argument.String("path").pipe(Argument.withDefault("."), Argument.withDescription("Target repository path")),
    all: Flag.Boolean("all").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Scan across all indexed repositories instead of just [path]"),
    ),
    suppressionsPath: optionalText("suppressions"),
    limit: limitFlag(200, "Max trace files to scan (default: 200)"),
    maxItems: Flag.Int("max-items").pipe(
      Flag.withDefault(12),
      Flag.withDescription("Max ranked items per category (default: 12)"),
    ),
    harness: harnessFlag,
    dir: dirFlag,
    cache: cacheFlag,
    format: Flag.Literals("format", ["json", "markdown"] as const).pipe(
      Flag.withDefault("json" as "json" | "markdown"),
      Flag.withDescription("Output format: json | markdown"),
    ),
    asSkill: Flag.String("as-skill").pipe(
      Flag.optional,
      Flag.withDescription("Emit output as a YAML-frontmatter SKILL.md"),
    ),
    out: Flag.String("out").pipe(
      Flag.withAlias("o"),
      Flag.optional,
      Flag.withDescription("Write output to a file"),
    ),
    sync: Flag.Boolean("sync").pipe(Flag.withDefault(false), Flag.withDescription("Force trace index refresh")),
    deep: Flag.Boolean("deep").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "Opt-in Raven-1 semantic audit for detours, intent_match & alignment_alerts (requires --dry-run or --allow-external)",
      ),
    ),
    fullPreview: Flag.Boolean("full-preview").pipe(Flag.withDefault(false), Flag.withDescription("Show every scrubbed turn in the local --deep --dry-run preview")),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Preview strictly scrubbed '--deep' payloads locally with zero network calls"),
    ),
    allowExternal: Flag.Boolean("allow-external").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Explicit consent to send scrubbed '--deep' summaries to OpenRouter"),
    ),
    deepLimit: Flag.Int("deep-limit").pipe(
      Flag.withDefault(5),
      Flag.withDescription("Max sessions for '--deep' analysis (default: 5, max: 25)"),
    ),
    model: Flag.String("model").pipe(
      Flag.optional,
      Flag.withDescription("OpenRouter model for '--deep' (default: langchain/raven-1)"),
    ),
  },
  ({
    path,
    all,
    limit,
    maxItems,
    suppressionsPath,
    harness,
    dir,
    cache,
    format,
    asSkill,
    out,
    sync,
    deep,
    dryRun,
    fullPreview,
    allowExternal,
    deepLimit,
    model,
  }) =>
    Effect.gen(function* () {
      const engine = yield* HarnessEngine;
      const skillName = Option.getOrUndefined(asSkill);
      const outFile = Option.getOrUndefined(out);

      const report = yield* engine.traces({
        path,
        all,
        limit: limit > 0 ? limit : 200,
        suppressionsPath,
        maxItems: maxItems > 0 ? maxItems : 12,
        harness,
        traceDir: Option.getOrUndefined(dir),
        cachePath: Option.getOrUndefined(cache),
        format,
        asSkill: skillName,
        out: outFile,
        forceSync: sync,
        deep,
        dryRun,
        fullPreview,
        allowExternal,
        deepLimit: deepLimit > 0 ? deepLimit : 5,
        model: Option.getOrUndefined(model),
      });

      const useMarkdown = format === "markdown" || Boolean(skillName);
      if (useMarkdown) {
        const md = renderTracesMarkdown(report, skillName);
        if (outFile) {
          const written = yield* engine.writeOutput(outFile, md);
          console.log(
            JSON.stringify(
              {
                command: "traces",
                schema_version: report.schema_version,
                written,
                sessions_matched: report.sessions_matched,
                verified_recoveries: report.verified_recoveries,
                doc_drift_alerts: report.doc_drift_alerts.length,
                unused_skills: report.unused_skills.length,
                retry_loops: report.retry_loops.length,
              },
              null,
              2,
            ),
          );
          return;
        }
        console.log(md);
        return;
      }

      const serialized = JSON.stringify(report, null, 2);
      if (outFile) {
        yield* engine.writeOutput(outFile, serialized);
      }
      console.log(serialized);
    }),
).pipe(
  Command.withDescription(
    "traces [path] — Mine local 6-harness traces (Claude Code, Codex, Cursor, OpenCode, Antigravity, Pi) for fixes, corrections, read_hotspots, deceptive_completions & model_shift",
  ),
);

const recallCommand = Command.make(
  "recall",
  {
    query: Argument.String("query").pipe(Argument.withDescription("Error message, topic, or command to recall")),
    path: Flag.String("path").pipe(
      Flag.optional,
      Flag.withDescription("Scope recall to a specific repo and its worktrees"),
    ),
    all: Flag.Boolean("all").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Recall across all indexed repositories"),
    ),
    kind: Flag.Literals("kind", ["all", "fixes", "corrections", "precedents"] as const).pipe(
      Flag.withDefault("all" as "all" | "fixes" | "corrections" | "precedents"),
      Flag.withDescription("Recall filter: all | fixes | corrections | precedents"),
    ),
    limit: limitFlag(5, "Max recall hits to return (default: 5)"),
    dir: dirFlag,
    cache: cacheFlag,
    harness: harnessFlag,
    sync: Flag.Boolean("sync").pipe(Flag.withDefault(false), Flag.withDescription("Force trace index refresh")),
  },
  ({ query, path, all, kind, limit, dir, cache, harness, sync }) =>
    Effect.gen(function* () {
      const engine = yield* HarnessEngine;
      const repoPath = Option.getOrUndefined(path);
      const report = yield* engine.recall({
        query,
        path: repoPath,
        all: all || !repoPath,
        kind,
        limit: limit > 0 ? limit : 5,
        traceDir: Option.getOrUndefined(dir),
        cachePath: Option.getOrUndefined(cache),
        harness,
        sync,
      });
      console.log(JSON.stringify(report, null, 2));
    }),
).pipe(
  Command.withDescription(
    "recall <query> — Fast local BM25 recall of verified error -> recovery fixes and developer corrections",
  ),
);

const repoPath = Argument.String("path").pipe(Argument.withDefault("."));
const ruleFlag = Flag.Literals("rule", PROOF_RULE_KINDS).pipe(Flag.optional);
const trustConfigFlag = Flag.Boolean("trust-config").pipe(
  Flag.withDefault(false),
  Flag.withDescription("Opt-in: execute dynamic JS/TS linter configs in a trusted repository"),
);
const repoEvidenceFlags = {
  harness: harnessFlag,
  traceDir: optionalText("dir"),
  cachePath: optionalText("cache"),
  limit: limitFlag(200, "Maximum trace files per harness"),
};

const evidenceFlags = {
  ...repoEvidenceFlags,
  all: Flag.Boolean("all").pipe(Flag.withDefault(false), Flag.withDescription("Include traces from all projects")),
};

const proposeCommand = Command.make("propose", {
  path: repoPath,
  ...repoEvidenceFlags,
  target: Flag.Literals("target", ["skill", "agents_md", "lint_config"] as const).pipe(Flag.withDefault("agents_md" as const)),
  file: optionalText("file").pipe(Flag.withDescription("Relative file inside the repository (default for agents_md: AGENTS.md)")),
  candidates: Flag.Int("candidates").pipe(Flag.withDefault(1), Flag.withDescription("Number of drafts (1 to 3)")),
  agent: Flag.Literals("agent", ["claude", "codex", "opencode", "pi"] as const).pipe(Flag.optional, Flag.map(Option.getOrUndefined)),
  model: optionalText("model"),
  effort: Flag.Literals("effort", ["low", "medium", "high"] as const).pipe(Flag.optional, Flag.map(Option.getOrUndefined)),
  seed: optionalText("seed"),
  execute: Flag.Boolean("execute").pipe(Flag.withDefault(false), Flag.withDescription("Request drafts from a local agent (requires --confirm-send)")),
  confirmSend: Flag.Boolean("confirm-send").pipe(Flag.withDefault(false), Flag.withDescription("Allow sending scrubbed prompts with --execute")),
}, (options) => Effect.gen(function* () {
  const engine = yield* HarnessEngine;
  const result = yield* engine.propose(options);
  console.log(JSON.stringify(result, null, 2));
})).pipe(Command.withDescription("propose [path] — Preview scrubbed prompts for reflective drafts with sealed holdouts"));

const proveCommand = Command.make(
  "prove",
  { path: repoPath, rule: ruleFlag, trustConfig: trustConfigFlag },
  ({ path, rule, trustConfig }) =>
    Effect.gen(function* () {
      const engine = yield* HarnessEngine;
      const report = yield* engine.prove({ path, rule: Option.getOrUndefined(rule), trustConfig });
      console.log(JSON.stringify(report, null, 2));
    }),
).pipe(Command.withDescription("prove [path] — Test detected rules on violating and compliant fixtures"));

function openInBrowser(filePath: string): void {
  const [cmd, args] =
    process.platform === "darwin"
      ? ["open", [filePath]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", filePath]]
        : ["xdg-open", [filePath]];
  const res = spawnSync(cmd, args, { stdio: "ignore" });
  if (res.error || (res.status !== null && res.status !== 0)) {
    const reason = res.error ? res.error.message : `exit code ${res.status}`;
    console.error(`Warning: failed to open report via '${cmd}' (${reason}). Open manually: ${filePath}`);
  }
}

const reportCommand = Command.make(
  "report",
  {
    path: repoPath,
    all: Flag.Boolean("all").pipe(Flag.withDefault(false), Flag.withDescription("Aggregate traces across all local repos")),
    out: Flag.String("out").pipe(
      Flag.withAlias("o"),
      Flag.optional,
      Flag.withDescription("HTML output path (default: ~/.reins/reports/<project|all>.html)"),
    ),
    open: Flag.Boolean("open").pipe(Flag.withDefault(false), Flag.withDescription("Open the generated HTML report in your browser")),
    noTraces: Flag.Boolean("no-traces").pipe(Flag.withDefault(false), Flag.withDescription("Skip local trace scanning")),
    trustConfig: trustConfigFlag,
    deep: Flag.Boolean("deep").pipe(Flag.withDefault(false), Flag.withDescription("Run opt-in Raven-1 deep audit before rendering the report")),
    allowExternal: Flag.Boolean("allow-external").pipe(Flag.withDefault(false), Flag.withDescription("Explicit consent to send scrubbed turns to OpenRouter")),
    deepLimit: Flag.Int("deep-limit").pipe(Flag.withDefault(10), Flag.withDescription("Max sessions for --deep Raven-1 audit (default: 10, max: 100)")),
    model: optionalText("model"),
    limit: limitFlag(500, "Max trace files to scan (default: 500)"),
    harness: harnessFlag,
    dir: dirFlag,
    cache: cacheFlag,
    ledgerPath: optionalText("ledger"),
    suppressionsPath: optionalText("suppressions"),
  },
  ({ path, all, out, open, noTraces, trustConfig, deep, allowExternal, deepLimit, model, limit, harness, dir, cache, ledgerPath, suppressionsPath }) =>
    Effect.gen(function* () {
      const engine = yield* HarnessEngine;
      const result = yield* engine.report({
        path,
        all,
        outPath: Option.getOrUndefined(out),
        noTraces,
        trustConfig,
        deep,
        allowExternal,
        deepLimit: deepLimit > 0 ? deepLimit : 10,
        model,
        limit: limit > 0 ? limit : 500,
        harness,
        traceDir: Option.getOrUndefined(dir),
        cachePath: Option.getOrUndefined(cache),
        ledgerPath,
        suppressionsPath,
      });
      if (open) {
        openInBrowser(result.output_path);
      }
      console.log(JSON.stringify(result, null, 2));
    }),
).pipe(Command.withDescription("report [path] — Generate a single-file offline HTML visual dashboard"));

const interventionsCommand = Command.make("interventions", {
  ...evidenceFlags,
  path: Flag.String("path").pipe(Flag.withDefault(".")),
  action: Flag.Literals("action", ACTIONS).pipe(Flag.withDefault("list" as const)),
  kind: Flag.Literals("kind", [...FINDINGS, "read-hotspot"] as const).pipe(Flag.optional),
  scope: Flag.Literals("scope", ["repo", "harness", "machine", "global"] as const).pipe(Flag.withDefault("repo" as const)),
  ledgerPath: optionalText("ledger"),
  suppressionsPath: optionalText("suppressions"),
  id: optionalText("id"),
  rule: ruleFlag,
  trustConfig: trustConfigFlag,
  target: optionalText("target").pipe(Flag.withDescription("Intervention destination or exact suppression key")),
  signature: optionalText("signature"),
  title: optionalText("title"),
  ref: optionalText("ref"),
  rollbackRef: optionalText("rollback-ref"),
  reason: optionalText("reason"),
  expiresAt: optionalText("expires-at"),
}, ({ rule, kind, ...options }) =>
  Effect.gen(function* () {
    const engine = yield* HarnessEngine;
    const result = yield* engine.interventions({ ...options, rule: Option.getOrUndefined(rule), kind: Option.getOrUndefined(kind) });
    console.log(JSON.stringify(result, null, 2));
  }),
).pipe(Command.withDescription("Manage versioned interventions and reversible suppressions"));

const fixCommand = Command.make(
  "fix",
  {
    path: repoPath,
    apply: Flag.Boolean("apply").pipe(Flag.withDefault(false), Flag.withDescription("Apply planned deterministic fixes (dry-run by default)")),
    force: Flag.Boolean("force").pipe(Flag.withDefault(false), Flag.withDescription("Allow replacing a diverging CLAUDE.md with a symlink to AGENTS.md")),
    trustConfig: trustConfigFlag,
    createPr: Flag.Boolean("pr").pipe(Flag.withDefault(false), Flag.withDescription("Create a branch, commit applied fixes, push, and open a PR (requires --apply)")),
    branchName: optionalText("branch"),
    noInterventions: Flag.Boolean("no-interventions").pipe(Flag.withDefault(false), Flag.withDescription("Skip recording applied fixes in .reins/interventions.json")),
    traces: Flag.Boolean("traces").pipe(Flag.withDefault(false), Flag.withDescription("Also surface manual trigger_gap / model_retired skill suggestions from local traces")),
    traceDir: optionalText("dir"),
    cachePath: optionalText("cache"),
    ledgerPath: optionalText("ledger"),
    suppressionsPath: optionalText("suppressions"),
  },
  ({ noInterventions, ...options }) =>
    Effect.gen(function* () {
      const engine = yield* HarnessEngine;
      const result = yield* engine.fix({
        ...options,
        recordInterventions: !noInterventions,
      });
      console.log(JSON.stringify(result, null, 2));
    }),
).pipe(
  Command.withDescription(
    "fix [path] — Proof-gated autofixer for CLAUDE.md parity, hooks, and verified prose-to-lint graduation (dry-run by default)",
  ),
);

const replayFlags = { ...evidenceFlags, path: repoPath, casesDir: optionalText("cases-dir") };
const replayCommand = Command.make("replay").pipe(
  Command.withDescription("Extract and replay scrubbed offline regression cases or run live Harbor A/B sandboxes"),
  Command.withSubcommands([
    Command.make("extract", replayFlags, (options) => Effect.gen(function* () {
      const engine = yield* HarnessEngine;
      const result = yield* engine.replay({ ...options, action: "extract" });
      console.log(JSON.stringify(result, null, 2));
    })).pipe(Command.withDescription("Save a snapshot of regression cases")),
    Command.make("run", {
      ...replayFlags, baselineConfig: optionalText("baseline-config"), candidateConfig: optionalText("candidate-config"),
    }, (options) => Effect.gen(function* () {
      const engine = yield* HarnessEngine;
      const result = yield* engine.replay({ ...options, action: "run" });
      console.log(JSON.stringify(result, null, 2));
    })).pipe(Command.withDescription("Run the suite or compare two trusted linter configs")),
    Command.make("export-harbor", {
      path: repoPath,
      casesDir: optionalText("cases-dir"),
      outDir: optionalText("out"),
      noSnapshot: Flag.Boolean("no-snapshot").pipe(Flag.withDefault(false), Flag.withDescription("Export lightweight fixture-only tasks without repo tarball snapshot")),
      maxCases: Flag.Int("max-cases").pipe(Flag.withDefault(25), Flag.withDescription("Maximum Harbor tasks to export (default: 25)")),
      harness: harnessFlag,
      traceDir: optionalText("dir"),
      cachePath: optionalText("cache"),
      limit: limitFlag(200, "Maximum trace files per harness when extracting on demand"),
    }, ({ noSnapshot, ...options }) => Effect.gen(function* () {
      const engine = yield* HarnessEngine;
      const result = yield* engine.harborExport({
        ...options,
        includeSnapshot: !noSnapshot,
      });
      console.log(JSON.stringify(result, null, 2));
    })).pipe(Command.withDescription("Export scrubbed Harbor 0.30+ (schema 1.4) sandbox tasks from extracted replay cases")),
    Command.make("ab", {
      path: repoPath,
      tasksDir: optionalText("tasks"),
      baselinePath: Flag.String("baseline").pipe(Flag.withDescription("Baseline harness file or directory inside the repository")),
      candidatePath: Flag.String("candidate").pipe(Flag.withDescription("Candidate harness file or directory inside the repository")),
      targetRelPath: optionalText("target"),
      agent: Flag.String("agent").pipe(Flag.withDefault("codex"), Flag.withDescription("Harbor agent adapter (e.g. claude-code, codex, opencode, oracle)")),
      model: optionalText("model"),
      env: Flag.String("env").pipe(Flag.withDefault("docker"), Flag.withDescription("Harbor sandbox environment (default: docker)")),
      trials: Flag.Int("trials").pipe(Flag.withDefault(1), Flag.withDescription("Trials per task for each side (default: 1)")),
      concurrency: Flag.Int("concurrency").pipe(Flag.withDefault(1), Flag.withDescription("Concurrent Harbor trials (default: 1)")),
      jobsDir: optionalText("jobs-dir"),
      execute: Flag.Boolean("execute").pipe(Flag.withDefault(false), Flag.withDescription("Opt-in: actually run Harbor jobs (dry-run by default)")),
    }, (options) => Effect.gen(function* () {
      const engine = yield* HarnessEngine;
      const result = yield* engine.harborAb(options);
      console.log(JSON.stringify(result, null, 2));
    })).pipe(Command.withDescription("Run paired Harbor A/B trials comparing baseline vs candidate harness overlays (dry-run by default)")),
  ]),
);

const mcpCommand = Command.make(
  "mcp",
  {
    cache: cacheFlag,
    dir: dirFlag,
    path: Flag.String("path").pipe(Flag.optional, Flag.withDescription("Default repository path for MCP tool calls")),
  },
  ({ cache, dir, path }) =>
    Effect.sync(() => {
      runMcpServer({
        cachePath: Option.getOrUndefined(cache),
        traceDir: Option.getOrUndefined(dir),
        defaultPath: Option.getOrUndefined(path),
      });
    }),
).pipe(
  Command.withDescription(
    "mcp — Start the Effect-powered MCP stdio server (reins_recall_fix, reins_recall_corrections, reins_doctor, reins_intelligence, reins_prove, reins_report)",
  ),
);

const rootCommand = Command.make("reins").pipe(
  Command.withDescription(
    `reins v${VERSION} — Evidence-Driven Harness Engineering CLI (doctor [path], traces [path], report [path], fix [path], recall <query>, prove [path], propose [path], interventions, replay, mcp, init [path])`,
  ),
  Command.withSubcommands([
    doctorCommand,
    tracesCommand,
    reportCommand,
    fixCommand,
    recallCommand,
    proveCommand,
    proposeCommand,
    interventionsCommand,
    replayCommand,
    mcpCommand,
    initCommand,
  ]),
);

function formatCliError(error: unknown): string {
  if (CliError.isCliError(error)) {
    if (error._tag === "ShowHelp" && error.errors.length > 0) {
      return formatCliError(error.errors[0]);
    }
    if (error._tag === "UnknownSubcommand") {
      return `Unknown command: ${error.subcommand}`;
    }
    if (error._tag === "UnexpectedArgument") {
      return `Unknown command: ${error.message}`;
    }
    return error.message;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

if (process.argv[2] === "help" && process.argv.length === 3) {
  process.argv[2] = "--help";
}

const program = Command.run(rootCommand, {
  version: VERSION,
  renderErrors: false,
}).pipe(
  Effect.catch((error) =>
    Effect.sync(() => {
      if (CliError.isCliError(error) && error._tag === "ShowHelp" && error.errors.length === 0) {
        return;
      }
      console.error(JSON.stringify({ error: formatCliError(error), hint: "Run 'reins --help'" }));
      process.exitCode = 1;
    }),
  ),
  Effect.catchDefect((defect) =>
    Effect.sync(() => {
      console.error(JSON.stringify({ error: formatCliError(defect), hint: "Run 'reins --help'" }));
      process.exitCode = 1;
    }),
  ),
);

const MainLayer = Layer.mergeAll(NodeServices.layer, ReinsLiveLayer);

NodeRuntime.runMain(program.pipe(Effect.provide(MainLayer)), {
  disableErrorReporting: true,
});
