import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs';
import type { Dirent } from 'node:fs';
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import zlib from "node:zlib";
import { asRecord, parseJsonRecord } from "../schemas";
import type { JsonObject } from "../schemas";
import type {
  ErrorRecoveryArc,
  HarnessName,
  RetryLoopSignal,
  TraceEpisode,
  TraceTurnSummary,
  UserCorrection,
} from "../types";
import { sessionSignals } from "./signals";
import { openReadonlySqlite } from "./sqlite";

const HOME_DIR = homedir();
const MAX_LINES_PER_FILE = 2500;
const MAX_LINE_BYTES = 262_144; // Skip giant embedded screenshot/base64 lines without dropping later lines
const MAX_ZST_COMPRESSED_BYTES = 20 * 1024 * 1024;
const MAX_ZST_DECOMPRESSED_BYTES = 64 * 1024 * 1024;
const CHUNK_BYTES = 256 * 1024;

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/\b(sk-[A-Za-z0-9_-]{20,})\b/g, "[REDACTED_API_KEY]"],
  [/\b(github_pat_[A-Za-z0-9_]{20,})\b/g, "[REDACTED_GH_TOKEN]"],
  [/\b(gh[pousr]_[A-Za-z0-9]{20,})\b/g, "[REDACTED_GH_TOKEN]"],
  [/\b(xox[baprs]-[A-Za-z0-9-]{16,})\b/g, "[REDACTED_SLACK_TOKEN]"],
  [/\b(pypi-[A-Za-z0-9_-]{20,})\b/g, "[REDACTED_PYPI_TOKEN]"],
  [/\b(npm_[A-Za-z0-9]{20,})\b/g, "[REDACTED_NPM_TOKEN]"],
  [/Bearer\s+[A-Za-z0-9._-]{20,}/gi, "Bearer [REDACTED_TOKEN]"],
];

const SHELL_TOOLS = new Set(["Bash", "bash", "Shell", "shell", "exec", "exec_command", "run_command"]);
const POLLING_TOOLS = new Set([
  "wait",
  "wait_agent",
  "t3_background_wait",
  "mcp__t3-code__t3_background_wait",
  "task_status",
  "mcp__t3-code__task_status",
]);
const DIAGNOSTIC_ONLY_SHELL_RE =
  /^\s*(?:ls|cat|head|tail|sed\s+-n|rg|grep|find|pwd|which|git\s+status|git\s+diff|git\s+log)\b/i;
const SKILL_PATH_RE = /(?:^|[/\\"'`\s])skills?[/\\]([A-Za-z0-9._-]+)[/\\]SKILL\.md\b/gi;
const INSTRUCTION_FILE_RE =
  /(?:^|[/\\"'`\s])(?:AGENTS\.md|CLAUDE\.md|SKILL\.md|\.cursorrules|copilot-instructions\.md)\b/i;

const FLUFF_RE =
  /^(?:y|yes|yep|yeah|no|nope|ok|okay|k|sure|thanks|thank you|thx|ty|lgtm|looks good|sounds good|go ahead|do it|continue|proceed|both|approved|merge it|ship it|nice|great|awesome|cool|perfect|done)[.!?\s]*$/i;

const HARNESS_NOISE_PATTERNS: Array<RegExp> = [
  /^A message from the approved HeyAgents chat follows\./i,
  /^# HeyAgents verification\s+-/i,
  /^# Project instructions\s+## Product and implementation principles/i,
  /^Dependency links ready; staging environment copied without displaying values\.$/i,
  /^<codex_internal_context\b/i,
  /^[✔✖]\s.+?\(\d+(?:\.\d+)?ms\)\s+[✔✖]/s,
  /^raise \w+Error\([^\n]+\)\s*\n\s*\w+.*=/,
  /^M\s+\S+\s+\?\?\s+\S+/,

  /^\[T3 Code:/i,
  /^\[Historical user;/i,
  /^<t3_code_instructions>/i,
  /^<channel\b/i,
  /^<system-reminder>/i,
  /^<local-command/i,
  /^<command-name>/i,
  /^<recommended_plugins>/i,
  /^<environment_context>/i,
  /^<permissions\b/i,
  /<\/?INSTRUCTIONS>/i,
  /^<heartbeat>/i,
  /^#\s*Response annotations:/i,
  /^#?\s*AGENTS\.md instructions for\b/i,
  /^The following is the Codex agent history\b/i,
  /^You are in a side chat beside the main thread\b/i,
  /^This session is being continued from a previous conversation/i,
  /^Automation:\s/i,
  /^Act as the (?:implementation|review|research|design|test) sub-?agent\b/i,
  /^Update on pull request #\d+\b/i,
  /^Delegated task\b/i,
  /^A peer requests this edit\b/i,
  /^Reply with exactly\b/i,
  /^\[\d+\]\s+(?:tool\s+\w+\s+(?:call|result)|assistant|user):/i,
  /^Base directory for this skill:/i,
  /^<subagent_notification>/i,
  /^<in-app-browser-context\b/i,
  /^<external_browser_tabs>/i,
  /^<skill>/i,
  /^---\s*\n?\s*name:\s*[a-z0-9._-]+\s+/i,
  /^Warning:\s+truncated output\b/i,
  /^The plugin\s+"[^"]+"\s+is detected\b/i,
  /^##\s+Cross-platform receipts/i,
  /^Summarize these\b/i,
  /\bSynthetic (?:session visibility|verification) (?:test|message)\b/i,
  /\bRun the authorized\b.+\btest\b/i,
  /\bLocal revocation verification\b/i,
  /\bYou are an?\s+(?:expert|eval|grading|judge)\b/i,
];

const CORRECTION_SIGNALS_RE =
  /\b(?:no,|nope|don'?t|do not|instead|stop\s+\w+ing|never\s+\w+|wrong|actually,|not\s+that|why\s+did\s+you|why\s+is\s+there|revert|undo|use\s+\S+\s+instead|always\s+use|please\s+don'?t|without\s+\S+)\b/i;

const GENERIC_ERROR_SIGNATURES = new Set([
  "exit code 1",
  "exit code 2",
  "exit code 127",
  "script error:",
  "script error",
  "script completed",
  "command failed",
  "error",
  "failed",
]);

type ToolStatus = "pending" | "succeeded" | "failed";

interface ToolEvent {
  args?: JsonObject;
  seq: number;
  callId: string;
  toolName: string;
  inputText: string;
  outputText: string;
  status: ToolStatus;
  timestamp: string;
}

interface UserMessage {
  seq: number;
  text: string;
  timestamp: string;
}

function stableId(prefix: string, ...parts: Array<string>): string {
  const hash = createHash("sha1").update(parts.join("|")).digest("hex").slice(0, 14);
  return `${prefix}_${hash}`;
}

export function redactText(text: string, redactPaths = true): string {
  let out = text;
  if (redactPaths && HOME_DIR) {
    out = out.split(HOME_DIR).join("~");
  }
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

const CONTAINER_WORKTREE_NAMES_RE = /^(?:GitHub|Projects|Workspaces|Repos|Code)$/i;
const COMMON_REPO_SUBDIRS_RE =
  /^(?:src|lib|dist|build|out|test|tests|spec|docs|scripts|bin|pkg|cmd|app|web|cli|packages|apps|internal|config|public|assets)$/i;

function resolveT3WorktreeInfo(normalizedPath: string): { repo: string; root: string } | null {
  const m = normalizedPath.match(/^(.*?\/\.t3\/worktrees)\/([^/]+)(?:\/([^/]+))?(?:\/([^/]+))?(?:\/|$)/);
  if (!m?.[2]) {return null;}
  const [, wtBase, first, wtId, nested] = m;
  if (!wtId) {
    return { repo: first, root: `${wtBase}/${first}` };
  }
  const expandedBase = wtBase.startsWith("~/") && HOME_DIR ? `${HOME_DIR}${wtBase.slice(1)}` : wtBase;
  const legacyRoot = `${wtBase}/${first}/${wtId}`;
  const legacyExpanded = `${expandedBase}/${first}/${wtId}`;
  if (existsSync(join(legacyExpanded, ".git"))) {
    return { repo: first, root: legacyRoot };
  }
  if (nested) {
    const nestedRoot = `${legacyRoot}/${nested}`;
    const nestedExpanded = `${legacyExpanded}/${nested}`;
    if (existsSync(join(nestedExpanded, ".git"))) {
      return { repo: nested, root: nestedRoot };
    }
    if (CONTAINER_WORKTREE_NAMES_RE.test(first) && !COMMON_REPO_SUBDIRS_RE.test(nested)) {
      return { repo: nested, root: nestedRoot };
    }
  }
  return { repo: first, root: legacyRoot };
}

/**
 * Normalize worktree paths (T3 Code, Codex, Conductor, Claude Code, Cursor, Superset)
 * and encoded session folder slugs back to the canonical repo name.
 */
export function canonicalProjectName(cwd: string): string {
  if (!cwd) {return "unknown";}
  const normalized = cwd.replaceAll('\\', "/").replace(/\/+$/, "");

  const t3Worktree = resolveT3WorktreeInfo(normalized);
  if (t3Worktree) {return t3Worktree.repo;}

  const patterns: Array<RegExp> = [
    /\/\.codex\/worktrees\/[^/]+\/([^/]+)(?:\/|$)/,
    /\/\.cursor\/worktrees\/([^/]+)(?:\/|$)/,
    /\/\.superset\/projects\/([^/]+)(?:\/|$)/,
    /\/conductor\/workspaces\/([^/]+)(?:\/|$)/,
    /\/([^/]+)\/\.claude\/worktrees(?:\/|$)/,
    /\/([^/]+)\/\.worktrees(?:\/|$)/,
    /\/Documents\/GitHub\/([^/]+)(?:\/|$)/,
    /-Documents-GitHub-([A-Za-z0-9._-]+?)(?:--)?$/,
    /-conductor-workspaces-([A-Za-z0-9._-]+?)(?:-[a-z0-9]+(?:-v\d+)?)?(?:--)?$/,
    /-\.superset-projects-([A-Za-z0-9._-]+?)(?:--)?$/,
  ];
  for (const re of patterns) {
    const match = normalized.match(re);
    if (match?.[1]) {return match[1];}
  }

  const base = basename(normalized);
  return base || "unknown";
}

const WORKTREE_PATTERNS: Array<RegExp> = [
  /\/\.codex\/worktrees\/[^/]+\/([^/]+)(?:\/|$)/,
  /\/\.cursor\/worktrees\/([^/]+)(?:\/|$)/,
  /\/\.superset\/projects\/([^/]+)(?:\/|$)/,
  /\/conductor\/workspaces\/([^/]+)(?:\/|$)/,
  /\/([^/]+)\/\.claude\/worktrees(?:\/|$)/,
  /\/([^/]+)\/\.worktrees(?:\/|$)/,
];

function extractWorktreeRepoName(cwd: string): string | null {
  const normalized = cwd.replaceAll('\\', "/").replace(/\/+$/, "");
  const t3Worktree = resolveT3WorktreeInfo(normalized);
  if (t3Worktree) {return t3Worktree.repo;}
  for (const re of WORKTREE_PATTERNS) {
    const match = normalized.match(re);
    if (match?.[1]) {return match[1];}
  }
  return null;
}

export function matchesTargetRepo(episode: Pick<TraceEpisode, "project" | "cwd">, targetDir: string): boolean {
  const targetAbs = resolve(targetDir).replaceAll('\\', "/").replace(/\/+$/, "");
  const targetName = canonicalProjectName(targetAbs).toLowerCase();

  if (episode.cwd) {
    const expanded = (episode.cwd.startsWith("~") ? `${HOME_DIR}${episode.cwd.slice(1)}` : episode.cwd)
      .replaceAll('\\', "/")
      .replace(/\/+$/, "");
    if (expanded === targetAbs || expanded.startsWith(`${targetAbs}/`)) {return true;}

    const worktreeRepo = extractWorktreeRepoName(expanded);
    if (worktreeRepo && worktreeRepo.toLowerCase() === targetName) {return true;}

    // Concrete non-worktree checkout in a different directory must NOT match by basename alone.
    return false;
  }

  return episode.project.toLowerCase() === targetName;
}

export function isHarnessNoise(text: string): boolean {
  for (const pattern of HARNESS_NOISE_PATTERNS) {
    if (pattern.test(text)) {return true;}
  }
  return false;
}

/**
 * SelfTune-inspired eligibility gate: drops conversational fluff, inter-agent relays,
 * harness wrappers, response annotations, and synthetic eval prompts.
 */
export function isIntentEligible(rawText: string): boolean {
  const text = rawText.trim();
  if (text.length < 12) {return false;}
  if (FLUFF_RE.test(text)) {return false;}
  if (isHarnessNoise(text)) {return false;}
  // Drop raw JSON dumps or pure code/diff pastes masquerading as user prompts.
  if (text.startsWith("{") && text.endsWith("}")) {return false;}
  if (text.startsWith("diff --git ")) {return false;}
  return true;
}

/**
 * Unwrap Codex JS-repl wrappers like `text(await tools.exec_command({cmd:"..."}))`
 * into the actual inner shell command so fixes read cleanly.
 */
export function unwrapCodexInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {return "";}

  // Never attribute a batch's result to just its first command. Only unwrap literal
  // shell helpers, never execute trace code or infer the behavior of arbitrary helpers.
  const helper = trimmed.match(
    /^await\s+eval\(load\((["'])(?:sh|shell|run|cmd|exec|)\1\)\)\(\s*(["'`])([\s\S]*?)\2\s*\)\s*;?$/,
  );
  if (helper && !helper[3].includes(helper[2]) && !helper[3].includes("${"))
    {return helper[3].replaceAll(String.raw`\n`, "\n").trim();}
  if ((trimmed.match(/\bexec_command\s*\(/g)?.length ?? 0) !== 1 || /tools\.write_stdin\s*\(/.test(trimmed))
    {return trimmed;}
  const literal = trimmed.match(
    /exec_command\s*\(\s*\{[^{}]*?(?:\b|["'])cmd["']?\s*:\s*(["'`])((?:\\[\s\S]|(?!\1)[^\\])*)\1\s*[,}]/,
  );
  if (literal && !(literal[1] === "`" && literal[2].includes("${")))
    {return literal[2].replaceAll(/\\(n|["'`\\])/g, (_, c: string) => (c === "n" ? "\n" : c)).trim();}

  return trimmed;
}

function tryExtractEnvelopeJson(candidate: string): { text: string; exitCode: number | null } | null {
  const trimmed = candidate.trim();
  if (!((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]")))) {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    const inspectObj = (value: unknown): { text: string; exitCode: number | null } | null => {
      const obj = asRecord(value);
      if (!obj) {return null;}
      if (typeof obj.output === "string") {
        const code = typeof obj.exit_code === "number" ? obj.exit_code : null;
        return { text: obj.output, exitCode: code };
      }
      if (typeof obj.value === "object" && obj.value !== null) {
        return inspectObj(obj.value);
      }
      return null;
    };

    if (Array.isArray(parsed)) {
      let firstOk: { text: string; exitCode: number | null } | null = null;
      for (const entry of parsed) {
        if (typeof entry !== "object" || entry === null) {continue;}
        const found = inspectObj(entry);
        if (!found) {continue;}
        if (found.exitCode !== null && found.exitCode !== 0) {return found;}
        if (!firstOk) {firstOk = found;}
      }
      return firstOk;
    }

    if (typeof parsed === "object" && parsed !== null) {
      return inspectObj(parsed);
    }
  } catch {
    // not valid JSON
  }
  return null;
}

/**
 * Unwrap Codex JSON tool output envelopes (`{exit_code, output, chunk_id}`),
 * Codex JS-repl `Script completed / Output:` blocks, or structured text arrays.
 */
export function unwrapToolOutput(raw: unknown): { text: string; exitCode: number | null } {
  if (raw === null || raw === undefined) {return { text: "", exitCode: null };}

  let str: string;
  if (typeof raw === "string") {
    str = raw;
  } else if (Array.isArray(raw)) {
    const parts: Array<string> = [];
    let bestFailure: { text: string; exitCode: number | null } | null = null;
    let firstEnvelope: { text: string; exitCode: number | null } | null = null;
    for (const item of raw) {
      const text =
        typeof item === "string"
          ? item
          : typeof item === "object" && item !== null && "text" in item
            ? String(asRecord(item)?.text ?? "")
            : "";
      if (!text) {continue;}
      parts.push(text);
      const env = tryExtractEnvelopeJson(text);
      if (env) {
        if (env.exitCode !== null && env.exitCode !== 0 && !bestFailure) {bestFailure = env;}
        if (!firstEnvelope) {firstEnvelope = env;}
      }
    }
    if (bestFailure) {return bestFailure;}
    str = parts.join("\n");
    if (firstEnvelope && !/^Script failed\b/i.test(str.trim())) {
      return firstEnvelope;
    }
  } else if (typeof raw === "object") {
    const obj = asRecord(raw) ?? {};
    if (typeof obj.output === "string") {
      const code = typeof obj.exit_code === "number" ? obj.exit_code : null;
      return { text: obj.output, exitCode: code };
    }
    str = JSON.stringify(raw);
  } else {
    str = String(raw);
  }

  const trimmed = str.trim();
  const direct = tryExtractEnvelopeJson(trimmed);
  if (direct) {return direct;}

  // Codex JS-repl wrapper: "Script completed\nWall time ...\nOutput:\n{...}" or "Script failed\n...\nOutput:\nScript error:\n..."
  const outputMarker = trimmed.match(/^Script (?:completed|failed)\b[\s\S]*?\bOutput:\s*\n([\s\S]+)$/i);
  if (outputMarker?.[1]) {
    const body = outputMarker[1].trim();
    const nested = tryExtractEnvelopeJson(body);
    if (nested) {return nested;}
    if (/^Script failed\b/i.test(trimmed)) {
      return { text: body.replace(/^Script error:\s*/i, "").trim(), exitCode: 1 };
    }
  }

  // Fallback for multi-line JSON envelopes embedded after Output:
  const embeddedExit = trimmed.match(/"exit_code"\s*:\s*([1-9]\d*)/);
  if (embeddedExit?.[1]) {
    const code = Number.parseInt(embeddedExit[1], 10);
    const outField = trimmed.match(/"output"\s*:\s*"((?:[^"\\]|\\.)*)"/);
    const decoded = outField?.[1] ? outField[1].replaceAll(String.raw`\n`, "\n").replaceAll(String.raw`\"`, '"') : trimmed;
    return { text: decoded, exitCode: code };
  }

  // Codex plain-text envelope: "Process exited with code 1\nOutput:\n..."
  const exitMatch = trimmed.match(/Process exited with code (\d+)/i);
  const exitCode = exitMatch?.[1] ? Number.parseInt(exitMatch[1], 10) : /^Script failed\b/i.test(trimmed) ? 1 : null;
  return { text: trimmed, exitCode };
}

/**
 * Extract the real diagnostic line from a tool error output.
 * Returns null if the output only contains generic non-actionable noise ("Exit code 1", "Script error:").
 */
export function extractErrorSignature(rawOutput: string): string | null {
  const { text } = unwrapToolOutput(rawOutput);
  const cleaned = text
    .replaceAll(/<tool_use_error>([\s\S]*?)<\/tool_use_error>/gi, "$1")
    .replaceAll('\r\n', "\n")
    .trim();
  if (!cleaned) {return null;}

  const lines = cleaned
    .split("\n")
    .map((line) => line.trim())
    .filter(
      (line) =>
        line.length > 0 && !line.startsWith("Warning: truncated output") && !line.startsWith("Total output lines:"),
    );

  const strongPatterns: Array<RegExp> = [
    /\b(?:Error|TypeError|SyntaxError|ReferenceError|RangeError|AssertionError|ModuleNotFoundError|ImportError|ValueError|RuntimeError|OSError):/i,
    /\bfatal:/i,
    /\bCannot find module\b/i,
    /\bcommand not found\b/i,
    /\bNo such file or directory\b/i,
    /\bPermission denied\b/i,
    /\berror\[E\d+\]:/i,
    /\berror TS\d+:/i,
    /\b(?:ENOENT|EACCES|EADDRINUSE|ECONNREFUSED)\b/,
    /^FAIL\s+\S+/,
    /\bFile has been modified since read\b/i,
    /\bHTTP Error \d{3}\b/i,
    /\bnon-fast-forward\b/i,
    /\bmerge conflict\b/i,
    /\bare stale\b/i,
    /\bapply_patch verification failed\b/i,
    /\bPermission for this action was denied\b/i,
    /\bvalidation error for\b/i,
    /\bdiagnostics increased\b/i,
    /\bPlaywright\b.+\b(?:deadline|timeout|exceeded)\b/i,
    /\btimed out after\b/i,
    /\bunable to fetch from\b/i,
  ];

  // Prefer the terminal Python exception over a generic Traceback header.
  if (lines.some((line) => line.startsWith("Traceback (most recent call last):"))) {
    const cause = lines.findLast((line) => /^[\w.]+(?:Error|Exception):/.test(line));
    if (cause) {return cause.slice(0, 220);}
  }
  for (const line of lines) {
    if (GENERIC_ERROR_SIGNATURES.has(line.toLowerCase())) {continue;}
    if (strongPatterns.some((re) => re.test(line))) {
      return line.slice(0, 220);
    }
  }

  // Second pass: prefer lines containing explicit failure vocabulary over generic stdout headers.
  const softErrorRe =
    /\b(?:error|failed|failure|exception|denied|rejected|invalid|missing|not found|cannot|unexpected|conflict|panic|traceback|refused|timed out|broken|mismatch|unrecognized|unknown option)\b/i;
  for (const line of lines) {
    const lower = line.toLowerCase();
    if (GENERIC_ERROR_SIGNATURES.has(lower)) {continue;}
    if (
      /^(?:exit code|process exited with code|wall time|script completed|script failed|chunk_id|session_id|output:|>\s+\S|free bytes:)/i.test(
        line,
      )
    ) {
      continue;
    }
    if (line.length >= 16 && softErrorRe.test(line)) {
      return line.slice(0, 220);
    }
  }

  return null;
}

const HEAD_PRESERVE_LINES = 100;

interface BoundedReadResult {
  lines: Array<string>;
  stableMtimeMs: number; // 0 when file changed mid-read so caller does not cache a stale snapshot
}

// Retain only skill names when long Codex traces evict the middle of the session.
function collectEvicted(line: string, skills?: Set<string>) {
  if (!skills || !/SKILL\.md|<skill>/i.test(line)) {return;}
  const rec = parseJsonRecord(line);
  const p = asRecord(rec?.payload);
  if (rec?.type !== "response_item" || !p) {return;}
  if (p.type === "message" && p.role === "user") {
    for (const name of extractSkillsFromUserText(unwrapToolOutput(p.content).text)) {skills.add(name);}
  }
  if ((p.type === "function_call" || p.type === "custom_tool_call") && typeof p.name === "string") {
    for (const name of extractSkillsFromTool(p.name, String(p.input ?? p.arguments ?? ""))) {skills.add(name);}
  }
}
function readBoundedLinesFromText(text: string, skills?: Set<string>): Array<string> {
  const head: Array<string> = [];
  const tailBudget = Math.max(100, MAX_LINES_PER_FILE - HEAD_PRESERVE_LINES);
  const tailRing: Array<string> = [];
  let tailWriteIdx = 0;
  let tailCount = 0;

  let start = 0;
  while (start <= text.length) {
    const nl = text.indexOf("\n", start);
    const end = nl === -1 ? text.length : nl;
    const len = end - start;
    if (len > 0 && len <= MAX_LINE_BYTES) {
      const line = text.slice(start, end);
      if (head.length < HEAD_PRESERVE_LINES) {
        head.push(line);
      } else {
        if (tailRing.length < tailBudget) {
          tailRing.push(line);
        } else {
          collectEvicted(tailRing[tailWriteIdx], skills);
          tailRing[tailWriteIdx] = line;
          tailWriteIdx = (tailWriteIdx + 1) % tailBudget;
        }
        tailCount++;
      }
    }
    if (nl === -1) {break;}
    start = nl + 1;
  }

  if (tailCount <= tailBudget) {
    return [...head, ...tailRing];
  }
  return [...head, ...tailRing.slice(tailWriteIdx), ...tailRing.slice(0, tailWriteIdx)];
}

function readBoundedLinesOnce(filePath: string, skills?: Set<string>): Array<string> {
  if (filePath.endsWith(".zst")) {
    try {
      const zstdFn = zlib.zstdDecompressSync;
      if (typeof zstdFn !== "function") {return [];}
      const st = statSync(filePath);
      if (st.size <= 0 || st.size > MAX_ZST_COMPRESSED_BYTES) {return [];}
      const raw = readFileSync(filePath);
      const decompressed = Buffer.from(zstdFn(raw, { maxOutputLength: MAX_ZST_DECOMPRESSED_BYTES })).toString("utf8");
      return readBoundedLinesFromText(decompressed, skills);
    } catch {
      return [];
    }
  }

  let fd: number | null = null;
  try {
    fd = openSync(filePath, "r");
    const head: Array<string> = [];
    const tailBudget = Math.max(100, MAX_LINES_PER_FILE - HEAD_PRESERVE_LINES);
    const tailRing: Array<string> = [];
    let tailWriteIdx = 0;
    let tailCount = 0;

    const pushLine = (line: string): void => {
      if (head.length < HEAD_PRESERVE_LINES) {
        head.push(line);
        return;
      }
      if (tailRing.length < tailBudget) {
        tailRing.push(line);
      } else {
        collectEvicted(tailRing[tailWriteIdx], skills);
        tailRing[tailWriteIdx] = line;
        tailWriteIdx = (tailWriteIdx + 1) % tailBudget;
      }
      tailCount++;
    };

    const buf = Buffer.allocUnsafe(CHUNK_BYTES);
    let carry = "";
    let skippingLongLine = false;

    while (true) {
      const bytesRead = readSync(fd, buf, 0, CHUNK_BYTES, null);
      if (bytesRead <= 0) {break;}
      const chunk = buf.subarray(0, bytesRead).toString("utf8");
      const parts = (carry + chunk).split("\n");
      carry = parts.pop() ?? "";

      for (const part of parts) {
        if (skippingLongLine) {
          skippingLongLine = false;
          continue;
        }
        if (part.length <= MAX_LINE_BYTES) {
          pushLine(part);
        }
      }

      if (carry.length > MAX_LINE_BYTES) {
        carry = "";
        skippingLongLine = true;
      }
    }

    if (!skippingLongLine && carry.length > 0 && carry.length <= MAX_LINE_BYTES) {
      pushLine(carry);
    }

    if (tailCount <= tailBudget) {
      return [...head, ...tailRing];
    }
    return [...head, ...tailRing.slice(tailWriteIdx), ...tailRing.slice(0, tailWriteIdx)];
  } catch {
    return [];
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function readBoundedLines(filePath: string, skills?: Set<string>): BoundedReadResult {
  for (let attempt = 0; attempt < 2; attempt++) {
  let beforeMtime: number;
  let beforeSize: number;
    try {
      const stBefore = statSync(filePath);
      beforeMtime = stBefore.mtimeMs;
      beforeSize = stBefore.size;
    } catch {
      return { lines: [], stableMtimeMs: 0 };
    }

    skills?.clear();
    const lines = readBoundedLinesOnce(filePath, skills);

    try {
      const stAfter = statSync(filePath);
      if (stAfter.mtimeMs === beforeMtime && stAfter.size === beforeSize) {
        return { lines, stableMtimeMs: beforeMtime };
      }
    } catch {
      return { lines, stableMtimeMs: 0 };
    }

    if (attempt === 1) {
      // File kept mutating during both reads — return parsed lines without stamping a current cache mtime.
      return { lines, stableMtimeMs: 0 };
    }
  }
  return { lines: [], stableMtimeMs: 0 };
}

function looksLikeShellError(toolName: string, outputText: string): boolean {
  if (!SHELL_TOOLS.has(toolName)) {
    return false;
  }
  const head = outputText.slice(0, 1200);
  if (/^Script completed\b/i.test(head.trim())) {return false;}
  return (
    /^(?:Error|TypeError|SyntaxError|ReferenceError|ModuleNotFoundError|Traceback|fatal:|FAIL\s)/m.test(head) ||
    /\b(?:Cannot find module|command not found|fatal: the remote end hung up unexpectedly|MCP app actions are stale|Build failed with \d+ error)\b/i.test(
      head,
    )
  );
}

function summarizeToolInput(toolName: string, input: JsonObject): string {
  if (SHELL_TOOLS.has(toolName)) {
    return String(input.command ?? input.CommandLine ?? input.cmd ?? input.code ?? "");
  }
  if (toolName === "Skill" || toolName === "skill") {
    return String(input.skill ?? input.name ?? "");
  }
  if (
    /^(?:Read|read|read_file|view_file|Write|write|write_file|write_to_file|Edit|edit|StrReplace|edit_file|replace_file_content|multi_replace_file_content)$/.test(
      toolName,
    )
  ) {
    return String(input.file_path ?? input.filePath ?? input.path ?? input.Path ?? input.TargetFile ?? input.AbsolutePath ?? "");
  }
  if (toolName === "apply_patch") {
    return String(input.patchText ?? input.patch ?? "");
  }
  if (toolName === "Grep" || toolName === "Glob" || toolName === "grep" || toolName === "glob") {
    return `${String(input.pattern ?? input.glob_pattern ?? "")} ${String(input.path ?? input.filePath ?? input.target_directory ?? "")}`.trim();
  }
  return JSON.stringify(input).slice(0, 240);
}

function extractSkillsFromUserText(rawText: string): Array<string> {
  const found = new Set<string>();
  const trimmed = rawText.trim();

  // Codex native `<skill><name>foo</name>...</skill>` injection
  for (const m of trimmed.matchAll(/<skill>[\s\S]{0,120}?<name>\s*([a-zA-Z0-9._-]+)\s*<\/name>/gi)) {
    const name = m[1]?.toLowerCase();
    if (name) {found.add(name);}
  }

  // Raw SKILL.md YAML frontmatter injected as a user message (`---\nname: foo\ndescription: ...`)
  const fm = trimmed.match(/^---\s*\n?\s*name:\s*([a-zA-Z0-9._-]+)\s+description:/i);
  if (fm?.[1]) {
    found.add(fm[1].toLowerCase());
  }

  // Claude Code `Base directory for this skill: .../skills/<name>`
  const baseDir = trimmed.match(/^Base directory for this skill:[^\n]*[/\\]skills?[/\\]([a-zA-Z0-9._-]+)/i);
  if (baseDir?.[1]) {
    found.add(baseDir[1].toLowerCase());
  }

  return [...found];
}

function extractSkillsFromTool(toolName: string, inputText: string): Array<string> {
  const found = new Set<string>();
  if ((toolName === "Skill" || toolName === "skill") && inputText.trim()) {
    const clean = inputText.trim().replace(/^\/+/, "").split(/[\s:]/)[0]?.toLowerCase();
    if (clean && /^[a-z0-9._-]+$/.test(clean)) {
      found.add(clean);
    }
  }
  for (const match of inputText.matchAll(SKILL_PATH_RE)) {
    const skillName = match[1]?.toLowerCase();
    if (skillName) {found.add(skillName);}
  }
  return [...found];
}

function extractRollbackSegment(toolName: string, inputText: string): string | null {
  if (!SHELL_TOOLS.has(toolName)) {return null;}
  // Strip heredoc bodies so inline python/markdown/scripts mentioning git never trigger false rollbacks.
  const withoutHeredocs = inputText.replaceAll(/<<-?['"]?([A-Za-z0-9_]+)['"]?[\s\S]*?(?:\n\1\b|$)/g, "");
  // Skip routine branch-prep housekeeping (`git restore ... && git switch/merge/push`).
  const hasBranchHousekeeping = /\bgit\s+(?:switch|merge|push)\b/i.test(withoutHeredocs);
  const segments = withoutHeredocs.split(/(?:&&|\|\||;|\n)/);

  for (const rawSeg of segments) {
    const seg = rawSeg.trim().replace(/^(?:set\s+-[a-z]+\s+|env\s+\S+\s+)*/i, "");
    if (!/^git\b/i.test(seg)) {continue;}

    // 1. `git revert <commit>` (excluding `--abort`/`--continue`)
    if (/^git\s+(?:-C\s+\S+\s+)?revert\b/i.test(seg) && !/--(?:abort|continue|skip|quit)\b/i.test(seg)) {
      return seg;
    }

    // 2. `git reset --hard` to a local revision (exclude syncing to remote tracking branches like origin/master)
    if (/^git\s+(?:-C\s+\S+\s+)?reset\s+--hard\b/i.test(seg)) {
      const target =
        seg
          .replace(/^git\s+(?:-C\s+\S+\s+)?reset\s+--hard\s*/i, "")
          .trim()
          .split(/\s+/)[0] ?? "";
      if (!target || !/^(?:origin|upstream|WellDunDun|FETCH_HEAD)\b/i.test(target)) {
        return seg;
      }
      continue;
    }

    // 3. `git checkout -- <file>` (discarding local edits; exclude generated/lockfile/config cleanup or branch housekeeping)
    if (/^git\s+(?:-C\s+\S+\s+)?checkout\s+--\s+\S+/i.test(seg)) {
      if (hasBranchHousekeeping) {continue;}
      if (/(?:_generated\/|package-lock\.json|pnpm-lock\.yaml|bun\.lock|electron\/config\.json)/i.test(seg)) {continue;}
      return seg;
    }

    // 4. `git restore <file>` discarding working-tree changes (exclude `--staged`-only, `--source=` conflict resolution, generated artifacts, or branch housekeeping)
    if (/^git\s+(?:-C\s+\S+\s+)?restore\b/i.test(seg)) {
      if (hasBranchHousekeeping) {continue;}
      if (/\s--staged\b/i.test(seg) && !/\s--worktree\b/i.test(seg)) {continue;}
      if (/\s--source(?:=|\s+)/i.test(seg)) {continue;}
      if (/(?:_generated\/|package-lock\.json|pnpm-lock\.yaml|bun\.lock|electron\/config\.json)/i.test(seg)) {continue;}
      return seg;
    }
  }

  return null;
}

function detectRetryLoops(
  sessionId: string,
  harness: HarnessName,
  project: string,
  events: Array<ToolEvent>,
  redactPaths: boolean,
): Array<RetryLoopSignal> {
  const groups = new Map<
    string,
    {
      count: number;
      first: ToolEvent;
      sig: string;
    }
  >();

  for (const ev of events) {
    if (ev.status !== "failed") {continue;}
    if (POLLING_TOOLS.has(ev.toolName)) {continue;}
    const rawSig = extractErrorSignature(ev.outputText);
    const trimmedInput = ev.inputText.trim();
    if (!rawSig && !trimmedInput) {continue;}

    const normKey = rawSig
      ? `${ev.toolName.toLowerCase()}|err:${rawSig
          .toLowerCase()
          .replaceAll(/\b\d+\b/g, "<n>")
          .replaceAll(/\s+/g, " ")
          .slice(0, 90)}`
      : `${ev.toolName.toLowerCase()}|cmd:${trimmedInput.toLowerCase().replaceAll(/\s+/g, " ").slice(0, 90)}`;

    const existing = groups.get(normKey);
    if (!existing) {
      groups.set(normKey, {
        count: 1,
        first: ev,
        sig: rawSig ?? `Repeated command failure: ${trimmedInput.slice(0, 120)}`,
      });
    } else {
      existing.count++;
    }
  }

  const loops: Array<RetryLoopSignal> = [];
  for (const [key, g] of groups.entries()) {
    if (g.count < 3) {continue;}
    loops.push({
      loop_id: stableId("loop", sessionId, key),
      session_id: sessionId,
      harness,
      project,
      timestamp: g.first.timestamp,
      tool_name: g.first.toolName,
      command_snippet: redactText(g.first.inputText.replaceAll(/\s+/g, " ").trim(), redactPaths).slice(0, 180),
      error_signature: redactText(g.sig, redactPaths).slice(0, 200),
      repeat_count: g.count,
    });
  }

  loops.sort((a, b) => b.repeat_count - a.repeat_count);
  return loops;
}

function buildTimelineTurns(
  events: Array<ToolEvent>,
  userMessages: Array<UserMessage>,
  assistantMessages: Array<{ seq: number; text: string }>,
  redactPaths: boolean,
): Array<TraceTurnSummary> {
  type ChronItem =
    | { seq: number; kind: "user"; msg: UserMessage }
    | { seq: number; kind: "assistant"; text: string }
    | { seq: number; kind: "tool"; ev: ToolEvent };

  const merged: Array<ChronItem> = [
    ...userMessages.map((msg) => ({ seq: msg.seq, kind: "user" as const, msg })),
    ...assistantMessages.map((msg) => ({ seq: msg.seq, kind: "assistant" as const, text: msg.text })),
    ...events.map((ev) => ({ seq: ev.seq, kind: "tool" as const, ev })),
  ].sort((a, b) => a.seq - b.seq);

  const turns: Array<TraceTurnSummary> = [];
  let sawFirstUser = false;

  for (const item of merged) {
    if (item.kind === "user") {
      const injectedSkills = extractSkillsFromUserText(item.msg.text);
      if (injectedSkills.length > 0) {
        turns.push({
          role: "assistant",
          kind: "skill",
          text: `Loaded skill ${injectedSkills.join(", ")}`,
        });
        continue;
      }
      const cleaned = item.msg.text.replaceAll(/\s+/g, " ").trim();
      if (!cleaned || isHarnessNoise(cleaned)) {continue;}
      if (!sawFirstUser || isIntentEligible(cleaned)) {
        sawFirstUser = true;
        turns.push({
          role: "user",
          kind: "message",
          text: redactText(cleaned, redactPaths).slice(0, 800),
        });
      }
      continue;
    }

    if (item.kind === "assistant") {
      const cleaned = item.text.replaceAll(/\s+/g, " ").trim();
      if (!cleaned || isHarnessNoise(cleaned)) {continue;}
      turns.push({
        role: "assistant",
        kind: "message",
        text: redactText(cleaned, redactPaths).slice(0, 800),
      });
      continue;
    }

    const ev = item.ev;
    const cmd = redactText(ev.inputText.replaceAll(/\s+/g, " ").trim(), redactPaths).slice(0, 500);
    if (ev.status === "succeeded") {
      const skills = extractSkillsFromTool(ev.toolName, ev.inputText);
      if (skills.length > 0) {
        turns.push({
          role: "assistant",
          kind: "skill",
          text: `Loaded skill ${skills.join(", ")} via ${ev.toolName}(${cmd})`,
          tool_name: ev.toolName,
          tool_input: cmd,
          tool_output: "OK",
        });
        continue;
      }

      if (INSTRUCTION_FILE_RE.test(ev.inputText)) {
        turns.push({
          role: "assistant",
          kind: "instruction",
          text: `Read instruction file via ${ev.toolName}(${cmd})`,
          tool_name: ev.toolName,
          tool_input: cmd,
          tool_output: "OK",
        });
        continue;
      }
    }

    if (ev.status === "failed") {
      const sig = redactText(extractErrorSignature(ev.outputText) ?? "command failed", redactPaths).slice(0, 400);
      turns.push({
        role: "assistant",
        kind: "tool_fail",
        text: `${ev.toolName}(${cmd}) -> FAIL: ${sig}`,
        tool_name: ev.toolName,
        tool_input: cmd,
        tool_output: `FAIL: ${sig}`,
      });
    } else if (ev.status === "succeeded") {
      const briefOut = redactText(ev.outputText.replaceAll(/\s+/g, " ").trim(), redactPaths).slice(0, 240);
      turns.push({
        role: "assistant",
        kind: "tool_ok",
        text: `${ev.toolName}(${cmd}) -> OK`,
        tool_name: ev.toolName,
        tool_input: cmd,
        tool_output: briefOut ? `OK: ${briefOut}` : "OK",
      });
    }
  }

  if (turns.length <= 400) {return turns;}
  return [...turns.slice(0, 40), ...turns.slice(-360)];
}

const FILE_PATH_TOOLS = new Set([
  "Read",
  "read",
  "read_file",
  "view_file",
  "Write",
  "write",
  "write_file",
  "write_to_file",
  "Edit",
  "edit",
  "StrReplace",
  "edit_file",
  "replace_file_content",
  "multi_replace_file_content",
]);

function extractFilesFromTool(toolName: string, inputText: string): Array<string> {
  if (FILE_PATH_TOOLS.has(toolName)) {
    return inputText ? [inputText] : [];
  }
  const matches = inputText.match(
    /(?<![\w.-])(?:[\w.-]+\/)+[\w.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|cts|py|rs|go|md|json|yml|yaml|toml)/g,
  );
  return matches ? [...new Set(matches)].slice(0, 6) : [];
}

function operation(cmd: string) {
  const words = cmd.split(/\s+/);
  const size = /^(npm|bun|pnpm|yarn|cargo|go|git|python3?|node|npx|deno)$/.test(words[0])
    ? words[1] === "run" || words[1] === "-m"
      ? 3
      : 2
    : 1;
  return words
    .slice(0, size)
    .join(" ")
    .replace(/^(?:npm|pnpm|bun|yarn) run /, "run ");
}
function patchTarget(input: string) {
  return input.match(/\*\*\* (?:Update|Add|Delete) File: ([^\n\\]+)/)?.[1]?.trim();
}
const MUTATING_FILE_TOOLS = new Set([
  "Edit",
  "edit",
  "StrReplace",
  "edit_file",
  "replace_file_content",
  "multi_replace_file_content",
  "Write",
  "write",
  "write_file",
  "write_to_file",
  "apply_patch",
  "NotebookEdit",
]);

interface VerifiedRecoveryMatch {
  toolName: string;
  inputText: string;
  outputText: string;
}

function encodingFallback(input: string) {
  if (!/\bencodeURIComponent\s*\(/.test(input) || /\b(?:TextEncoder|btoa)\s*\(/.test(input)) {return null;}
  if (/\bb64decode\s*\(/.test(input) && /charCodeAt\s*\(/.test(input))
    {return "encodeURIComponent → Base64 → Python base64.b64decode";}
  if (/\bunquote\s*\(/.test(input)) {return "encodeURIComponent → Python urllib.parse.unquote";}
  return null;
}

export function findVerifiedRecovery(
  events: Array<ToolEvent>,
  failedIdx: number,
  rawSig: string,
): VerifiedRecoveryMatch | null {
  const failed = events[failedIdx];
  if (!failed || POLLING_TOOLS.has(failed.toolName)) {return null;}

  const isFailedShell = SHELL_TOOLS.has(failed.toolName);

  const failedInputTrimmed = failed.inputText.trim();
  const isStaleReadError = /file has been modified since read/i.test(rawSig);
  const windowEnd = Math.min(events.length, failedIdx + 17);

  let interveningMutation: ToolEvent | null = null;

  for (let j = failedIdx + 1; j < windowEnd; j++) {
    const candidate = events[j];
    // Require a completed, terminal success — ignore pending, failed, or async polling calls.
    if (!candidate || candidate.status !== "succeeded" || POLLING_TOOLS.has(candidate.toolName)) {continue;}
    const trimmedInput = candidate.inputText.trim();
    if (!trimmedInput) {continue;}

    // Screenshots diagnose a failed scroll. Require a successful scroll on the same tab.
    if (failed.toolName.endsWith("__computer") && /"action"\s*:\s*"scroll"/.test(failedInputTrimmed)) {
      const tab = failedInputTrimmed.match(/"tabId"\s*:\s*("[^"]+"|\d+)/)?.[1];
      if (!tab || trimmedInput.match(/"tabId"\s*:\s*("[^"]+"|\d+)/)?.[1] !== tab) {continue;}
      const scroll = trimmedInput.match(/\.(scrollTo|scrollBy|scrollIntoView)\s*\(/);
      if (scroll && /"action"\s*:\s*"javascript_exec"/.test(trimmedInput)) {
        return {
          toolName: candidate.toolName,
          inputText: `javascript_exec: ${scroll[1]}() on same tab`,
          outputText: candidate.outputText,
        };
      }
      if (!/"action"\s*:\s*"scroll"/.test(trimmedInput)) {continue;}
    }

    // A typeof probe is not a replacement for a missing JS encoding primitive.
    if (failed.toolName === "exec" && /^ReferenceError: (TextEncoder|btoa) is not defined/.test(rawSig)) {
      const method = candidate.toolName === "exec" && encodingFallback(trimmedInput);
      if (method) {return { toolName: "exec", inputText: method, outputText: candidate.outputText };}
      continue;
    }

    // Allow Read on the same file when Write/Edit failed with "File has been modified since read".
    if (isStaleReadError && candidate.toolName === "Read" && trimmedInput === failedInputTrimmed) {
      return { toolName: candidate.toolName, inputText: candidate.inputText, outputText: candidate.outputText };
    }

    const target = patchTarget(failedInputTrimmed);
    if (target) {
      if (
        candidate.toolName === failed.toolName &&
        target === patchTarget(trimmedInput) &&
        trimmedInput !== failedInputTrimmed
      )
        {return candidate;}
      continue;
    }
    if (/(?:node_repl__js|js_repl)$/.test(failed.toolName)) {
      const fn = failedInputTrimmed.match(/([\w.]+)\s*\(/)?.[1];
      if (
        fn &&
        candidate.toolName === failed.toolName &&
        trimmedInput !== failedInputTrimmed &&
        trimmedInput.match(/([\w.]+)\s*\(/)?.[1] === fn
      )
        {return candidate;}
      continue;
    }
    if (isFailedShell) {
      if (MUTATING_FILE_TOOLS.has(candidate.toolName) || patchTarget(trimmedInput)) {
        interveningMutation = candidate;
        continue;
      }
      if (!SHELL_TOOLS.has(candidate.toolName) || /tools\.(?:write_stdin|wait)\(/.test(trimmedInput)) {continue;}
      if (trimmedInput === failedInputTrimmed) {
        if (interveningMutation)
          {return {
            ...candidate,
            inputText: `${interveningMutation.toolName}(${interveningMutation.inputText.trim()}) -> ${trimmedInput}`,
          };}
        continue;
      }
      const last = trimmedInput.split(/\s*&&\s*/).at(-1) ?? "";
      if (DIAGNOSTIC_ONLY_SHELL_RE.test(last) || /(?:^|\s)(?:--help|-h|--version|--dry-run)\b/.test(last)) {continue;}
      if (operation(last) === operation(failedInputTrimmed) && !/[;|\n]/.test(last)) {return candidate;}
      if (
        /^(?:(?:npm|pnpm|bun|yarn|cargo|pip3?) (?:run )?(?:build|install|add|generate|compile)|make|git config)\b/.test(
          trimmedInput,
        )
      )
        {interveningMutation = candidate;}
      continue;
    }

    // For non-shell tools, require the same tool succeeding on a related/updated input.
    if (candidate.toolName === failed.toolName && trimmedInput !== failedInputTrimmed) {
      return { toolName: candidate.toolName, inputText: candidate.inputText, outputText: candidate.outputText };
    }
  }

  return null;
}

function buildRecoveriesAndCorrections(
  sessionId: string,
  harness: HarnessName,
  project: string,
  events: Array<ToolEvent>,
  userMessages: Array<UserMessage>,
  redactPaths: boolean,
  config: SteeringConfig,
): { recoveries: Array<ErrorRecoveryArc>; corrections: Array<UserCorrection> } {
  const recoveries: Array<ErrorRecoveryArc> = [];
  const seenArcKeys = new Set<string>();

  for (let i = 0; i < events.length; i++) {
    const failed = events[i];
    if (!failed || failed.status !== "failed") {continue;}

    const rawSig = extractErrorSignature(failed.outputText);
    if (!rawSig) {continue;}

    const recovery = findVerifiedRecovery(events, i, rawSig);
    if (!recovery) {continue;}

    const sig = redactText(rawSig, redactPaths);
    const failedIn = redactText(failed.inputText, redactPaths).slice(0, 320);
    const fullInput = redactText(recovery.inputText, redactPaths);
    const recIn = fullInput.slice(0, 320);
    const suffix = fullInput.length > 320 ? stableId("tail", fullInput.slice(320)) : undefined;
    const recOut = redactText(unwrapToolOutput(recovery.outputText).text, redactPaths).slice(0, 240);

    const dedupKey = JSON.stringify([sig, recovery.toolName, recIn, suffix]);
    if (seenArcKeys.has(dedupKey)) {continue;}
    seenArcKeys.add(dedupKey);

    recoveries.push({
      arc_id: stableId("rec", sessionId, String(failed.seq), sig),
      session_id: sessionId,
      harness,
      project,
      timestamp: failed.timestamp,
      failed_tool: failed.toolName,
      failed_input: failedIn,
      error_signature: sig,
      recovery_tool: recovery.toolName,
      recovery_input: recIn,
      recovery_suffix_id: suffix,
      recovery_outcome: recOut,
    });
  }

  const corrections: Array<UserCorrection> = [];
  for (let idx = 1; idx < userMessages.length; idx++) {
    const msg = userMessages[idx];
    if (!msg) {continue;}
    const authored = msg.text.replaceAll(/<(assistant_citations|t3_context)\b[^>]*>[\s\S]*?<\/\1>/gi, " ").trim();
    // A repeated template or truncated prefix is not verified steering evidence.
    if (!isCorrection(authored, config) || (authored.length > 360 && !unresolved(authored))) {continue;}
    if (
      !directCorrection(authored) &&
      !/^(?:no[,! ]|don't |do not |stop |revert |undo |wrong |instead |ignore )/i.test(authored)
    )
      {continue;}

    const preceding = [...events].reverse().find((ev) => ev.seq < msg.seq);
    const followup = events.find((ev) => ev.seq > msg.seq);

    const cleanedCorrection = redactText(authored.replaceAll(/\s+/g, " ").trim(), redactPaths).slice(0, 360);
    const precedingAction = preceding
      ? `${preceding.toolName}: ${redactText(preceding.inputText, redactPaths).slice(0, 180)}`
      : "(prior agent response)";
    const agentFollowup = followup
      ? `${followup.toolName}: ${redactText(followup.inputText, redactPaths).slice(0, 180)}`
      : "(adjusted plan)";

    corrections.push({
      correction_id: stableId("cor", sessionId, String(msg.seq), cleanedCorrection),
      session_id: sessionId,
      harness,
      project,
      timestamp: msg.timestamp,
      preceding_action: precedingAction,
      user_correction: cleanedCorrection,
      agent_followup: agentFollowup,
    });
  }

  return { recoveries, corrections };
}

function unresolved(text: string) {
  return /\b(?:still (?:not|broken|wrong|missing|failing|getting|seeing|there|the same|doesn['’]?t|isn['’]?t|can['’]?t)|same (?:error|issue|problem|bug)|(?:didn['’]?t|doesn['’]?t|isn['’]?t|not) (?:work(?:ing)?|fixed|resolved|what i (?:asked|wanted|meant)|match)|(?:try|fix it) again|already (?:asked|told|said)|keeps? (?:failing|crashing))\b/i.test(
    text.slice(0, 600),
  );
}
function directCorrection(text: string) {
  if (
    unresolved(text) ||
    /^(?:do it better|redo|try harder|not quite|not really|fix that|please retry|again|no)[.!? ]*$/i.test(text) ||
    /\b(?:i (?:asked|said|told you|wanted|meant)|you (?:need to|should have)|why (?:is|does|isn['’]?t|doesn['’]?t)|can you (?:redo|fix|correct)|can['’]?t (?:download|access|open)|not able to|does not|did not|do not see|not showing|no longer (?:works?|shows?|runs?|matches)|doesn['’]?t (?:look|show|have)|supposed to|not enough|need you to|too (?:many|few)|try (?:to )?again)\b/i.test(
      text.slice(0, 350),
    ) ||
    (text.length >= 12 &&
      text.length <= 600 &&
      /\b(?:not (?:the|in|like|enough|good|correct|even|really|right|all)|(?:is|are|was|were) not|but (?:i|it|the|you|this)|(?:make|do|look) (?:it |this |that )?(?:much |way )?better|too (?:much|many|small|big|large|long|short)|(?:please |can you )?(?:fix (?:it|that|this)|redo|rework|change (?:it|this|that|the)|replace the|remove the)|what (?:happened|are you|was this)|where (?:is|are) (?:my|the)|i (?:only |just )?(?:want|need) (?:it|this|that|the|all)|(?:looks?|seems?) (?:bad|off|odd|different)|(?:can you |please )?make (?:it|this|that) (?:more|less|like|look))\b/i.test(
        text,
      )) ||
    /(?:不对|还是不|没有按|重新做|不符合|不是我|不行|错了|报错|不满意|改成|请修改|修改一下|请重新|再改|不需要|不要|没有变化|没用|再试|不够|太小|太大|无法|不能|有问题|缺少|错误|重新生成|还是没|没改|不正确|no funciona|no es lo que|sigue sin|ça ne marche pas|funktioniert nicht|não funciona|не работает)/i.test(
      text.slice(0, 500),
    ) ||
    /\b(?:you (?:were supposed to|left out|failed to|removed|changed|broke|are missing)|wrong (?:file|one|place|version)|(?:this|that|it) (?:broke|fails|failed|should be|needs to be)|i (?:can['’]?t|cannot) (?:see|open|find|run)|(?:getting|throws?|gives? me) (?:an? |the )?(?:error|exception)|please (?:redo|fix|revert)|instead of|should (?:have|be .{1,45} not))\b/i.test(
      text.slice(0, 500),
    )
  )
    {return true;}
  return /^(?:no[,.! ]|nope\b|wrong\b|(?:please )?(?:try again|stop \w+ing|undo that|revert that|don['’]?t |do not )|use .+ instead\b|missing\b(?=.{0,95}$))|\b(?:still (?:not|wrong|broken|missing|getting|seeing|shows?|doesn['’]?t|isn['’]?t|can['’]?t|hasn['’]?t)|(?:doesn['’]?t|didn['’]?t|won['’]?t|not) work(?:ing)?|(?:that|this|it)(?:['’]s| is) (?:wrong|broken|not what|missing)|i (?:already |explicitly )?(?:said|asked|wanted|meant)|you (?:still (?:didn['’]?t|haven['’]?t|need to fix)|ignored|missed|forgot|didn['’]?t|haven['’]?t)|(?:is|are) missing(?=.{0,80}$)|why (?:did|didn['’]?t|are) you)\b/i.test(
    text.slice(0, 450),
  );
}
export interface SteeringConfig {
  minChars?: number;
  minShared?: number;
  overlap?: number;
  maxChars?: number;
  minRun?: number;
}
export function isCorrection(authored: string, config: SteeringConfig = {}) {
  if (authored.length < (config.minChars ?? 0)) {return false;}
  if (
    isHarnessNoise(authored) ||
    /^(?:you are (?:an? |the |only |responsible )|(?:act as|role:|task:)|[<{]|diff --git )/i.test(authored)
  )
    {return false;}
  return (
    (isIntentEligible(authored) && CORRECTION_SIGNALS_RE.test(authored)) ||
    (directCorrection(authored) && !/^(?:[{<]|diff --git )/.test(authored))
  );
}
export function spiralTurns(users: Array<{ seq: number; text: string }>, config: SteeringConfig = {}) {
  const { minShared = 2, overlap = 0.5, maxChars = 600, minRun = 2 } = config;
  let run = 0;
  const turns = new Set<number>();
  let started = false;
  let previous = new Set<string>();
  let prior = "";
  let flagged = false;
  for (const u of users) {
    const text = u.text.replaceAll(/<(assistant_citations|t3_context)\b[^>]*>[\s\S]*?<\/\1>/gi, " ").trim();
    if (!text || isHarnessNoise(text)) {continue;}
    const topic = new Set(
      (
        text
          .slice(0, 500)
          .toLowerCase()
          .match(/[a-z][\w.-]{3,}/g) ?? []
      ).filter(
        (w) =>
          !/^(?:this|that|with|from|please|have|what|when|want|need|should|could|would|make|just|there|your|about|file|using|like|more|then|also|some|only|into|does|still|again)$/.test(
            w,
          ),
      ),
    );
    const shared = [...topic].filter((w) => previous.has(w)).length;
    const repeat = shared >= minShared && shared >= topic.size * overlap && /\b(?:persists?|still|remains?)\b/i.test(text);
    const correction = text.length <= maxChars && (isCorrection(text, config) || repeat);
    run = started && correction ? run + 1 : 0;
    if (!run) {flagged = false;}
    const explicit =
      /\b(?:wrong|you (?:missed|forgot|ignored|didn['’]?t)|i (?:already )?(?:asked|said|told|meant)|not what|does not work|did not work|still|again|redo|try harder)\b|^(?:no[,.! ]|nope)|(?:不对|还是|没有|重新|不行|错了|不满意|没用|不够|无法|不能|错误|no funciona)/i;
    if (
      !flagged &&
      run &&
      prior !== text &&
      !/\b(?:other|another|next|remaining)\b.{0,60}\b(?:too|as well)\b/i.test(text) &&
      prior.length <= maxChars &&
      !/\b(?:read[- ]only|do not message|authorized|only when you can|agent task)\b/i.test(`${prior} ${text}`) &&
      (repeat ||
        (run >= minRun &&
          (explicit.test(text) ||
            /\b(?:you (?:missed|forgot|ignored|didn['’]?t)|i (?:already )?(?:asked|said|told|meant)|not what|does not work|did not work|redo)\b/i.test(
              prior,
            ) ||
            unresolved(text) ||
            unresolved(prior))) ||
        /\bstill (?:broken|not working|failing|doesn['’]?t work)\b/i.test(text) ||
        (/\b(?:when i try|can['’]?t|cannot|unable to|error|fails?|broken|missing|doesn['’]?t|isn['’]?t)\b/i.test(
          prior,
        ) &&
          /\b(?:(?:didn['’]?t|doesn['’]?t) work|same (?:error|issue|problem)|keeps? (?:failing|crashing))\b/i.test(
            text,
          )))
    ) {
      turns.add(u.seq);
      flagged = true;
    }
    prior = text;
    previous = topic;
    started = true;
  }
  return turns;
}

export function parseClaudeSession(filePath: string, redactPaths = true, config: SteeringConfig = {}): TraceEpisode | null {
  const { lines, stableMtimeMs } = readBoundedLines(filePath);
  if (lines.length === 0) {return null;}

  let sessionId = basename(filePath).replace(/\.jsonl(?:\.zst)?$/, "");
  let cwd = "";
  let firstTimestamp = "";
  let model: string | undefined;
  let seq = 0;

  const messages: Array<{ seq: number; text: string }> = [];
  const events: Array<ToolEvent> = [];
  const pendingByCallId = new Map<string, ToolEvent>();
  const userMessages: Array<UserMessage> = [];
  const commandsRun: Array<string> = [];
  const filesTouched = new Set<string>();
  const skillsInvoked = new Set<string>();

  for (const line of lines) {
    if (!line.trim()) {continue;}
    const rec = parseJsonRecord(line);
    if (!rec) {continue;}

    if (typeof rec.sessionId === "string" && rec.sessionId) {sessionId = rec.sessionId;}
    if (typeof rec.cwd === "string" && rec.cwd && !cwd) {cwd = rec.cwd;}
    const ts = typeof rec.timestamp === "string" ? rec.timestamp : "";
    if (ts && !firstTimestamp) {firstTimestamp = ts;}

    const msg = asRecord(rec.message);
    if (!msg) {continue;}

    if (typeof msg.model === "string" && msg.model && !model) {
      model = msg.model;
    }

    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (typeof block !== "object" || block === null) {continue;}
        const b = asRecord(block);
        if (!b) {continue;}
        if (b.type === "text" && typeof b.text === "string") {messages.push({ seq: ++seq, text: b.text });}
        if (b.type !== "tool_use") {continue;}
        const toolName = String(b.name ?? "Tool");
        const callId = String(b.id ?? `call_${seq}`);
        const inputObj = asRecord(b.input) ?? {};
        const inputText = summarizeToolInput(toolName, inputObj);
        const ev: ToolEvent = {
          seq: ++seq,
          callId,
          toolName,
          inputText,
          args: inputObj,
          outputText: "",
          status: "pending",
          timestamp: ts || firstTimestamp,
        };
        events.push(ev);
        pendingByCallId.set(callId, ev);

        for (const sk of extractSkillsFromTool(toolName, inputText)) {
          skillsInvoked.add(sk);
        }
        if ((toolName === "Bash" || toolName === "Shell") && inputText) {
          commandsRun.push(redactText(inputText, redactPaths).slice(0, 180));
        }
        for (const f of extractFilesFromTool(toolName, inputText)) {
          filesTouched.add(redactText(f, redactPaths));
        }
      }
    }

    if (msg.role === "user") {
      if (typeof msg.content === "string") {
        for (const sk of extractSkillsFromUserText(msg.content)) {skillsInvoked.add(sk);}
        userMessages.push({ seq: ++seq, text: msg.content, timestamp: ts || firstTimestamp });
      } else if (Array.isArray(msg.content)) {
        const textParts: Array<string> = [];
        for (const block of msg.content) {
          if (typeof block !== "object" || block === null) {continue;}
          const b = asRecord(block);
        if (!b) {continue;}
          if (b.type === "tool_result") {
            const callId = String(b.tool_use_id ?? "");
            const ev = pendingByCallId.get(callId);
            if (ev) {
              const { text, exitCode } = unwrapToolOutput(b.content);
              ev.outputText = text;
              const isErr =
                Boolean(b.is_error) || (exitCode !== null && exitCode !== 0) || looksLikeShellError(ev.toolName, text);
              ev.status = isErr ? "failed" : "succeeded";
            }
          } else if (b.type === "text" && typeof b.text === "string") {
            textParts.push(b.text);
          }
        }
        const joined = textParts.join("\n").trim();
        if (joined) {
          for (const sk of extractSkillsFromUserText(joined)) {skillsInvoked.add(sk);}
          userMessages.push({ seq: ++seq, text: joined, timestamp: ts || firstTimestamp });
        }
      }
    }
  }

  return finalizeEpisode({
    sessionId,
    harness: "claude-code",
    cwd,
    firstTimestamp,
    sourcePath: filePath,
    stableMtimeMs,
    model,
    messages,
    events,
    userMessages,
    commandsRun,
    filesTouched,
    skillsInvoked,
    redactPaths,
    config,
  });
}

export function parseCodexSession(filePath: string, redactPaths = true, config: SteeringConfig = {}): TraceEpisode | null {
  const middle = new Set<string>();
  const { lines, stableMtimeMs } = readBoundedLines(filePath, middle);
  if (lines.length === 0) {return null;}

  let sessionId = basename(filePath).replace(/\.jsonl(?:\.zst)?$/, "");
  let cwd = "";
  let firstTimestamp = "";
  let model: string | undefined;
  let seq = 0;

  const messages: Array<{ seq: number; text: string }> = [];
  const events: Array<ToolEvent> = [];
  const pendingByCallId = new Map<string, ToolEvent>();
  const userMessages: Array<UserMessage> = [];
  const commandsRun: Array<string> = [];
  const filesTouched = new Set<string>();
  const skillsInvoked = middle;

  for (const line of lines) {
    if (!line.trim()) {continue;}
    // Skip known non-signal records before decoding large duplicate payloads.
    // Fall through for reordered keys, metadata and unknown record shapes.
    if (
      firstTimestamp &&
      /^\{"timestamp":"[^"]+","type":"(?:event_msg"|response_item","payload":\{"type":"(?:reasoning|web_search_call|local_shell_call)"|response_item","payload":\{"type":"message","role":"(?:developer|system)")/.test(
        line,
      )
    )
      {continue;}
    const rec = parseJsonRecord(line);
    if (!rec) {continue;}

    const ts = typeof rec.timestamp === "string" ? rec.timestamp : "";
    if (ts && !firstTimestamp) {firstTimestamp = ts;}
    const type = String(rec.type ?? "");
    const payload = asRecord(rec.payload) ?? {};

    if (type === "session_meta") {
      if (typeof payload.id === "string" && payload.id) {sessionId = payload.id;}
      if (typeof payload.cwd === "string" && payload.cwd && !cwd) {cwd = payload.cwd;}
      if (typeof payload.model === "string" && payload.model && !model) {model = payload.model;}
      continue;
    }

    if (type === "turn_context") {
      if (typeof payload.model === "string" && payload.model && !model) {model = payload.model;}
      continue;
    }

    if (type === "response_item") {
      const itemType = String(payload.type ?? "");
      if (itemType === "message" && payload.role === "assistant" && payload.phase !== "commentary")
        {messages.push({ seq: ++seq, text: unwrapToolOutput(payload.content).text });}
      if (itemType === "message" && payload.role === "user") {
        const { text } = unwrapToolOutput(payload.content);
        if (text.trim()) {
          for (const sk of extractSkillsFromUserText(text)) {skillsInvoked.add(sk);}
          userMessages.push({ seq: ++seq, text: text.trim(), timestamp: ts || firstTimestamp });
        }
        continue;
      }

      if (itemType === "function_call" || itemType === "custom_tool_call") {
        const rawTool = String(payload.name ?? "exec");
        const callId = String(payload.call_id ?? `call_${seq}`);
        let rawInput = "";
        let args: JsonObject = {};
        if (typeof payload.arguments === "string") {
          try {
            const parsedArgs = parseJsonRecord(payload.arguments) ?? {};
            args = parsedArgs;
            rawInput = parsedArgs.action
              ? payload.arguments
              : String(parsedArgs.cmd ?? parsedArgs.command ?? parsedArgs.code ?? payload.arguments);
          } catch {
            rawInput = payload.arguments;
          }
        } else if (typeof payload.input === "string") {
          rawInput = payload.input;
        }

        const unwrapped = unwrapCodexInput(rawInput);
        if (unwrapped !== rawInput.trim() && !args.workdir) {
          // Strip quoted `cmd` string literal before matching outer `workdir:` so a search term
          // like `rg "workdir: '/repo-b'"` inside `cmd` never overrides the real workdir argument.
          const withoutCmd = rawInput.replace(
            /\bcmd["']?\s*:\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)/,
            "",
          );
          const workdir = withoutCmd.match(/\bworkdir["']?\s*:\s*["'](\/[^"'\n]+)["']/)?.[1];
          if (workdir) {args = { ...args, workdir };}
        }
        const toolName = rawTool === "exec" && unwrapped !== rawInput.trim() ? "shell" : rawTool;
        const ev: ToolEvent = {
          seq: ++seq,
          callId,
          toolName,
          inputText: unwrapped,
          args,
          outputText: "",
          status: "pending",
          timestamp: ts || firstTimestamp,
        };
        events.push(ev);
        pendingByCallId.set(callId, ev);

        for (const sk of extractSkillsFromTool(toolName, unwrapped)) {
          skillsInvoked.add(sk);
        }
        if ((toolName === "shell" || toolName === "exec_command" || toolName === "exec") && unwrapped) {
          commandsRun.push(redactText(unwrapped, redactPaths).slice(0, 180));
        }
        for (const f of extractFilesFromTool(toolName, unwrapped)) {
          filesTouched.add(redactText(f, redactPaths));
        }
        continue;
      }

      if (itemType === "function_call_output" || itemType === "custom_tool_call_output") {
        const callId = String(payload.call_id ?? "");
        const ev = pendingByCallId.get(callId);
        if (ev) {
          const { text, exitCode } = unwrapToolOutput(payload.output);
          ev.outputText = text;
          const startedWithScriptCompleted = /^Script completed\b/i.test(text.trim());
          const rawStr = typeof payload.output === "string" ? payload.output : "";
          const isStillRunning =
            exitCode === null &&
            !startedWithScriptCompleted &&
            (/"session_id"\s*:/.test(rawStr) || /\bProcess running with session ID\b/i.test(text));
          const hasExplicitFailureLine =
            /^(?:Error|TypeError|SyntaxError|ReferenceError|fatal|Traceback|FAIL\s|Script failed\b|Script error:)/m.test(
              text.slice(0, 600),
            ) ||
            /\b(?:Cannot find module|command not found|apply_patch verification failed)\b/.test(text.slice(0, 600));
          const isErr =
            (exitCode !== null && exitCode !== 0) ||
            (exitCode === null && !startedWithScriptCompleted && hasExplicitFailureLine);
          ev.status = isErr ? "failed" : isStillRunning ? "pending" : "succeeded";
        }
      }
    }
  }

  return finalizeEpisode({
    sessionId,
    harness: "codex",
    cwd,
    firstTimestamp,
    sourcePath: filePath,
    stableMtimeMs,
    model,
    messages,
    events,
    userMessages,
    commandsRun,
    filesTouched,
    skillsInvoked,
    redactPaths,
    config,
  });
}

interface EpisodeBuildInput {
  sessionId: string;
  harness: HarnessName;
  cwd: string;
  fallbackProject?: string;
  firstTimestamp: string;
  sourcePath: string;
  stableMtimeMs: number;
  model?: string;
  messages: Array<{ seq: number; text: string }>;
  events: Array<ToolEvent>;
  userMessages: Array<UserMessage>;
  commandsRun: Array<string>;
  filesTouched: Set<string>;
  skillsInvoked: Set<string>;
  redactPaths: boolean;
  config: SteeringConfig;
}

function finalizeEpisode(input: EpisodeBuildInput): TraceEpisode | null {
  const {
    sessionId,
    harness,
    cwd: initialCwd,
    fallbackProject,
    firstTimestamp,
    sourcePath,
    stableMtimeMs,
    model,
    messages,
    events,
    userMessages,
    commandsRun,
    filesTouched,
    skillsInvoked,
    redactPaths,
    config,
  } = input;

  if (events.length === 0 && userMessages.length === 0) {return null;}

  const executionCwd = initialCwd;
  const cwd = resolveDominantRepoCwd(initialCwd, events.flatMap(rawWorkspacePaths));
  const projectFromCwd = canonicalProjectName(cwd);
  const project = projectFromCwd !== "unknown" ? projectFromCwd : canonicalProjectName(fallbackProject ?? "");
  const eligibleGoal = userMessages.find((m) => isIntentEligible(m.text))?.text ?? userMessages[0]?.text ?? "";
  const { recoveries, corrections } = buildRecoveriesAndCorrections(
    sessionId,
    harness,
    project,
    events,
    userMessages,
    redactPaths,
    config,
  );

  const retryLoops = detectRetryLoops(sessionId, harness, project, events, redactPaths);
  const rollbackEvents = [
    ...new Set(
      events.flatMap((ev) => {
        if (ev.status !== "succeeded") {return [];}
        const segment = extractRollbackSegment(ev.toolName, ev.inputText);
        return segment ? [redactText(segment.replaceAll(/\s+/g, " ").trim(), redactPaths).slice(0, 180)] : [];
      }),
    ),
  ].slice(0, 10);
  const timelineTurns = buildTimelineTurns(events, userMessages, messages, redactPaths);

  return {
    session_id: sessionId,
    harness,
    project,
    cwd: redactText(cwd, redactPaths),
    timestamp: firstTimestamp || new Date(stableMtimeMs || Date.now()).toISOString(),
    source_path: sourcePath,
    source_mtime_ms: stableMtimeMs,
    ...(model && { model }),
    goal: redactText(eligibleGoal.replaceAll(/\s+/g, " ").trim(), redactPaths).slice(0, 260),
    commands_run: [...new Set(commandsRun)].slice(0, 25),
    files_touched: [...filesTouched].slice(0, 25),
    skills_invoked: [...skillsInvoked].sort(),
    ...sessionSignals(events, messages, userMessages, executionCwd || cwd, (s) => redactText(s, redactPaths)),
    correction_spirals: spiralTurns(userMessages, config).size,
    retry_loops: retryLoops,
    rollback_events: rollbackEvents,
    timeline_turns: timelineTurns,
    tool_count: events.length,
    error_count: events.filter((e) => e.status === "failed").length,
    recoveries,
    corrections,
  };
}

const INTERNAL_HARNESS_PATH_RE =
  /^(?:\/(?:tmp|private\/tmp|var\/folders|private\/var\/folders|dev)(?:\/|$))|(?:^|\/)(?:\.gemini|\.t3\/userdata|\.claude|\.codex|\.cursor|\.pi|\.opencode|\.reins)(?:\/|$)/i;

function findEnclosingGitRoot(startDir: string): string {
  const home = homedir();
  let current = resolve(startDir);
  if (!existsSync(current)) {return "";}
  for (let depth = 0; depth < 12; depth++) {
    if (current === "/") {break;}
    if (existsSync(join(current, ".git"))) {return current;}
    if (current === home) {break;}
    const parent = dirname(current);
    if (parent === current) {break;}
    current = parent;
  }
  return "";
}

function inferWorkspaceRootFromPath(rawPath: string): string {
  const cleaned = rawPath.trim().replaceAll(/^["']|["']$/g, "");
  if (!cleaned.startsWith("/")) {
    return "";
  }
  if (INTERNAL_HARNESS_PATH_RE.test(cleaned)) {
    return "";
  }
  const candidateDir = cleaned.endsWith("/") ? resolve(cleaned) : dirname(cleaned);
  const gitRoot = findEnclosingGitRoot(candidateDir);
  if (gitRoot) {return gitRoot;}
  const t3Worktree = resolveT3WorktreeInfo(cleaned.replaceAll("\\", "/"));
  if (t3Worktree) {return t3Worktree.root;}
  const repoRoots: Array<RegExp> = [
    /^(.+?\/Documents\/GitHub\/[^/]+)(?:\/|$)/,
    /^(.+?\/\.codex\/worktrees\/[^/]+\/[^/]+)(?:\/|$)/,
    /^(.+?\/\.cursor\/worktrees\/[^/]+\/[^/]+)(?:\/|$)/,
    /^(.+?\/\.superset\/projects\/[^/]+)(?:\/|$)/,
    /^(.+?\/conductor\/workspaces\/[^/]+\/[^/]+)(?:\/|$)/,
  ];
  for (const re of repoRoots) {
    const m = cleaned.match(re);
    if (m?.[1]) {return m[1];}
  }
  return candidateDir;
}

const SCRATCH_CWD_RE =
  /^(?:\/(?:tmp|private\/tmp|var\/folders|private\/var\/folders)(?:\/|$))|(?:^|\/)\.t3\/(?:scratch|userdata)(?:\/|$)/i;
const CONTAINER_CWD_RE = /(?:^|\/)(?:Documents\/GitHub|GitHub|Documents|Desktop|Projects|Workspaces|Repos|Code)$/i;

function expandTildePath(raw: string): string {
  if (raw.startsWith("~/") && HOME_DIR) {
    return `${HOME_DIR}${raw.slice(1)}`;
  }
  return raw;
}

function rawWorkspacePaths({ args, toolName, inputText }: ToolEvent): Array<string> {
  const paths: Array<string> = [];
  for (const key of ["file_path", "filePath", "path", "Path", "TargetFile", "AbsolutePath", "SearchPath"]) {
    const value = args?.[key];
    if (typeof value === "string" && (value.startsWith("/") || value.startsWith("~/"))) {
      paths.push(expandTildePath(value));
    }
  }
  for (const key of ["target_directory", "SearchDirectory", "DirectoryPath", "workdir", "cwd", "Cwd"]) {
    const value = args?.[key];
    if (typeof value === "string" && (value.startsWith("/") || value.startsWith("~/"))) {
      paths.push(expandTildePath(value) + "/");
    }
  }
  if (FILE_PATH_TOOLS.has(toolName)) {
    if (!paths.length && (inputText.startsWith("/") || inputText.startsWith("~/"))) {
      paths.push(expandTildePath(inputText));
    }
  } else if (!paths.length || SHELL_TOOLS.has(toolName) || toolName === "apply_patch") {
    // Inspect original inputs before files_touched loses absolute prefixes and repeated paths.
    const absolute = /(?:^|[\s=;(:])(?:(cd)\s+(?:--\s+)?)?(?:"((?:\/|~\/)[^"\n]+)"|'((?:\/|~\/)[^'\n]+)'|((?:\/|~\/)[^\s"'&;|)<>]+))/g;
    for (const match of inputText.matchAll(absolute)) {
      const rawPath = match[2] ?? match[3] ?? match[4];
      if (!rawPath || rawPath.startsWith("//")) {continue;}
      const expanded = expandTildePath(rawPath);
      if (match[1]) {paths.push(expanded + "/");}
      else if (/\.[\w-]+$|\/Documents\/GitHub\//.test(expanded)) {paths.push(expanded);}
    }
  }
  return paths;
}

export function resolveDominantRepoCwd(initialCwd: string, rawPaths: ReadonlyArray<string>): string {
  const normalizedInitial = expandTildePath(initialCwd).replaceAll("\\", "/").replace(/\/+$/, "");
  const isScratch = !normalizedInitial || SCRATCH_CWD_RE.test(normalizedInitial);
  const isHome = Boolean(HOME_DIR && normalizedInitial === HOME_DIR.replaceAll("\\", "/").replace(/\/+$/, ""));
  const hasGit = normalizedInitial ? Boolean(findEnclosingGitRoot(normalizedInitial)) : false;
  const isContainer = !isScratch && !hasGit && (isHome || CONTAINER_CWD_RE.test(normalizedInitial));
  const isNonGitParent = !isScratch && !isContainer && !hasGit && Boolean(normalizedInitial) && existsSync(normalizedInitial);

  if (!isScratch && !isContainer && !isNonGitParent) {return initialCwd;}

  const counts = new Map<string, number>();
  for (const path of rawPaths) {
    const root = inferWorkspaceRootFromPath(expandTildePath(path)).replaceAll("\\", "/").replace(/\/+$/, "");
    if (!root || root === "/" || root === normalizedInitial || SCRATCH_CWD_RE.test(root)) {continue;}
    if (CONTAINER_CWD_RE.test(root) && !findEnclosingGitRoot(root)) {continue;}
    if (isNonGitParent) {
      if (!root.startsWith(`${normalizedInitial}/`) || !findEnclosingGitRoot(root)) {continue;}
    }
    counts.set(root, (counts.get(root) ?? 0) + 1);
  }
  let best = initialCwd;
  let highest = 0;
  for (const [root, count] of counts) {
    if (count > highest) {
      best = root;
      highest = count;
    }
  }
  return best;
}

function cleanCursorUserText(raw: string): string {
  const queryMatch = raw.match(/<user_query>([\s\S]*?)<\/user_query>/i);
  if (queryMatch?.[1]) {return queryMatch[1].trim();}
  return raw.replaceAll(/<\/?(?:user_query|attached_files|cursor_commands)[^>]*>/gi, "").trim();
}

function cleanAntigravityUserText(raw: string): string {
  let out = raw
    .replaceAll(/<t3_code_instructions>[\s\S]*?<\/t3_code_instructions>/gi, "")
    .replaceAll(/<runtime_info>[\s\S]*?<\/runtime_info>/gi, "")
    .replaceAll(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, "")
    .replaceAll(/<pull_request_linking>[\s\S]*?<\/pull_request_linking>/gi, "")
    .replaceAll(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, "")
    .trim();
  const reqMatch = out.match(/<(?:USER_REQUEST|user_request)>([\s\S]*?)<\/(?:USER_REQUEST|user_request)>/i);
  if (reqMatch?.[1]) {out = reqMatch[1].trim();}
  return out;
}

function recordToolArtifacts(
  toolName: string,
  inputText: string,
  commandsRun: Array<string>,
  filesTouched: Set<string>,
  skillsInvoked: Set<string>,
  redactPaths: boolean,
): void {
  for (const sk of extractSkillsFromTool(toolName, inputText)) {
    skillsInvoked.add(sk);
  }
  if (SHELL_TOOLS.has(toolName) && inputText) {
    commandsRun.push(redactText(inputText, redactPaths).slice(0, 180));
  }
  for (const f of extractFilesFromTool(toolName, inputText)) {
    filesTouched.add(redactText(f, redactPaths));
  }
}

export function parseCursorSession(
  filePath: string,
  redactPaths = true,
  config: SteeringConfig = {},
): TraceEpisode | null {
  const { lines, stableMtimeMs } = readBoundedLines(filePath);
  if (lines.length === 0) {return null;}

  const sessionId = basename(filePath).replace(/\.jsonl(?:\.zst)?$/, "");
  const slugMatch = filePath.replaceAll("\\", "/").match(/\/\.cursor\/projects\/([^/]+)\/agent-transcripts\//);
  const fallbackProject = slugMatch?.[1] ?? "";
  let cwd = "";
  let firstTimestamp = "";
  let model: string | undefined;
  let seq = 0;
  let sawAnyToolResult = false;

  const messages: Array<{ seq: number; text: string }> = [];
  const events: Array<ToolEvent> = [];
  const pendingByCallId = new Map<string, ToolEvent>();
  const userMessages: Array<UserMessage> = [];
  const commandsRun: Array<string> = [];
  const filesTouched = new Set<string>();
  const skillsInvoked = new Set<string>();

  for (const line of lines) {
    if (!line.trim()) {continue;}
    const rec = parseJsonRecord(line);
    if (!rec) {continue;}

    const ts = typeof rec.timestamp === "string" ? rec.timestamp : "";
    if (ts && !firstTimestamp) {firstTimestamp = ts;}
    if (typeof rec.cwd === "string" && rec.cwd && !cwd) {cwd = rec.cwd;}

    const role = typeof rec.role === "string" ? rec.role : "";
    const msg = asRecord(rec.message) ?? rec;
    if (typeof msg.model === "string" && msg.model && !model) {model = msg.model;}
    const content = msg.content;

    if (role === "assistant" && Array.isArray(content)) {
      for (const block of content) {
        const b = asRecord(block);
        if (!b) {continue;}
        if (b.type === "text" && typeof b.text === "string") {
          messages.push({ seq: ++seq, text: b.text });
        } else if (b.type === "tool_use") {
          const toolName = String(b.name ?? "Tool");
          const callId = String(b.id ?? `call_${seq}`);
          const inputObj = asRecord(b.input) ?? {};
          const inputText = summarizeToolInput(toolName, inputObj);
          const ev: ToolEvent = {
            seq: ++seq,
            callId,
            toolName,
            inputText,
            args: inputObj,
            outputText: "",
            status: "pending",
            timestamp: ts || firstTimestamp,
          };
          events.push(ev);
          pendingByCallId.set(callId, ev);
          recordToolArtifacts(toolName, inputText, commandsRun, filesTouched, skillsInvoked, redactPaths);
        }
      }
      continue;
    }

    if (role === "user") {
      if (typeof content === "string") {
        const cleaned = cleanCursorUserText(content);
        if (cleaned) {
          for (const sk of extractSkillsFromUserText(cleaned)) {skillsInvoked.add(sk);}
          userMessages.push({ seq: ++seq, text: cleaned, timestamp: ts || firstTimestamp });
        }
      } else if (Array.isArray(content)) {
        const textParts: Array<string> = [];
        for (const block of content) {
          const b = asRecord(block);
          if (!b) {continue;}
          if (b.type === "tool_result") {
            sawAnyToolResult = true;
            const callId = String(b.tool_use_id ?? "");
            const ev = pendingByCallId.get(callId);
            if (ev) {
              const { text, exitCode } = unwrapToolOutput(b.content);
              ev.outputText = text;
              const isErr =
                Boolean(b.is_error) || (exitCode !== null && exitCode !== 0) || looksLikeShellError(ev.toolName, text);
              ev.status = isErr ? "failed" : "succeeded";
            }
          } else if (b.type === "text" && typeof b.text === "string") {
            const cleaned = cleanCursorUserText(b.text);
            if (cleaned) {textParts.push(cleaned);}
          }
        }
        const joined = textParts.join("\n").trim();
        if (joined) {
          for (const sk of extractSkillsFromUserText(joined)) {skillsInvoked.add(sk);}
          userMessages.push({ seq: ++seq, text: joined, timestamp: ts || firstTimestamp });
        }
      }
    }
  }

  // Standard Cursor agent-transcripts JSONL exports omit tool_result rows; treat recorded tool_use steps as completed
  // so read efficiency and file tracking work without fabricating errors.
  if (!sawAnyToolResult) {
    for (const ev of events) {
      if (ev.status === "pending") {ev.status = "succeeded";}
    }
  }

  return finalizeEpisode({
    sessionId,
    harness: "cursor",
    cwd,
    fallbackProject,
    firstTimestamp,
    sourcePath: filePath,
    stableMtimeMs,
    model,
    messages,
    events,
    userMessages,
    commandsRun,
    filesTouched,
    skillsInvoked,
    redactPaths,
    config,
  });
}

export function parsePiSession(
  filePath: string,
  redactPaths = true,
  config: SteeringConfig = {},
): TraceEpisode | null {
  const { lines, stableMtimeMs } = readBoundedLines(filePath);
  if (lines.length === 0) {return null;}

  let sessionId = basename(filePath).replace(/\.jsonl(?:\.zst)?$/, "");
  const fallbackProject = basename(dirname(filePath));
  let cwd = "";
  let firstTimestamp = "";
  let model: string | undefined;
  let seq = 0;

  const messages: Array<{ seq: number; text: string }> = [];
  const events: Array<ToolEvent> = [];
  const pendingByCallId = new Map<string, ToolEvent>();
  const userMessages: Array<UserMessage> = [];
  const commandsRun: Array<string> = [];
  const filesTouched = new Set<string>();
  const skillsInvoked = new Set<string>();

  for (const line of lines) {
    if (!line.trim()) {continue;}
    const rec = parseJsonRecord(line);
    if (!rec) {continue;}

    const ts = typeof rec.timestamp === "string" ? rec.timestamp : "";
    if (ts && !firstTimestamp) {firstTimestamp = ts;}
    const type = String(rec.type ?? "");

    if (type === "session") {
      if (typeof rec.id === "string" && rec.id) {sessionId = rec.id;}
      if (typeof rec.cwd === "string" && rec.cwd && !cwd) {cwd = rec.cwd;}
      continue;
    }

    if (type === "model_change") {
      if (typeof rec.modelId === "string" && rec.modelId && !model) {model = rec.modelId;}
      continue;
    }

    if (type !== "message") {continue;}
    const msg = asRecord(rec.message);
    if (!msg) {continue;}
    const role = String(msg.role ?? "");

    if (typeof msg.model === "string" && msg.model && !model) {model = msg.model;}

    if (role === "user") {
      const { text } = unwrapToolOutput(msg.content);
      const trimmed = text.trim();
      if (trimmed) {
        for (const sk of extractSkillsFromUserText(trimmed)) {skillsInvoked.add(sk);}
        userMessages.push({ seq: ++seq, text: trimmed, timestamp: ts || firstTimestamp });
      }
      continue;
    }

    if (role === "assistant" && Array.isArray(msg.content)) {
      for (const block of msg.content) {
        const b = asRecord(block);
        if (!b) {continue;}
        if (b.type === "text" && typeof b.text === "string") {
          messages.push({ seq: ++seq, text: b.text });
        } else if (b.type === "toolCall") {
          const toolName = String(b.name ?? "Tool");
          const callId = String(b.id ?? `call_${seq}`);
          const inputObj = asRecord(b.arguments) ?? {};
          const inputText = summarizeToolInput(toolName, inputObj);
          const ev: ToolEvent = {
            seq: ++seq,
            callId,
            toolName,
            inputText,
            args: inputObj,
            outputText: "",
            status: "pending",
            timestamp: ts || firstTimestamp,
          };
          events.push(ev);
          pendingByCallId.set(callId, ev);
          recordToolArtifacts(toolName, inputText, commandsRun, filesTouched, skillsInvoked, redactPaths);
        }
      }
      continue;
    }

    if (role === "toolResult") {
      const callId = String(msg.toolCallId ?? "");
      const ev = pendingByCallId.get(callId);
      if (ev) {
        const { text, exitCode } = unwrapToolOutput(msg.content);
        ev.outputText = text;
        const isErr =
          Boolean(msg.isError) || (exitCode !== null && exitCode !== 0) || looksLikeShellError(ev.toolName, text);
        ev.status = isErr ? "failed" : "succeeded";
      }
    }
  }

  return finalizeEpisode({
    sessionId,
    harness: "pi",
    cwd,
    fallbackProject,
    firstTimestamp,
    sourcePath: filePath,
    stableMtimeMs,
    model,
    messages,
    events,
    userMessages,
    commandsRun,
    filesTouched,
    skillsInvoked,
    redactPaths,
    config,
  });
}

export function parseAntigravitySession(
  filePath: string,
  redactPaths = true,
  config: SteeringConfig = {},
): TraceEpisode | null {
  const { lines, stableMtimeMs } = readBoundedLines(filePath);
  if (lines.length === 0) {return null;}

  const normalizedPath = filePath.replaceAll("\\", "/");
  const convMatch = normalizedPath.match(/\/brain\/([^/]+)\/\.system_generated\/logs\//);
  const sessionId = convMatch?.[1] ?? basename(filePath).replace(/\.jsonl(?:\.zst)?$/, "");
  let cwd = "";
  let firstTimestamp = "";
  let model: string | undefined;
  let seq = 0;

  const messages: Array<{ seq: number; text: string }> = [];
  const events: Array<ToolEvent> = [];
  const pendingQueue: Array<ToolEvent> = [];
  const userMessages: Array<UserMessage> = [];
  const commandsRun: Array<string> = [];
  const filesTouched = new Set<string>();
  const skillsInvoked = new Set<string>();

  for (const line of lines) {
    if (!line.trim()) {continue;}
    const rec = parseJsonRecord(line);
    if (!rec) {continue;}

    if (!cwd && typeof rec.cwd === "string") {cwd = rec.cwd;}
    const ts = typeof rec.created_at === "string" ? rec.created_at : "";
    if (ts && !firstTimestamp) {firstTimestamp = ts;}
    const type = String(rec.type ?? "");
    const source = String(rec.source ?? "");

    if (type === "USER_INPUT" && source === "USER_EXPLICIT") {
      const cleaned = cleanAntigravityUserText(String(rec.content ?? ""));
      if (cleaned) {
        for (const sk of extractSkillsFromUserText(cleaned)) {skillsInvoked.add(sk);}
        userMessages.push({ seq: ++seq, text: cleaned, timestamp: ts || firstTimestamp });
      }
      continue;
    }

    if (type === "PLANNER_RESPONSE" && source === "MODEL") {
      if (typeof rec.model === "string" && rec.model && !model) {model = rec.model;}
      if (typeof rec.content === "string" && rec.content.trim()) {
        messages.push({ seq: ++seq, text: rec.content });
      }
      if (Array.isArray(rec.tool_calls)) {
        for (const rawTc of rec.tool_calls) {
          const tc = asRecord(rawTc);
          if (!tc) {continue;}
          const toolName = String(tc.name ?? "Tool");
          const rawArgs = tc.args ?? tc.arguments ?? tc.input;
          const inputObj =
            typeof rawArgs === "string" ? (parseJsonRecord(rawArgs) ?? {}) : (asRecord(rawArgs) ?? {});
          const inputText = summarizeToolInput(toolName, inputObj);
          const ev: ToolEvent = {
            seq: ++seq,
            callId: `agy_${seq}`,
            toolName,
            inputText,
            args: inputObj,
            outputText: "",
            status: "pending",
            timestamp: ts || firstTimestamp,
          };
          events.push(ev);
          pendingQueue.push(ev);
          recordToolArtifacts(toolName, inputText, commandsRun, filesTouched, skillsInvoked, redactPaths);
        }
      }
      continue;
    }

    if (type === "GENERIC" && source === "MODEL") {
      const ev = pendingQueue.shift();
      if (ev) {
        const errText = typeof rec.error === "string" ? rec.error : "";
        const contentText = typeof rec.content === "string" ? rec.content : "";
        const combined = errText ? `${errText}\n${contentText}`.trim() : contentText;
        ev.outputText = combined;
        const exitCode = typeof rec.exit_code === "number" ? rec.exit_code : null;
        const recStatus = String(rec.status ?? "");
        const isErr =
          recStatus === "ERROR" ||
          recStatus === "INVALID" ||
          Boolean(errText) ||
          (exitCode !== null && exitCode !== 0) ||
          looksLikeShellError(ev.toolName, combined);
        ev.status = isErr ? "failed" : recStatus === "RUNNING" ? "pending" : "succeeded";
      }
    }
  }

  return finalizeEpisode({
    sessionId,
    harness: "antigravity",
    cwd,
    firstTimestamp,
    sourcePath: filePath,
    stableMtimeMs,
    model,
    messages,
    events,
    userMessages,
    commandsRun,
    filesTouched,
    skillsInvoked,
    redactPaths,
    config,
  });
}

interface OpenCodeMessageRecord {
  id: string;
  timeCreated: number;
  data: JsonObject;
  parts: Array<JsonObject>;
}

function buildOpenCodeEpisode(
  sessionId: string,
  directory: string,
  sessionModel: string | undefined,
  timeCreated: number,
  timeUpdated: number,
  sourcePath: string,
  messageRecords: Array<OpenCodeMessageRecord>,
  redactPaths: boolean,
  config: SteeringConfig,
): TraceEpisode | null {
  let cwd = directory;
  let model = sessionModel || undefined;
  const firstTimestamp = timeCreated > 0 ? new Date(timeCreated).toISOString() : "";
  let seq = 0;

  const messages: Array<{ seq: number; text: string }> = [];
  const events: Array<ToolEvent> = [];
  const userMessages: Array<UserMessage> = [];
  const commandsRun: Array<string> = [];
  const filesTouched = new Set<string>();
  const skillsInvoked = new Set<string>();

  for (const msgRec of messageRecords) {
    const role = String(msgRec.data.role ?? "");
    const msgTs = msgRec.timeCreated > 0 ? new Date(msgRec.timeCreated).toISOString() : firstTimestamp;
    const msgModel =
      typeof msgRec.data.modelID === "string"
        ? msgRec.data.modelID
        : typeof asRecord(msgRec.data.model)?.modelID === "string"
          ? String(asRecord(msgRec.data.model)?.modelID)
          : "";
    if (msgModel && !model) {model = msgModel;}
    const msgPath = asRecord(msgRec.data.path);
    if (!cwd && typeof msgPath?.cwd === "string" && msgPath.cwd) {cwd = msgPath.cwd;}

    if (role === "user") {
      const textParts: Array<string> = [];
      for (const part of msgRec.parts) {
        if (part.type === "text" && typeof part.text === "string") {
          textParts.push(part.text);
        }
      }
      const joined = textParts.join("\n").trim();
      if (joined) {
        for (const sk of extractSkillsFromUserText(joined)) {skillsInvoked.add(sk);}
        userMessages.push({ seq: ++seq, text: joined, timestamp: msgTs });
      }
      continue;
    }

    if (role === "assistant") {
      for (const part of msgRec.parts) {
        if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
          messages.push({ seq: ++seq, text: part.text });
          continue;
        }
        if (part.type !== "tool") {continue;}
        const toolName = String(part.tool ?? "Tool");
        const callId = String(part.callID ?? `oc_${seq}`);
        const state = asRecord(part.state) ?? {};
        const inputObj = asRecord(state.input) ?? {};
        const inputText = summarizeToolInput(toolName, inputObj);
        const stateStatus = String(state.status ?? "");
        const metadata = asRecord(state.metadata);
        const exitCode = typeof metadata?.exit === "number" ? metadata.exit : null;
        const outputText =
          typeof state.error === "string" && state.error
            ? state.error
            : typeof state.output === "string"
              ? state.output
              : typeof metadata?.output === "string"
                ? metadata.output
                : "";
        const isErr =
          stateStatus === "error" ||
          (typeof state.error === "string" && state.error.length > 0) ||
          (exitCode !== null && exitCode !== 0) ||
          looksLikeShellError(toolName, outputText);
        const status: ToolStatus = isErr
          ? "failed"
          : stateStatus === "running" || stateStatus === "pending"
            ? "pending"
            : "succeeded";

        const ev: ToolEvent = {
          seq: ++seq,
          callId,
          toolName,
          inputText,
          args: inputObj,
          outputText,
          status,
          timestamp: msgTs,
        };
        events.push(ev);
        recordToolArtifacts(toolName, inputText, commandsRun, filesTouched, skillsInvoked, redactPaths);
      }
    }
  }

  return finalizeEpisode({
    sessionId,
    harness: "opencode",
    cwd,
    firstTimestamp,
    sourcePath,
    stableMtimeMs: timeUpdated || timeCreated,
    model,
    messages,
    events,
    userMessages,
    commandsRun,
    filesTouched,
    skillsInvoked,
    redactPaths,
    config,
  });
}

export function parseOpenCodeSession(
  sourceSpec: string,
  redactPaths = true,
  config: SteeringConfig = {},
): TraceEpisode | null {
  const hashIdx = sourceSpec.indexOf("#");
  if (hashIdx > 0 && sourceSpec.slice(0, hashIdx).endsWith(".db")) {
    const dbPath = sourceSpec.slice(0, hashIdx);
    const sessionId = sourceSpec.slice(hashIdx + 1);
    const db = openReadonlySqlite(dbPath);
    if (!db) {return null;}
    try {
      const ses = db
        .prepare("SELECT id, directory, time_created, time_updated FROM session WHERE id = ?")
        .get(sessionId);
      if (!ses) {return null;}
      const msgRows = db
        .prepare("SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created ASC, id ASC")
        .all(sessionId);
      const partRows = db
        .prepare("SELECT message_id, data FROM part WHERE session_id = ? ORDER BY time_created ASC, id ASC")
        .all(sessionId);

      const partsByMsg = new Map<string, Array<JsonObject>>();
      for (const pr of partRows) {
        const msgId = typeof pr.message_id === "string" ? pr.message_id : "";
        const data = typeof pr.data === "string" ? parseJsonRecord(pr.data) : undefined;
        if (!msgId || !data) {continue;}
        const bucket = partsByMsg.get(msgId);
        if (bucket) {bucket.push(data);}
        else {partsByMsg.set(msgId, [data]);}
      }

      const messageRecords: Array<OpenCodeMessageRecord> = [];
      for (const mr of msgRows) {
        const id = typeof mr.id === "string" ? mr.id : "";
        const data = typeof mr.data === "string" ? parseJsonRecord(mr.data) : undefined;
        if (!id || !data) {continue;}
        messageRecords.push({
          id,
          timeCreated: typeof mr.time_created === "number" ? mr.time_created : 0,
          data,
          parts: partsByMsg.get(id) ?? [],
        });
      }

      return buildOpenCodeEpisode(
        sessionId,
        typeof ses.directory === "string" ? ses.directory : "",
        undefined,
        typeof ses.time_created === "number" ? ses.time_created : 0,
        typeof ses.time_updated === "number" ? ses.time_updated : 0,
        sourceSpec,
        messageRecords,
        redactPaths,
        config,
      );
    } catch {
      return null;
    } finally {
      db.close();
    }
  }

  // Legacy JSON storage layout: <storage>/session/<projectID>/<sessionID>.json
  try {
    const raw = parseJsonRecord(readFileSync(sourceSpec, "utf8"));
    if (!raw) {return null;}
    const st = statSync(sourceSpec);
    const sessionId = typeof raw.id === "string" ? raw.id : basename(sourceSpec, ".json");
    const directory = typeof raw.directory === "string" ? raw.directory : "";
    const timeRec = asRecord(raw.time);
    const timeCreated = typeof timeRec?.created === "number" ? timeRec.created : st.mtimeMs;
    const timeUpdated = typeof timeRec?.updated === "number" ? timeRec.updated : st.mtimeMs;
    const storageRoot = resolve(dirname(sourceSpec), "..", "..");
    const msgDir = join(storageRoot, "message", sessionId);
    const messageRecords: Array<OpenCodeMessageRecord> = [];

    if (existsSync(msgDir)) {
      const msgFiles = readdirSync(msgDir).filter((f) => f.endsWith(".json")).sort();
      for (const mf of msgFiles) {
        const mData = parseJsonRecord(readFileSync(join(msgDir, mf), "utf8"));
        if (!mData) {continue;}
        const msgId = typeof mData.id === "string" ? mData.id : basename(mf, ".json");
        const mTime = asRecord(mData.time);
        const parts: Array<JsonObject> = [];
        const partDir = join(storageRoot, "part", msgId);
        if (existsSync(partDir)) {
          for (const pf of readdirSync(partDir).filter((f) => f.endsWith(".json")).sort()) {
            const pData = parseJsonRecord(readFileSync(join(partDir, pf), "utf8"));
            if (pData) {parts.push(pData);}
          }
        }
        messageRecords.push({
          id: msgId,
          timeCreated: typeof mTime?.created === "number" ? mTime.created : timeCreated,
          data: mData,
          parts,
        });
      }
    }

    return buildOpenCodeEpisode(
      sessionId,
      directory,
      typeof raw.model === "string" ? raw.model : undefined,
      timeCreated,
      timeUpdated,
      sourceSpec,
      messageRecords,
      redactPaths,
      config,
    );
  } catch {
    return null;
  }
}

export interface TraceFileEntry {
  path: string;
  harness: HarnessName;
  mtimeMs: number;
}

function collectJsonlFiles(rootDir: string, harness: HarnessName, out: Array<TraceFileEntry>, maxDepth = 5): void {
  if (!existsSync(rootDir)) {return;}

  function walk(dir: string, depth: number): void {
    if (depth > maxDepth) {return;}
    let entries: Array<Dirent>;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const hasCompactTranscript = entries.some((e) => e.name === "transcript.jsonl");
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (
        (entry.name.endsWith(".jsonl") || entry.name.endsWith(".jsonl.zst")) &&
        !entry.name.startsWith("session_index") &&
        !(hasCompactTranscript && entry.name === "transcript_full.jsonl")
      ) {
        try {
          const st = statSync(full);
          if (st.size > 0 && (!entry.name.endsWith(".zst") || st.size <= MAX_ZST_COMPRESSED_BYTES)) {
            out.push({ path: full, harness, mtimeMs: st.mtimeMs });
          }
        } catch {
          // ignore
        }
      }
    }
  }

  walk(rootDir, 0);
}

function collectCursorTranscripts(projectsRoot: string, out: Array<TraceFileEntry>): void {
  if (!existsSync(projectsRoot)) {return;}
  let projectDirs: Array<Dirent>;
  try {
    projectDirs = readdirSync(projectsRoot, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of projectDirs) {
    if (!entry.isDirectory()) {continue;}
    const transcriptsDir = join(projectsRoot, entry.name, "agent-transcripts");
    if (existsSync(transcriptsDir)) {
      collectJsonlFiles(transcriptsDir, "cursor", out, 3);
    }
  }
}

function collectAntigravityBrainTranscripts(brainRoot: string, out: Array<TraceFileEntry>): void {
  if (!existsSync(brainRoot)) {return;}
  let convDirs: Array<Dirent>;
  try {
    convDirs = readdirSync(brainRoot, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of convDirs) {
    if (!entry.isDirectory()) {continue;}
    const transcriptPath = join(brainRoot, entry.name, ".system_generated", "logs", "transcript.jsonl");
    if (!existsSync(transcriptPath)) {continue;}
    try {
      const st = statSync(transcriptPath);
      if (st.size > 0) {
        out.push({ path: transcriptPath, harness: "antigravity", mtimeMs: st.mtimeMs });
      }
    } catch {
      // ignore
    }
  }
}

function collectAntigravityDefaultTranscripts(out: Array<TraceFileEntry>): void {
  collectAntigravityBrainTranscripts(join(HOME_DIR, ".gemini", "antigravity", "brain"), out);
  const t3AgyRoot = join(HOME_DIR, ".t3", "userdata", "providers", "antigravity");
  if (!existsSync(t3AgyRoot)) {return;}
  let profileDirs: Array<Dirent>;
  try {
    profileDirs = readdirSync(t3AgyRoot, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of profileDirs) {
    if (!entry.isDirectory()) {continue;}
    collectAntigravityBrainTranscripts(join(t3AgyRoot, entry.name, "antigravity-acp", "brain"), out);
  }
}

function collectOpenCodeDbSessions(dbPath: string, limit: number, out: Array<TraceFileEntry>): boolean {
  if (!existsSync(dbPath)) {return false;}
  const db = openReadonlySqlite(dbPath);
  if (!db) {return false;}
  try {
    const rows = db
      .prepare("SELECT id, time_updated, time_created FROM session ORDER BY time_updated DESC LIMIT ?")
      .all(Math.max(limit, 50));
    for (const row of rows) {
      const id = typeof row.id === "string" ? row.id : "";
      if (!id) {continue;}
      const mtimeMs =
        typeof row.time_updated === "number"
          ? row.time_updated
          : typeof row.time_created === "number"
            ? row.time_created
            : 0;
      out.push({ path: `${dbPath}#${id}`, harness: "opencode", mtimeMs });
    }
    return true;
  } catch {
    return false;
  } finally {
    db.close();
  }
}

function collectOpenCodeStorageSessions(storageRoot: string, out: Array<TraceFileEntry>): void {
  const sessionRoot = join(storageRoot, "session");
  if (!existsSync(sessionRoot)) {return;}
  let projectDirs: Array<Dirent>;
  try {
    projectDirs = readdirSync(sessionRoot, { withFileTypes: true });
  } catch {
    return;
  }
  for (const pDir of projectDirs) {
    if (!pDir.isDirectory()) {continue;}
    const fullProj = join(sessionRoot, pDir.name);
    let files: Array<Dirent>;
    try {
      files = readdirSync(fullProj, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.isFile() || !f.name.endsWith(".json")) {continue;}
      const full = join(fullProj, f.name);
      try {
        const st = statSync(full);
        if (st.size > 0) {
          out.push({ path: full, harness: "opencode", mtimeMs: st.mtimeMs });
        }
      } catch {
        // ignore
      }
    }
  }
}

export function discoverTraceFiles(options?: {
  harness?: "auto" | HarnessName;
  sourceDir?: string;
  limit?: number;
}): Array<TraceFileEntry> {
  const harness = options?.harness ?? "auto";
  const limit = options?.limit ?? 200;
  const files: Array<TraceFileEntry> = [];

  if (options?.sourceDir) {
    const dir = resolve(options.sourceDir);
    if (harness === "opencode" || harness === "auto") {
      if (dir.endsWith(".db") && existsSync(dir)) {
        collectOpenCodeDbSessions(dir, limit, files);
      } else {
        const dbInDir = join(dir, "opencode.db");
        const usedDb = collectOpenCodeDbSessions(dbInDir, limit, files);
        if (!usedDb) {
          collectOpenCodeStorageSessions(dir, files);
          collectOpenCodeStorageSessions(join(dir, "storage"), files);
        }
      }
    }
    if (harness !== "opencode") {
      const targetHarness: HarnessName = harness === "auto" ? "claude-code" : harness;
      collectJsonlFiles(dir, targetHarness, files, 6);
    }
  } else {
    if (harness === "auto" || harness === "claude-code") {
      collectJsonlFiles(join(HOME_DIR, ".claude", "projects"), "claude-code", files);
    }
    if (harness === "auto" || harness === "codex") {
      collectJsonlFiles(join(HOME_DIR, ".codex", "sessions"), "codex", files);
      collectJsonlFiles(join(HOME_DIR, ".codex", "archived_sessions"), "codex", files);
    }
    if (harness === "auto" || harness === "cursor") {
      collectCursorTranscripts(join(HOME_DIR, ".cursor", "projects"), files);
    }
    if (harness === "auto" || harness === "opencode") {
      const openCodeRoot = join(HOME_DIR, ".local", "share", "opencode");
      const usedDb = collectOpenCodeDbSessions(join(openCodeRoot, "opencode.db"), limit, files);
      if (!usedDb) {
        collectOpenCodeStorageSessions(join(openCodeRoot, "storage"), files);
      }
    }
    if (harness === "auto" || harness === "antigravity") {
      collectAntigravityDefaultTranscripts(files);
    }
    if (harness === "auto" || harness === "pi") {
      collectJsonlFiles(join(HOME_DIR, ".pi", "agent", "sessions"), "pi", files, 3);
    }
  }

  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return files.slice(0, limit);
}

function detectJsonlHarness(filePath: string): HarnessName {
  const firstLines = readBoundedLines(filePath).lines.slice(0, 5);
  for (const line of firstLines) {
    if (line.includes('"session_meta"') || line.includes('"response_item"')) {return "codex";}
    if (line.includes('"step_index"') && (line.includes('"USER_INPUT"') || line.includes('"PLANNER_RESPONSE"'))) {
      return "antigravity";
    }
    if (line.includes('"type":"session"') || line.includes('"type": "session"') || line.includes('"toolCall"')) {
      return "pi";
    }
  }
  const first = firstLines[0] ? parseJsonRecord(firstLines[0]) : undefined;
  if (first && typeof first.role === "string" && asRecord(first.message) && !("type" in first) && !("uuid" in first)) {
    return "cursor";
  }
  return "claude-code";
}

export function parseTraceFile(
  entry: TraceFileEntry,
  redactPaths = true,
  config: SteeringConfig = {},
): TraceEpisode | null {
  if (entry.harness === "opencode" || entry.path.includes(".db#") || entry.path.endsWith(".json")) {
    return parseOpenCodeSession(entry.path, redactPaths, config);
  }
  if (entry.harness === "codex") {return parseCodexSession(entry.path, redactPaths, config);}
  if (entry.harness === "cursor") {return parseCursorSession(entry.path, redactPaths, config);}
  if (entry.harness === "pi") {return parsePiSession(entry.path, redactPaths, config);}
  if (entry.harness === "antigravity") {return parseAntigravitySession(entry.path, redactPaths, config);}

  // Auto-detect JSONL harness when scanning a custom --dir.
  const detected = detectJsonlHarness(entry.path);
  if (detected === "codex") {return parseCodexSession(entry.path, redactPaths, config);}
  if (detected === "cursor") {return parseCursorSession(entry.path, redactPaths, config);}
  if (detected === "pi") {return parsePiSession(entry.path, redactPaths, config);}
  if (detected === "antigravity") {return parseAntigravitySession(entry.path, redactPaths, config);}
  return parseClaudeSession(entry.path, redactPaths, config);
}
