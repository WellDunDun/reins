import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { loadTraceCache, recallFromEpisodes, syncTraceIndex } from "../traces/index-store";
import { buildDoctorReport } from "./doctor";

const PROTOCOL_VERSION = "2024-11-05";
const SERVER_VERSION = "0.2.0";

const TOOLS = [
  {
    name: "reins_recall_fix",
    description:
      "Search local Claude Code and Codex traces for verified error -> working command recoveries before spending turns guessing.",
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
      "Retrieve explicit developer corrections and guardrails captured across prior Claude Code and Codex sessions.",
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
      "Run Reins v2 harness health checks (lean AGENTS.md link/parity checks, hooks & back-pressure, and trace-backed recurring failures).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Target repository path (default: current working directory)" },
        traces: { type: "boolean", description: "Include local trace mining (default: true)", default: true },
      },
    },
  },
];

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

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
      limit: 200,
      persist: !options.traceDir,
    }).episodes;
  }
  return episodes;
}

export function handleMcpRequest(req: JsonRpcRequest, options: McpServerOptions = {}): Record<string, unknown> | null {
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
    const args = (typeof params.arguments === "object" && params.arguments !== null ? params.arguments : {}) as Record<
      string,
      unknown
    >;

    try {
      let data: unknown;
      if (name === "reins_recall_fix") {
        const episodes = loadEpisodes(options);
        const target = typeof args.path === "string" && args.path ? resolve(args.path) : options.defaultPath;
        const limit = typeof args.limit === "number" ? args.limit : 5;
        data =
          recallFromEpisodes(episodes, String(args.error_text ?? ""), {
            targetDir: target,
            kind: "fixes",
            limit,
          }).error_fixes ?? [];
      } else if (name === "reins_recall_corrections") {
        const episodes = loadEpisodes(options);
        const target = typeof args.path === "string" && args.path ? resolve(args.path) : options.defaultPath;
        const limit = typeof args.limit === "number" ? args.limit : 5;
        data =
          recallFromEpisodes(episodes, String(args.topic ?? ""), {
            targetDir: target,
            kind: "corrections",
            limit,
          }).corrections ?? [];
      } else if (name === "reins_doctor") {
        const target = resolve(typeof args.path === "string" && args.path ? args.path : (options.defaultPath ?? "."));
        if (!existsSync(target)) {
          return {
            jsonrpc: "2.0",
            id,
            result: {
              isError: true,
              content: [{ type: "text", text: `Directory does not exist: ${target}` }],
            },
          };
        }
        data = buildDoctorReport({
          path: target,
          traces: args.traces !== false,
          traceDir: options.traceDir,
          cachePath: options.cachePath,
        });
      } else {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Unknown tool: ${name}` },
        };
      }

      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        },
      };
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [{ type: "text", text: `Tool error: ${err instanceof Error ? err.message : String(err)}` }],
        },
      };
    }
  }

  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

export function runMcpServer(options: McpServerOptions = {}): void {
  const rl = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: JsonRpcRequest;
    try {
      parsed = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`,
      );
      return;
    }
    const resp = handleMcpRequest(parsed, options);
    if (resp !== null) {
      process.stdout.write(`${JSON.stringify(resp)}\n`);
    }
  });
}
