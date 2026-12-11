#!/usr/bin/env bun

import { runDoctor } from "./lib/commands/doctor";
import { runInit } from "./lib/commands/init";
import { runMcpServer } from "./lib/commands/mcp";
import { runRecall } from "./lib/commands/recall";
import { runTraces } from "./lib/commands/traces";
import type { HarnessName } from "./lib/types";

const VERSION = "0.3.0";

function printHelp(): void {
  const help = `reins v${VERSION} — Evidence-Driven Harness Engineering CLI

USAGE:
  reins <command> [options]

COMMANDS:
  doctor [path]       Check lean AGENTS.md links/parity, enforceable prose-to-lint rules, hooks, and trace failures
  traces [path]       Mine local Claude Code & Codex traces for verified fixes, corrections & doc drift
  recall <query>      Fast local BM25 recall of verified error -> recovery fixes and developer corrections
  mcp                 Start the zero-dependency MCP stdio server (reins_recall_fix, reins_doctor)
  init [path]         Scaffold a lean AGENTS.md (<40 lines) and CLAUDE.md symlink
  help                Show this help message

OPTIONS:
  --no-traces         Skip local trace scanning in 'doctor' (recommended for CI)
  --all               Scan/recall across all indexed repositories instead of just [path]
  --limit <n>         Max trace files to scan (default: 200) or recall hits (default: 5)
  --harness <name>    Filter trace source: auto | claude-code | codex (default: auto)
  --dir <path>        Override trace directory instead of ~/.claude and ~/.codex
  --cache <path>      Override local trace cache path (default: ~/.reins/trace-index.json)
  --format <fmt>      Output format for 'traces': json | markdown (default: json)
  --as-skill <name>   Emit 'traces' output as a YAML-frontmatter SKILL.md
  -o, --out <file>    Write 'traces' output to a file
  --kind <k>          Recall filter: all | fixes | corrections | precedents (default: all)
  --path <dir>        Scope 'recall' or 'mcp' to a specific repo and its worktrees
  --sync              Force trace index refresh during 'recall'
  --name <name>       Project name for 'init'
  --force             Overwrite existing files during 'init'
  --no-claude-link    Skip creating CLAUDE.md -> AGENTS.md symlink during 'init'

EXAMPLES:
  reins doctor .                        # Full check: instructions + hooks + local traces
  reins doctor . --no-traces            # Deterministic static CI check
  reins traces .                        # Harvest verified recurring fixes for this repo + worktrees
  reins traces . --as-skill repo-ops    # Export verified runbook as SKILL.md
  reins recall "Cannot find module"     # Recall a working fix from prior sessions
  reins mcp                             # Expose live recall & doctor over MCP stdio
  reins init .                          # Create a concise AGENTS.md + CLAUDE.md symlink
`;
  console.log(help);
}

function parseHarness(val: string | undefined): "auto" | HarnessName {
  if (val === "claude-code" || val === "codex" || val === "auto") return val;
  return "auto";
}

function getPositionalPath(args: string[], startIndex = 1): string {
  const candidate = args[startIndex];
  if (!candidate || candidate.startsWith("-")) return ".";
  return candidate;
}

function main(): void {
  const args = process.argv.slice(2);
  const command = args[0];

  if (!command || command === "help" || command === "--help" || command === "-h") {
    printHelp();
    process.exit(0);
  }

  if (command === "--version" || command === "-v") {
    console.log(`reins ${VERSION}`);
    process.exit(0);
  }

  const hasFlag = (flag: string): boolean => args.includes(flag);
  const getFlag = (flag: string, shortFlag?: string): string | undefined => {
    const idx = args.indexOf(flag);
    if (idx !== -1 && idx + 1 < args.length) return args[idx + 1];
    if (shortFlag) {
      const sIdx = args.indexOf(shortFlag);
      if (sIdx !== -1 && sIdx + 1 < args.length) return args[sIdx + 1];
    }
    return undefined;
  };
  const getIntFlag = (flag: string, fallback: number): number => {
    const raw = getFlag(flag);
    if (!raw) return fallback;
    const parsed = Number.parseInt(raw, 10);
    return Number.isNaN(parsed) || parsed <= 0 ? fallback : parsed;
  };

  switch (command) {
    case "init": {
      runInit({
        path: getPositionalPath(args, 1),
        name: getFlag("--name"),
        force: hasFlag("--force"),
        symlinkClaude: !hasFlag("--no-claude-link"),
      });
      break;
    }
    case "doctor": {
      runDoctor({
        path: getPositionalPath(args, 1),
        traces: !hasFlag("--no-traces"),
        limit: getIntFlag("--limit", 200),
        harness: parseHarness(getFlag("--harness")),
        traceDir: getFlag("--dir"),
        cachePath: getFlag("--cache"),
      });
      break;
    }
    case "traces": {
      const formatRaw = getFlag("--format");
      const format = formatRaw === "markdown" ? "markdown" : "json";
      runTraces({
        path: getPositionalPath(args, 1),
        all: hasFlag("--all"),
        limit: getIntFlag("--limit", 200),
        maxItems: getIntFlag("--max-items", 12),
        harness: parseHarness(getFlag("--harness")),
        traceDir: getFlag("--dir"),
        cachePath: getFlag("--cache"),
        format,
        asSkill: getFlag("--as-skill"),
        out: getFlag("--out", "-o"),
        forceSync: hasFlag("--sync"),
      });
      break;
    }
    case "recall": {
      const query = args[1];
      if (!query || query.startsWith("-")) {
        console.error(JSON.stringify({ error: 'Missing query. Usage: reins recall "<error or topic>"' }));
        process.exit(1);
      }
      const kindRaw = getFlag("--kind");
      const kind = kindRaw === "fixes" || kindRaw === "corrections" || kindRaw === "precedents" ? kindRaw : "all";
      runRecall({
        query,
        path: getFlag("--path"),
        all: hasFlag("--all") || !getFlag("--path"),
        kind,
        limit: getIntFlag("--limit", 5),
        traceDir: getFlag("--dir"),
        cachePath: getFlag("--cache"),
        harness: parseHarness(getFlag("--harness")),
        sync: hasFlag("--sync"),
      });
      break;
    }
    case "mcp": {
      runMcpServer({
        cachePath: getFlag("--cache"),
        traceDir: getFlag("--dir"),
        defaultPath: getFlag("--path"),
      });
      break;
    }
    default:
      console.error(JSON.stringify({ error: `Unknown command: ${command}`, hint: "Run 'reins help'" }));
      process.exit(1);
  }
}

main();
