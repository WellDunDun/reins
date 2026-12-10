import { createHash } from "node:crypto";
import { type Dirent, closeSync, existsSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { ErrorRecoveryArc, HarnessName, TraceEpisode, UserCorrection } from "../types";

const HOME_DIR = homedir();
const MAX_LINES_PER_FILE = 2500;
const MAX_LINE_BYTES = 262_144; // Skip giant embedded screenshot/base64 lines without dropping later lines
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

const SHELL_TOOLS = new Set(["Bash", "Shell", "shell", "exec", "exec_command"]);
const DIAGNOSTIC_ONLY_SHELL_RE =
  /^\s*(?:ls|cat|head|tail|sed\s+-n|rg|grep|find|pwd|which|git\s+status|git\s+diff|git\s+log)\b/i;

const FLUFF_RE =
  /^(?:y|yes|yep|yeah|no|nope|ok|okay|k|sure|thanks|thank you|thx|ty|lgtm|looks good|sounds good|go ahead|do it|continue|proceed|both|approved|merge it|ship it|nice|great|awesome|cool|perfect|done)[.!?\s]*$/i;

const HARNESS_NOISE_PATTERNS: RegExp[] = [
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
  /^<INSTRUCTIONS>/i,
  /^#\s*Response annotations:/i,
  /^#?\s*AGENTS\.md instructions for\b/i,
  /^The following is the Codex agent history\b/i,
  /^You are in a side chat beside the main thread\b/i,
  /^This session is being continued from a previous conversation/i,
  /\bSynthetic session visibility test\b/i,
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

function stableId(prefix: string, ...parts: string[]): string {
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

/**
 * Normalize worktree paths (T3 Code, Codex, Conductor, Claude Code) back to the canonical repo name.
 */
export function canonicalProjectName(cwd: string): string {
  if (!cwd) return "unknown";
  const normalized = cwd.replace(/\\/g, "/").replace(/\/+$/, "");

  const patterns: RegExp[] = [
    /\/\.t3\/worktrees\/([^/]+)(?:\/|$)/,
    /\/\.codex\/worktrees\/[^/]+\/([^/]+)(?:\/|$)/,
    /\/conductor\/workspaces\/([^/]+)(?:\/|$)/,
    /\/([^/]+)\/\.claude\/worktrees(?:\/|$)/,
    /\/([^/]+)\/\.worktrees(?:\/|$)/,
    /\/Documents\/GitHub\/([^/]+)(?:\/|$)/,
    /-Documents-GitHub-([A-Za-z0-9._-]+)/,
  ];
  for (const re of patterns) {
    const match = normalized.match(re);
    if (match?.[1]) return match[1];
  }

  const base = basename(normalized);
  return base || "unknown";
}

const WORKTREE_PATTERNS: RegExp[] = [
  /\/\.t3\/worktrees\/([^/]+)(?:\/|$)/,
  /\/\.codex\/worktrees\/[^/]+\/([^/]+)(?:\/|$)/,
  /\/conductor\/workspaces\/([^/]+)(?:\/|$)/,
  /\/([^/]+)\/\.claude\/worktrees(?:\/|$)/,
  /\/([^/]+)\/\.worktrees(?:\/|$)/,
];

function extractWorktreeRepoName(cwd: string): string | null {
  const normalized = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
  for (const re of WORKTREE_PATTERNS) {
    const match = normalized.match(re);
    if (match?.[1]) return match[1];
  }
  return null;
}

export function matchesTargetRepo(episode: Pick<TraceEpisode, "project" | "cwd">, targetDir: string): boolean {
  const targetAbs = resolve(targetDir).replace(/\\/g, "/").replace(/\/+$/, "");
  const targetName = canonicalProjectName(targetAbs).toLowerCase();

  if (episode.cwd) {
    const expanded = (episode.cwd.startsWith("~") ? `${HOME_DIR}${episode.cwd.slice(1)}` : episode.cwd)
      .replace(/\\/g, "/")
      .replace(/\/+$/, "");
    if (expanded === targetAbs || expanded.startsWith(`${targetAbs}/`)) return true;

    const worktreeRepo = extractWorktreeRepoName(expanded);
    if (worktreeRepo && worktreeRepo.toLowerCase() === targetName) return true;

    // Concrete non-worktree checkout in a different directory must NOT match by basename alone.
    return false;
  }

  return episode.project.toLowerCase() === targetName;
}

/**
 * SelfTune-inspired eligibility gate: drops conversational fluff, inter-agent relays,
 * harness wrappers, response annotations, and synthetic eval prompts.
 */
export function isIntentEligible(rawText: string): boolean {
  const text = rawText.trim();
  if (text.length < 12) return false;
  if (FLUFF_RE.test(text)) return false;
  for (const pattern of HARNESS_NOISE_PATTERNS) {
    if (pattern.test(text)) return false;
  }
  // Drop raw JSON dumps or pure code/diff pastes masquerading as user prompts.
  if (text.startsWith("{") && text.endsWith("}")) return false;
  if (text.startsWith("diff --git ")) return false;
  return true;
}

/**
 * Unwrap Codex JS-repl wrappers like `text(await tools.exec_command({cmd:"..."}))`
 * into the actual inner shell command so fixes read cleanly.
 */
export function unwrapCodexInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";

  // Match cmd:"..." or cmd:'...' or cmd:`...`
  const backtickMatch = trimmed.match(/exec_command\(\s*\{[\s\S]*?\bcmd\s*:\s*`([\s\S]*?)`/);
  if (backtickMatch?.[1]) return backtickMatch[1].trim();

  const doubleQuoteMatch = trimmed.match(/exec_command\(\s*\{[\s\S]*?\bcmd\s*:\s*"((?:[^"\\]|\\.)*)"/);
  if (doubleQuoteMatch?.[1]) {
    return doubleQuoteMatch[1].replace(/\\n/g, "\n").replace(/\\"/g, '"').trim();
  }

  const singleQuoteMatch = trimmed.match(/exec_command\(\s*\{[\s\S]*?\bcmd\s*:\s*'((?:[^'\\]|\\.)*)'/);
  if (singleQuoteMatch?.[1]) {
    return singleQuoteMatch[1].replace(/\\n/g, "\n").replace(/\\'/g, "'").trim();
  }

  return trimmed;
}

/**
 * Unwrap Codex JSON tool output envelopes (`{exit_code, output, chunk_id}`) or structured text blocks.
 */
export function unwrapToolOutput(raw: unknown): { text: string; exitCode: number | null } {
  if (raw === null || raw === undefined) return { text: "", exitCode: null };

  let str: string;
  if (typeof raw === "string") {
    str = raw;
  } else if (Array.isArray(raw)) {
    str = raw
      .map((item) => {
        if (typeof item === "string") return item;
        if (typeof item === "object" && item !== null && "text" in item) {
          return String((item as { text?: unknown }).text ?? "");
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  } else if (typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (typeof obj.output === "string") {
      const code = typeof obj.exit_code === "number" ? obj.exit_code : null;
      return { text: obj.output, exitCode: code };
    }
    str = JSON.stringify(raw);
  } else {
    str = String(raw);
  }

  const trimmed = str.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (typeof parsed.output === "string") {
        const code = typeof parsed.exit_code === "number" ? parsed.exit_code : null;
        return { text: parsed.output, exitCode: code };
      }
      if (typeof parsed.value === "object" && parsed.value !== null) {
        const val = parsed.value as Record<string, unknown>;
        if (typeof val.output === "string") {
          const code = typeof val.exit_code === "number" ? val.exit_code : null;
          return { text: val.output, exitCode: code };
        }
      }
    } catch {
      // not valid JSON
    }
  }

  // Codex plain-text envelope: "Process exited with code 1\nOutput:\n..."
  const exitMatch = trimmed.match(/Process exited with code (\d+)/i);
  const exitCode = exitMatch?.[1] ? Number.parseInt(exitMatch[1], 10) : null;
  return { text: trimmed, exitCode };
}

/**
 * Extract the real diagnostic line from a tool error output.
 * Returns null if the output only contains generic non-actionable noise ("Exit code 1", "Script error:").
 */
export function extractErrorSignature(rawOutput: string): string | null {
  const { text } = unwrapToolOutput(rawOutput);
  const cleaned = text
    .replace(/<tool_use_error>([\s\S]*?)<\/tool_use_error>/gi, "$1")
    .replace(/\r\n/g, "\n")
    .trim();
  if (!cleaned) return null;

  const lines = cleaned
    .split("\n")
    .map((line) => line.trim())
    .filter(
      (line) =>
        line.length > 0 && !line.startsWith("Warning: truncated output") && !line.startsWith("Total output lines:"),
    );

  const strongPatterns: RegExp[] = [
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
  ];

  for (const line of lines) {
    if (GENERIC_ERROR_SIGNATURES.has(line.toLowerCase())) continue;
    if (strongPatterns.some((re) => re.test(line))) {
      return line.slice(0, 220);
    }
  }

  // Fallback: first non-generic line that isn't a bare exit code or shell prompt.
  for (const line of lines) {
    const lower = line.toLowerCase();
    if (GENERIC_ERROR_SIGNATURES.has(lower)) continue;
    if (/^(?:exit code|process exited with code)\s+\d+/i.test(line)) continue;
    if (/^chunk_id|^wall_time_seconds|^session_id|^output:$/i.test(line)) continue;
    if (line.length >= 16) return line.slice(0, 220);
  }

  return null;
}

const HEAD_PRESERVE_LINES = 100;

interface BoundedReadResult {
  lines: string[];
  stableMtimeMs: number; // 0 when file changed mid-read so caller does not cache a stale snapshot
}

function readBoundedLinesOnce(filePath: string): string[] {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, "r");
    const head: string[] = [];
    const tailBudget = Math.max(100, MAX_LINES_PER_FILE - HEAD_PRESERVE_LINES);
    const tailRing: string[] = [];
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
      if (bytesRead <= 0) break;
      const chunk = buf.subarray(0, bytesRead).toString("utf-8");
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

function readBoundedLines(filePath: string): BoundedReadResult {
  for (let attempt = 0; attempt < 2; attempt++) {
    let beforeMtime = 0;
    let beforeSize = 0;
    try {
      const stBefore = statSync(filePath);
      beforeMtime = stBefore.mtimeMs;
      beforeSize = stBefore.size;
    } catch {
      return { lines: [], stableMtimeMs: 0 };
    }

    const lines = readBoundedLinesOnce(filePath);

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
  if (toolName !== "Bash" && toolName !== "Shell" && toolName !== "shell" && toolName !== "exec") {
    return false;
  }
  const head = outputText.slice(0, 1200);
  if (/^Script completed\b/i.test(head.trim())) return false;
  return (
    /^(?:Error|TypeError|SyntaxError|ReferenceError|ModuleNotFoundError|Traceback|fatal:|FAIL\s)/m.test(head) ||
    /\b(?:Cannot find module|command not found|fatal: the remote end hung up unexpectedly|MCP app actions are stale|Build failed with \d+ error)\b/i.test(
      head,
    )
  );
}

function summarizeClaudeToolInput(toolName: string, input: Record<string, unknown>): string {
  if (toolName === "Bash" || toolName === "Shell") return String(input.command ?? "");
  if (toolName === "Read" || toolName === "Write" || toolName === "Edit") {
    return String(input.file_path ?? input.path ?? "");
  }
  if (toolName === "Grep" || toolName === "Glob") {
    return `${String(input.pattern ?? "")} ${String(input.path ?? "")}`.trim();
  }
  return JSON.stringify(input).slice(0, 240);
}

function extractFilesFromTool(toolName: string, inputText: string): string[] {
  if (toolName === "Read" || toolName === "Write" || toolName === "Edit") {
    return inputText ? [inputText] : [];
  }
  const matches = inputText.match(
    /(?:[\w.-]+\/)+[\w.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|cts|py|rs|go|md|json|yml|yaml|toml)/g,
  );
  return matches ? [...new Set(matches)].slice(0, 6) : [];
}

function extractCommandTokens(cmd: string): Set<string> {
  const stop = new Set(["cd", "ls", "cat", "head", "tail", "echo", "env", "run", "the", "and", "2>&1"]);
  return new Set(
    cmd
      .toLowerCase()
      .split(/[^a-z0-9:._/-]+/)
      .filter((tok) => tok.length >= 3 && !stop.has(tok)),
  );
}

const MUTATING_FILE_TOOLS = new Set(["Edit", "Write", "apply_patch", "NotebookEdit"]);

interface VerifiedRecoveryMatch {
  toolName: string;
  inputText: string;
  outputText: string;
}

function findVerifiedRecovery(events: ToolEvent[], failedIdx: number, rawSig: string): VerifiedRecoveryMatch | null {
  const failed = events[failedIdx];
  if (!failed) return null;

  const isFailedShell = SHELL_TOOLS.has(failed.toolName);
  const failedTokens = extractCommandTokens(failed.inputText);
  const failedInputTrimmed = failed.inputText.trim();
  const isStaleReadError = /file has been modified since read/i.test(rawSig);
  const windowEnd = Math.min(events.length, failedIdx + 9);

  let interveningMutation: ToolEvent | null = null;

  for (let j = failedIdx + 1; j < windowEnd; j++) {
    const candidate = events[j];
    // Require a completed, terminal success — ignore pending or failed calls.
    if (!candidate || candidate.status !== "succeeded") continue;
    const trimmedInput = candidate.inputText.trim();
    if (!trimmedInput) continue;

    // Allow Read on the same file when Write/Edit failed with "File has been modified since read".
    if (isStaleReadError && candidate.toolName === "Read" && trimmedInput === failedInputTrimmed) {
      return { toolName: candidate.toolName, inputText: candidate.inputText, outputText: candidate.outputText };
    }

    if (isFailedShell) {
      if (MUTATING_FILE_TOOLS.has(candidate.toolName)) {
        interveningMutation = candidate;
        continue;
      }
      if (!SHELL_TOOLS.has(candidate.toolName)) continue;

      // Exact rerun of the failed command succeeding AFTER an intervening edit/fix confirms recovery.
      if (trimmedInput === failedInputTrimmed) {
        if (interveningMutation) {
          return {
            toolName: candidate.toolName,
            inputText: `${interveningMutation.toolName}(${interveningMutation.inputText.trim().slice(0, 100)}) -> ${trimmedInput}`,
            outputText: candidate.outputText,
          };
        }
        continue;
      }

      if (DIAGNOSTIC_ONLY_SHELL_RE.test(trimmedInput)) continue;

      const candTokens = extractCommandTokens(trimmedInput);
      let sharedTokens = 0;
      for (const tok of failedTokens) {
        if (candTokens.has(tok)) sharedTokens++;
      }

      // Require demonstrable connection to the failed command (no unrelated shell fallback).
      if (sharedTokens > 0) {
        return { toolName: candidate.toolName, inputText: candidate.inputText, outputText: candidate.outputText };
      }

      // Record a non-diagnostic mutating shell step (e.g. `npm install` or `git config ...`) in case a rerun follows.
      interveningMutation = candidate;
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
  events: ToolEvent[],
  userMessages: UserMessage[],
  redactPaths: boolean,
): { recoveries: ErrorRecoveryArc[]; corrections: UserCorrection[] } {
  const recoveries: ErrorRecoveryArc[] = [];
  const seenArcKeys = new Set<string>();

  for (let i = 0; i < events.length; i++) {
    const failed = events[i];
    if (!failed || failed.status !== "failed") continue;

    const rawSig = extractErrorSignature(failed.outputText);
    if (!rawSig) continue;

    const recovery = findVerifiedRecovery(events, i, rawSig);
    if (!recovery) continue;

    const sig = redactText(rawSig, redactPaths);
    const failedIn = redactText(failed.inputText, redactPaths).slice(0, 320);
    const recIn = redactText(recovery.inputText, redactPaths).slice(0, 320);
    const recOut = redactText(unwrapToolOutput(recovery.outputText).text, redactPaths).slice(0, 240);

    const dedupKey = `${sig.toLowerCase().slice(0, 80)}|${recIn.toLowerCase().slice(0, 80)}`;
    if (seenArcKeys.has(dedupKey)) continue;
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
      recovery_outcome: recOut,
    });
  }

  const corrections: UserCorrection[] = [];
  for (let idx = 1; idx < userMessages.length; idx++) {
    const msg = userMessages[idx];
    if (!msg) continue;
    if (!isIntentEligible(msg.text)) continue;
    if (!CORRECTION_SIGNALS_RE.test(msg.text)) continue;

    const preceding = [...events].reverse().find((ev) => ev.seq < msg.seq);
    const followup = events.find((ev) => ev.seq > msg.seq);

    const cleanedCorrection = redactText(msg.text.replace(/\s+/g, " ").trim(), redactPaths).slice(0, 360);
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

export function parseClaudeSession(filePath: string, redactPaths = true): TraceEpisode | null {
  const { lines, stableMtimeMs } = readBoundedLines(filePath);
  if (lines.length === 0) return null;

  let sessionId = basename(filePath, ".jsonl");
  let cwd = "";
  let firstTimestamp = "";
  let seq = 0;

  const events: ToolEvent[] = [];
  const pendingByCallId = new Map<string, ToolEvent>();
  const userMessages: UserMessage[] = [];
  const commandsRun: string[] = [];
  const filesTouched = new Set<string>();

  for (const line of lines) {
    if (!line.trim()) continue;
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (typeof rec.sessionId === "string" && rec.sessionId) sessionId = rec.sessionId;
    if (typeof rec.cwd === "string" && rec.cwd && !cwd) cwd = rec.cwd;
    const ts = typeof rec.timestamp === "string" ? rec.timestamp : "";
    if (ts && !firstTimestamp) firstTimestamp = ts;

    const msg = rec.message as { role?: string; content?: unknown } | undefined;
    if (!msg) continue;

    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (typeof block !== "object" || block === null) continue;
        const b = block as Record<string, unknown>;
        if (b.type !== "tool_use") continue;
        const toolName = String(b.name ?? "Tool");
        const callId = String(b.id ?? `call_${seq}`);
        const inputObj = (typeof b.input === "object" && b.input !== null ? b.input : {}) as Record<string, unknown>;
        const inputText = summarizeClaudeToolInput(toolName, inputObj);
        const ev: ToolEvent = {
          seq: ++seq,
          callId,
          toolName,
          inputText,
          outputText: "",
          status: "pending",
          timestamp: ts || firstTimestamp,
        };
        events.push(ev);
        pendingByCallId.set(callId, ev);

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
        userMessages.push({ seq: ++seq, text: msg.content, timestamp: ts || firstTimestamp });
      } else if (Array.isArray(msg.content)) {
        const textParts: string[] = [];
        for (const block of msg.content) {
          if (typeof block !== "object" || block === null) continue;
          const b = block as Record<string, unknown>;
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
          userMessages.push({ seq: ++seq, text: joined, timestamp: ts || firstTimestamp });
        }
      }
    }
  }

  if (events.length === 0 && userMessages.length === 0) return null;

  const project = canonicalProjectName(cwd);
  const eligibleGoal = userMessages.find((m) => isIntentEligible(m.text))?.text ?? userMessages[0]?.text ?? "";
  const { recoveries, corrections } = buildRecoveriesAndCorrections(
    sessionId,
    "claude-code",
    project,
    events,
    userMessages,
    redactPaths,
  );

  return {
    session_id: sessionId,
    harness: "claude-code",
    project,
    cwd: redactText(cwd, redactPaths),
    timestamp: firstTimestamp || new Date(stableMtimeMs || Date.now()).toISOString(),
    source_path: filePath,
    source_mtime_ms: stableMtimeMs,
    goal: redactText(eligibleGoal.replace(/\s+/g, " ").trim(), redactPaths).slice(0, 260),
    commands_run: [...new Set(commandsRun)].slice(0, 25),
    files_touched: [...filesTouched].slice(0, 25),
    tool_count: events.length,
    error_count: events.filter((e) => e.status === "failed").length,
    recoveries,
    corrections,
  };
}

export function parseCodexSession(filePath: string, redactPaths = true): TraceEpisode | null {
  const { lines, stableMtimeMs } = readBoundedLines(filePath);
  if (lines.length === 0) return null;

  let sessionId = basename(filePath, ".jsonl");
  let cwd = "";
  let firstTimestamp = "";
  let seq = 0;

  const events: ToolEvent[] = [];
  const pendingByCallId = new Map<string, ToolEvent>();
  const userMessages: UserMessage[] = [];
  const commandsRun: string[] = [];
  const filesTouched = new Set<string>();

  for (const line of lines) {
    if (!line.trim()) continue;
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    const ts = typeof rec.timestamp === "string" ? rec.timestamp : "";
    if (ts && !firstTimestamp) firstTimestamp = ts;
    const type = String(rec.type ?? "");
    const payload = (typeof rec.payload === "object" && rec.payload !== null ? rec.payload : {}) as Record<
      string,
      unknown
    >;

    if (type === "session_meta") {
      if (typeof payload.id === "string" && payload.id) sessionId = payload.id;
      if (typeof payload.cwd === "string" && payload.cwd && !cwd) cwd = payload.cwd;
      continue;
    }

    if (type === "response_item") {
      const itemType = String(payload.type ?? "");
      if (itemType === "message" && payload.role === "user") {
        const { text } = unwrapToolOutput(payload.content);
        if (text.trim()) {
          userMessages.push({ seq: ++seq, text: text.trim(), timestamp: ts || firstTimestamp });
        }
        continue;
      }

      if (itemType === "function_call" || itemType === "custom_tool_call") {
        const rawTool = String(payload.name ?? "exec");
        const callId = String(payload.call_id ?? `call_${seq}`);
        let rawInput = "";
        if (typeof payload.arguments === "string") {
          try {
            const parsedArgs = JSON.parse(payload.arguments) as Record<string, unknown>;
            rawInput = String(parsedArgs.cmd ?? parsedArgs.command ?? parsedArgs.code ?? payload.arguments);
          } catch {
            rawInput = payload.arguments;
          }
        } else if (typeof payload.input === "string") {
          rawInput = payload.input;
        }

        const unwrapped = unwrapCodexInput(rawInput);
        const toolName = rawTool === "exec" && unwrapped !== rawInput.trim() ? "shell" : rawTool;
        const ev: ToolEvent = {
          seq: ++seq,
          callId,
          toolName,
          inputText: unwrapped,
          outputText: "",
          status: "pending",
          timestamp: ts || firstTimestamp,
        };
        events.push(ev);
        pendingByCallId.set(callId, ev);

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
            /^(?:Error|TypeError|SyntaxError|ReferenceError|fatal|Traceback|FAIL\s)/m.test(text.slice(0, 600)) ||
            /\b(?:Cannot find module|command not found)\b/.test(text.slice(0, 600));
          const isErr =
            (exitCode !== null && exitCode !== 0) ||
            (exitCode === null && !startedWithScriptCompleted && hasExplicitFailureLine);
          ev.status = isErr ? "failed" : isStillRunning ? "pending" : "succeeded";
        }
      }
    }
  }

  if (events.length === 0 && userMessages.length === 0) return null;

  const project = canonicalProjectName(cwd);
  const eligibleGoal = userMessages.find((m) => isIntentEligible(m.text))?.text ?? userMessages[0]?.text ?? "";
  const { recoveries, corrections } = buildRecoveriesAndCorrections(
    sessionId,
    "codex",
    project,
    events,
    userMessages,
    redactPaths,
  );

  return {
    session_id: sessionId,
    harness: "codex",
    project,
    cwd: redactText(cwd, redactPaths),
    timestamp: firstTimestamp || new Date(stableMtimeMs || Date.now()).toISOString(),
    source_path: filePath,
    source_mtime_ms: stableMtimeMs,
    goal: redactText(eligibleGoal.replace(/\s+/g, " ").trim(), redactPaths).slice(0, 260),
    commands_run: [...new Set(commandsRun)].slice(0, 25),
    files_touched: [...filesTouched].slice(0, 25),
    tool_count: events.length,
    error_count: events.filter((e) => e.status === "failed").length,
    recoveries,
    corrections,
  };
}

export interface TraceFileEntry {
  path: string;
  harness: HarnessName;
  mtimeMs: number;
}

function collectJsonlFiles(rootDir: string, harness: HarnessName, out: TraceFileEntry[], maxDepth = 5): void {
  if (!existsSync(rootDir)) return;

  function walk(dir: string, depth: number): void {
    if (depth > maxDepth) return;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.name.endsWith(".jsonl") && !entry.name.startsWith("session_index")) {
        try {
          const st = statSync(full);
          if (st.size > 0) {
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

export function discoverTraceFiles(options?: {
  harness?: "auto" | HarnessName;
  sourceDir?: string;
  limit?: number;
}): TraceFileEntry[] {
  const harness = options?.harness ?? "auto";
  const limit = options?.limit ?? 200;
  const files: TraceFileEntry[] = [];

  if (options?.sourceDir) {
    const dir = resolve(options.sourceDir);
    if (harness === "claude-code" || harness === "auto") {
      collectJsonlFiles(dir, "claude-code", files);
    }
    if (harness === "codex") {
      collectJsonlFiles(dir, "codex", files);
    }
  } else {
    if (harness === "auto" || harness === "claude-code") {
      collectJsonlFiles(join(HOME_DIR, ".claude", "projects"), "claude-code", files);
    }
    if (harness === "auto" || harness === "codex") {
      collectJsonlFiles(join(HOME_DIR, ".codex", "sessions"), "codex", files);
    }
  }

  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return files.slice(0, limit);
}

export function parseTraceFile(entry: TraceFileEntry, redactPaths = true): TraceEpisode | null {
  if (entry.harness === "codex") return parseCodexSession(entry.path, redactPaths);
  // Auto-detect Codex JSONL when scanning a custom --dir.
  const firstLines = readBoundedLines(entry.path).lines.slice(0, 3);
  if (firstLines.some((l) => l.includes('"session_meta"') || l.includes('"response_item"'))) {
    return parseCodexSession(entry.path, redactPaths);
  }
  return parseClaudeSession(entry.path, redactPaths);
}
