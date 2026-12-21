import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { inspectRepoEnforcement, PROOF_RULE_KINDS } from "../enforcement/proof";
import { loadInterventions } from "../interventions/store";
import { runProof } from "./prove";
import { asRecord, parseJsonRpcRequest } from '../schemas';
import type { JsonObject, JsonRpcRequest } from '../schemas';
import { loadTraceCache, recallFromEpisodes, syncTraceIndex } from "../traces/index-store";
import { buildDoctorReport } from "./doctor";
import { buildVisualReport } from "./report";
import { collectTracesReport } from "./traces";

const PROTOCOL_VERSION = "2024-11-05";
const SERVER_VERSION = "0.7.1";

const INTELLIGENCE_SIGNALS = ["read_hotspots", "model_shift", "deceptive_completions", "pruning", "all"] as const;
type IntelligenceSignal = (typeof INTELLIGENCE_SIGNALS)[number];

const TOOLS = [
  {
    name: "reins_recall_fix",
    description:
      "Search local 6-harness traces (Claude Code, Codex, Cursor, OpenCode, Antigravity, Pi) for verified error -> working command recoveries before spending turns guessing.",
    inputSchema: {
      type: "object",
      properties: {
        error_text: { type: "string", description: "Error message, stack line, or failing command" },
        path: {
          type: "string",
          description: "Optional repository path to scope recall to that repo and its worktrees",
        },
        limit: { type: "integer", minimum: 1, maximum: 20, default: 5 },
      },
      required: ["error_text"],
    },
  },
  {
    name: "reins_recall_corrections",
    description:
      "Retrieve explicit developer corrections and guardrails captured across prior 6-harness sessions (Claude Code, Codex, Cursor, OpenCode, Antigravity, Pi).",
    inputSchema: {
      type: "object",
      properties: {
        topic: { type: "string", description: "Workflow, command, or topic to check for prior user corrections" },
        path: { type: "string", description: "Optional repository path filter" },
        limit: { type: "integer", minimum: 1, maximum: 20, default: 5 },
      },
      required: ["topic"],
    },
  },
  {
    name: "reins_doctor",
    description:
      "Run Reins harness health checks (lean AGENTS.md link/parity checks, prose-to-lint audit, hooks & back-pressure, and trace-backed recurring failures).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Target repository path (default: current working directory)" },
        traces: { type: "boolean", description: "Include local trace mining (default: true)", default: true },
      },
    },
  },
  {
    name: "reins_intelligence",
    description:
      "Query offline cross-harness trace intelligence for a repo (or all repos): read-thrash hotspots, model-shift & retired skill candidates, deceptive completion claims, correction spirals, unused skills, retry loops, and skill associations.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Repository path (default: current working directory unless all=true)" },
        all: {
          type: "boolean",
          description: "Aggregate across all indexed repositories (default: false)",
          default: false,
        },
        signals: {
          type: "array",
          items: { type: "string", enum: [...INTELLIGENCE_SIGNALS] },
          description:
            "Signal groups to include: read_hotspots, model_shift, deceptive_completions, pruning, or all (default: ['all'])",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 5000,
          default: 500,
          description: "Max recent trace files to scan",
        },
        max_items: {
          type: "integer",
          minimum: 1,
          maximum: 50,
          default: 15,
          description: "Max entries per signal list",
        },
        sync: {
          type: "boolean",
          default: false,
          description: "Force refreshing the local trace cache before querying",
        },
      },
    },
  },
  {
    name: "reins_prove",
    description: "Test a lint or hook rule on temporary fixtures in the trusted repository selected at server startup. Never edits instructions or the ledger.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        rule: { type: "string", enum: [...PROOF_RULE_KINDS] },
        path: { type: "string", description: "Must match the server repository (--path or working directory)" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "reins_report",
    description:
      "Generate a private single-file offline HTML harness health dashboard (project-specific or machine-wide with all=true) under ~/.reins/reports/ and return its file path and summary metrics.",
    annotations: { readOnlyHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Repository path (default: server working directory unless all=true)" },
        all: {
          type: "boolean",
          description: "Generate a machine-wide general report across all indexed repositories (default: false)",
          default: false,
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 5000,
          default: 500,
          description: "Max recent trace files to scan",
        },
        no_traces: {
          type: "boolean",
          default: false,
          description: "Skip local trace scanning (project report only)",
        },
      },
      additionalProperties: false,
    },
  },
];

export interface McpServerOptions {
  cachePath?: string;
  traceDir?: string;
  defaultPath?: string;
}

function loadEpisodes(options: McpServerOptions) {
  let episodes = Object.values(loadTraceCache(options.cachePath).episodes);
  if (episodes.length === 0 || options.traceDir) {
    episodes = syncTraceIndex({
      sourceDir: options.traceDir,
      cachePath: options.cachePath,
      limit: 500,
      persist: !options.traceDir,
    }).episodes;
  }
  return episodes;
}

function parseSignalSelection(raw: unknown): Set<IntelligenceSignal> {
  if (!Array.isArray(raw) || raw.length === 0) {return new Set(["all"]);}
  const valid = new Set<IntelligenceSignal>();
  for (const entry of raw) {
    const signal = INTELLIGENCE_SIGNALS.find((name) => name === entry);
    if (signal) {valid.add(signal);}
  }
  return valid.size > 0 ? valid : new Set(["all"]);
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {return fallback;}
  return Math.max(min, Math.min(max, Math.trunc(raw)));
}

function callIntelligenceTool(
  args: JsonObject,
  options: McpServerOptions,
): { error?: string; data?: object } {
  const all = args.all === true;
  const target = resolve(typeof args.path === "string" && args.path ? args.path : (options.defaultPath ?? "."));
  if (!all && !existsSync(target)) {
    return { error: `Directory does not exist: ${target}` };
  }

  const limit = clampInt(args.limit, 500, 1, 5000);
  const maxItems = clampInt(args.max_items, 15, 1, 50);
  const selected = parseSignalSelection(args.signals);
  const includeAll = selected.has("all");

  const report = collectTracesReport({
    path: target,
    all,
    limit,
    maxItems,
    traceDir: options.traceDir,
    cachePath: options.cachePath,
    forceSync: args.sync === true,
  });

  const payload: Partial<typeof report> & { pruning?: Pick<typeof report, "unused_skills" | "retry_loops" | "skill_associations" | "doc_drift_alerts"> } = {
    project: report.project,
    scope: report.scope,
    sessions_scanned: report.sessions_scanned,
    sessions_matched: report.sessions_matched,
    by_harness: report.by_harness,
    correction_spirals: report.correction_spirals,
    suppressed_count: report.suppressed_count,
  };

  if (includeAll || selected.has("read_hotspots")) {
    payload.read_hotspots = report.read_hotspots.slice(0, maxItems);
  }
  if (includeAll || selected.has("model_shift")) {
    payload.model_shift = {
      ...report.model_shift,
      retired_skill_candidates: report.model_shift.retired_skill_candidates.slice(0, maxItems),
    };
  }
  if (includeAll || selected.has("deceptive_completions")) {
    payload.deceptive_completions = report.deceptive_completions.slice(0, maxItems);
  }
  if (includeAll || selected.has("pruning")) {
    payload.pruning = {
      unused_skills: report.unused_skills.slice(0, maxItems),
      retry_loops: report.retry_loops.slice(0, maxItems),
      skill_associations: report.skill_associations.slice(0, maxItems),
      doc_drift_alerts: report.doc_drift_alerts.slice(0, maxItems),
    };
  }

  if (all || !includeAll || !existsSync(target)) {return { data: payload };}
  let interventions: Array<{
    id: string;
    title: string;
    target: string;
    version: number;
    proven: boolean | undefined;
    verdict: string | undefined;
  }> = [];
  try {
    interventions = loadInterventions({ targetDir: target })
      .filter((record) => record.status === "active")
      .map(({ id, title, target: targetKind, version, proof, latest_measurement }) => ({
        id,
        title,
        target: targetKind,
        version,
        proven: proof?.proven,
        verdict: latest_measurement?.verdict,
      }));
  } catch {
    // Ignore corrupt or unreadable intervention ledger when summarizing intelligence.
  }
  const capabilities = [...inspectRepoEnforcement(target).enforcedCapabilities].sort();
  return {
    data: {
      ...payload,
      ...(interventions.length && { interventions: interventions.slice(0, maxItems) }),
      ...(capabilities.length && { enforcement_capabilities: capabilities }),
    },
  };
}

function callTool(
  name: string,
  args: JsonObject,
  options: McpServerOptions,
): { unknownTool?: boolean; isError?: boolean; data: unknown } {
  if (name === "reins_prove") {
    // Local linter executables belong to the operator-selected repository, never a caller-selected checkout.
    const path = realpathSync(options.defaultPath ?? ".");
    if (args.path !== undefined && (typeof args.path !== "string" || realpathSync(args.path) !== path)) {
      return { isError: true, data: "Start reins mcp --path with the trusted repository to prove" };
    }
    const rule = PROOF_RULE_KINDS.find((kind) => kind === args.rule);
    if (args.rule !== undefined && !rule) {return { isError: true, data: "Unsupported proof rule" };}
    return { data: runProof({ path, rule }) };
  }
  if (name === "reins_recall_fix") {
    const episodes = loadEpisodes(options);
    const target = typeof args.path === "string" && args.path ? resolve(args.path) : options.defaultPath;
    const limit = clampInt(args.limit, 5, 1, 20);
    return {
      data:
        recallFromEpisodes(episodes, String(args.error_text ?? ""), { targetDir: target, kind: "fixes", limit })
          .error_fixes ?? [],
    };
  }
  if (name === "reins_recall_corrections") {
    const episodes = loadEpisodes(options);
    const target = typeof args.path === "string" && args.path ? resolve(args.path) : options.defaultPath;
    const limit = clampInt(args.limit, 5, 1, 20);
    return {
      data:
        recallFromEpisodes(episodes, String(args.topic ?? ""), { targetDir: target, kind: "corrections", limit })
          .corrections ?? [],
    };
  }
  if (name === "reins_doctor") {
    const target = resolve(typeof args.path === "string" && args.path ? args.path : (options.defaultPath ?? "."));
    if (!existsSync(target)) {
      return { isError: true, data: `Directory does not exist: ${target}` };
    }
    return {
      data: buildDoctorReport({
        path: target,
        traces: args.traces !== false,
        traceDir: options.traceDir,
        cachePath: options.cachePath,
      }),
    };
  }
  if (name === "reins_intelligence") {
    const res = callIntelligenceTool(args, options);
    if (res.error) {return { isError: true, data: res.error };}
    return { data: res.data };
  }
  if (name === "reins_report") {
    const isAll = args.all === true;
    const trustedRoot = realpathSync(options.defaultPath ?? ".");
    const target = resolve(typeof args.path === "string" && args.path ? args.path : trustedRoot);
    if (!isAll && !existsSync(target)) {
      return { isError: true, data: `Directory does not exist: ${target}` };
    }
    const isTrustedRepo = !isAll && realpathSync(target) === trustedRoot;
    const limit = clampInt(args.limit, 500, 1, 5000);
    // MCP never executes dynamic linter configs (trustConfig=false), only runs proofs on the
    // operator-selected trusted root (never caller-selected checkouts), and writes to ~/.reins/reports/.
    return {
      data: buildVisualReport({
        path: target,
        all: isAll,
        limit,
        noTraces: args.no_traces === true,
        trustConfig: false,
        includeProof: isTrustedRepo,
        traceDir: options.traceDir,
        cachePath: options.cachePath,
      }),
    };
  }
  return { unknownTool: true, data: null };
}

export function handleMcpRequest(req: JsonRpcRequest, options: McpServerOptions = {}) {
  const method = req.method ?? "";
  const id = req.id;

  if (method === "notifications/initialized" || id === undefined || id === null) {
    return null;
  }

  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "reins", version: SERVER_VERSION },
      },
    };
  }

  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (method === "tools/list") {
    return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
  }

  if (method === "tools/call") {
    const params = req.params ?? {};
    const name = String(params.name ?? "");
    const args = asRecord(params.arguments) ?? {};

    try {
      const outcome = callTool(name, args, options);
      if (outcome.unknownTool) {
        return { jsonrpc: "2.0", id, error: { code: -32_601, message: `Unknown tool: ${name}` } };
      }
      if (outcome.isError) {
        return {
          jsonrpc: "2.0",
          id,
          result: { isError: true, content: [{ type: "text", text: String(outcome.data) }] },
        };
      }
      return {
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: JSON.stringify(outcome.data, null, 2) }] },
      };
    } catch (error) {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [{ type: "text", text: `Tool error: ${error instanceof Error ? error.message : String(error)}` }],
        },
      };
    }
  }

  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32_601, message: `Method not found: ${method}` },
  };
}

export function runMcpServer(options: McpServerOptions = {}): void {
  const rl = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) {return;}
    const parsed = parseJsonRpcRequest(trimmed);
    if (!parsed) {
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32_700, message: "Parse error" } })}\n`,
      );
      return;
    }
    const resp = handleMcpRequest(parsed, options);
    if (resp !== null) {
      process.stdout.write(`${JSON.stringify(resp)}\n`);
    }
  });
}
