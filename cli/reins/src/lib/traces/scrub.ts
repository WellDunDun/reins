import { homedir } from "node:os";
import { basename, extname } from "node:path";
import type { TraceEpisode, TraceTurnSummary } from "../types";
import { redactText } from "./parser";

export interface DeepToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export interface DeepStateMessage {
  role: "user" | "assistant" | "tool";
  content: string;
  name?: string;
  tool_call_id?: string;
  tool_calls?: Array<DeepToolCall>;
}

// Account names can survive path removal in encoded worktree slugs and tool output.
const account = basename(homedir());
const accountPattern = account.length >= 3 ? new RegExp(account.replaceAll(/[.*+?^$()|[\]\\]/g, String.raw`\$&`), "gi") : undefined;

const SAFE_DOC_BASENAMES = new Set([
  "AGENTS.md",
  "CLAUDE.md",
  "SKILL.md",
  "README.md",
  "package.json",
  "pyproject.toml",
  "Cargo.toml",
  "tsconfig.json",
  "biome.json",
  "biome.jsonc",
  "oxlint.json",
  ".eslintrc",
  ".eslintrc.json",
  "ruff.toml",
]);

const PUBLIC_HOSTS = new Set([
  "npmjs.org",
  "www.npmjs.com",
  "registry.npmjs.org",
  "pypi.org",
  "docs.python.org",
  "nodejs.org",
  "bun.sh",
  "openrouter.ai",
]);

const EXTRA_SECRET_PATTERNS: Array<[RegExp, string]> = [
  [
    /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|$)/g,
    "[REDACTED_PRIVATE_KEY]",
  ],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED_AWS_KEY]"],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, "[REDACTED_GOOGLE_KEY]"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[REDACTED_JWT]"],
  [/(?:postgres|postgresql|mysql|mongodb(?:\+srv)?|redis|rediss|amqps?|wss?):\/\/[^\s)"'<>]+/gi, "[REDACTED_URI]"],
  [
    /(?<![A-Za-z0-9_])(["']?)([A-Z0-9_-]*(?:API[_-]?KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE[_-]?KEY|CREDENTIAL|AUTH[_-]?HEADER|AUTHORIZATION))(?![A-Za-z0-9_])\1\s*([:=])\s*(?:"(?:\\.|[^"\\\n]){6,}"|'(?:\\.|[^'\\\n]){6,}'|[^\s,'";}\]]{6,})/gi,
    "$1$2$1$3[REDACTED_SECRET]",
  ],
  [/\b[0-9a-f]{32,}\b/gi, "[REDACTED_HEX]"],
];

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const IPV4_RE = /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g;
const IPV6_RE = /\b(?:[0-9a-fA-F]{1,4}:){3,7}[0-9a-fA-F]{1,4}\b/g;
const PHONE_RE = /(?<![\w/.-])(?:\+?\d{1,3}[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}(?![\w/.-])/g;
const URL_RE = /https?:\/\/[^\s)"'<>]+/gi;
const FENCED_CODE_RE = /```[\s\S]*?(?:```|$)/g;
const HEREDOC_RE = /<<-?['"]?[A-Za-z0-9_]+['"]?[\s\S]*$/gm;
const DIFF_BLOCK_RE = /^diff --git [\s\S]*$/gm;
const PATH_RE = /(?<![A-Za-z0-9_:/])(?:~\/|\/|\.{1,2}\/|[A-Za-z0-9._-]+\/)(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+/g;

function scrubUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (host === "github.com" || host === "www.github.com") {
      return "https://github.com/[REDACTED_REPO]";
    }
    if (host === "localhost" || host === "127.0.0.1" || host === "0.0.0.0") {
      return "[REDACTED_LOCAL_URL]";
    }
    if (PUBLIC_HOSTS.has(host)) {
      return `${parsed.protocol}//${host}`;
    }
  } catch {
    // fall through to redaction
  }
  return "[REDACTED_URL]";
}

function anonymizePathToken(rawPath: string, pathMap: Map<string, string>): string {
  if (rawPath.startsWith("[REDACTED")) {return rawPath;}
  if (/^\d+(?:\/\d+)+$/.test(rawPath)) {return rawPath;}
  // Preserve skill directory structure (`skills/<name>/SKILL.md`) while stripping parent paths.
  const skillMatch = rawPath.match(/skills?\/([A-Za-z0-9._-]+)\/SKILL\.md$/i);
  if (skillMatch?.[1]) {
    return `skills/${skillMatch[1]}/SKILL.md`;
  }

  const base = basename(rawPath);
  if (SAFE_DOC_BASENAMES.has(base)) {
    return base;
  }

  // Keep common CLI subcommand/package patterns that look like paths (e.g. @scope/pkg or node_modules) anonymized safely.
  const existing = pathMap.get(rawPath);
  if (existing) {return existing;}

  const ext = extname(base);
  const alias = ext && /^\.[a-z0-9]{1,8}$/i.test(ext) ? `file_${pathMap.size + 1}${ext}` : `path_${pathMap.size + 1}`;
  pathMap.set(rawPath, alias);
  return alias;
}

/**
 * Strict scrubber applied before any trace summary can leave localhost.
 * Strips secrets, PII (emails, IPs, phones, private URLs), raw code blocks/diffs,
 * and anonymizes proprietary file/repo paths while preserving instruction filenames.
 */
export function scrubForExternalApi(text: string, pathMap = new Map<string, string>()): string {
  let out = redactText(text, true);

  // Strip raw code payloads, heredocs, and unified diffs first.
  out = out.replaceAll(FENCED_CODE_RE, "[CODE_BLOCK_OMITTED]");
  out = out.replaceAll(DIFF_BLOCK_RE, "[DIFF_OMITTED]");
  out = out.replaceAll(HEREDOC_RE, "[HEREDOC_OMITTED]");

  // Scrub secrets & credentials.
  for (const [pattern, replacement] of EXTRA_SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }

  // Scrub URLs into protected placeholders so IP/path scrubbers never mangle whitelisted URLs.
  const safeUrls: Array<string> = [];
  out = out.replaceAll(URL_RE, (match) => {
    const scrubbed = scrubUrl(match);
    if (scrubbed.startsWith("http")) {
      const idx = safeUrls.length;
      safeUrls.push(scrubbed);
      return `__SAFEURL_${idx}__`;
    }
    return scrubbed;
  });

  // Scrub PII.
  out = out.replaceAll(EMAIL_RE, "[REDACTED_EMAIL]");
  out = out.replaceAll(IPV4_RE, "[REDACTED_IP]");
  out = out.replaceAll(IPV6_RE, "[REDACTED_IP]");
  out = out.replaceAll(PHONE_RE, "[REDACTED_PHONE]");

  // Anonymize non-instruction file & repo paths consistently across the episode.
  out = out.replaceAll(PATH_RE, (match) => anonymizePathToken(match, pathMap));

  // Restore protected safe URLs.
  out = out.replaceAll(/__SAFEURL_(\d+)__/g, (_m, idxStr) => safeUrls[Number(idxStr)] ?? "[REDACTED_URL]");

  if (accountPattern) {out = out.replaceAll(accountPattern, "[REDACTED_USER]");}
  return out.replaceAll(/\s+/g, " ").trim();
}

function truncateCleanly(text: string, maxLen: number): string {
  if (text.length <= maxLen) {return text;}
  let cut = text.slice(0, maxLen);
  // Avoid clipping mid-URL or mid-[REDACTED_...] token.
  const openBracket = cut.lastIndexOf("[REDACTED");
  if (openBracket !== -1 && cut.indexOf("]", openBracket) === -1) {
    cut = cut.slice(0, openBracket).trimEnd();
  }
  const trailingUrl = cut.lastIndexOf("http");
  if (trailingUrl !== -1 && !cut.slice(trailingUrl).includes(" ")) {
    cut = cut.slice(0, trailingUrl).trimEnd();
  }
  return cut;
}

function parseLegacyToolTurn(text: string): { toolName: string; input: string; output: string } | null {
  const match = /^([\w.:-]+)\(([\s\S]*?)\)\s*->\s*([\s\S]+)$/.exec(text);
  if (!match) {return null;}
  return { toolName: match[1], input: match[2], output: match[3] };
}

function formatTurn(
  turn: TraceTurnSummary,
  pathMap: Map<string, string>,
  nextCallId: () => string,
): Array<DeepStateMessage> {
  if (turn.role === "user") {
    const scrubbed = truncateCleanly(scrubForExternalApi(turn.text, pathMap), 1200);
    return scrubbed ? [{ role: "user", content: scrubbed }] : [];
  }

  if (turn.kind === "tool_ok" || turn.kind === "tool_fail") {
    const legacy = !turn.tool_name ? parseLegacyToolTurn(turn.text) : null;
    const toolName = turn.tool_name ?? legacy?.toolName;
    const rawInput = turn.tool_input ?? legacy?.input;
    const rawOutput = turn.tool_output ?? legacy?.output;
    if (toolName) {
      const scrubbedInput = truncateCleanly(scrubForExternalApi(rawInput ?? "", pathMap), 1000);
      const scrubbedOutput = truncateCleanly(
        scrubForExternalApi(rawOutput ?? (turn.kind === "tool_fail" ? "FAIL" : "OK"), pathMap),
        800,
      );
      const id = nextCallId();
      return [
        {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id,
              type: "function",
              function: {
                name: toolName,
                arguments: JSON.stringify({ input: scrubbedInput }),
              },
            },
          ],
        },
        {
          role: "tool",
          tool_call_id: id,
          name: toolName,
          content: scrubbedOutput || (turn.kind === "tool_fail" ? "FAIL" : "OK"),
        },
      ];
    }
  }

  const scrubbed = truncateCleanly(scrubForExternalApi(turn.text, pathMap), 1200);
  if (!scrubbed) {return [];}

  const prefixMap: Record<TraceTurnSummary["kind"], string> = {
    message: "",
    skill: "[SKILL] ",
    instruction: "[INSTRUCTION] ",
    tool_fail: "[TOOL FAIL] ",
    tool_ok: "[TOOL OK] ",
  };

  return [{
    role: "assistant",
    content: `${prefixMap[turn.kind]}${scrubbed}`,
  }];
}

export function formatDeepPreviewTurn(msg: DeepStateMessage, index: number): string {
  if (msg.role === "assistant" && msg.tool_calls && msg.tool_calls.length > 0) {
    const calls = msg.tool_calls.map((c) => `${c.function.name}(${c.function.arguments})`).join(", ");
    return `#${index} ASSISTANT [TOOL_CALL]: ${msg.content ? `${msg.content} ` : ""}${calls}`;
  }
  if (msg.role === "tool") {
    return `#${index} TOOL(${msg.name ?? "tool"}): ${msg.content}`;
  }
  return `#${index} ${msg.role.toUpperCase()}: ${msg.content}`;
}

/**
 * Build a strictly scrubbed OpenAI-format message array suitable for OpenRouter `/api/v1/decisions`.
 * Preserves full trajectories up to `maxTurns` (default 400) so Raven-1's projection model can scan them.
 */
export function buildDeepState(episode: TraceEpisode, maxTurns = 400): Array<DeepStateMessage> {
  const pathMap = new Map<string, string>();
  const messages: Array<DeepStateMessage> = [];
  let callCounter = 0;
  const nextCallId = () => `call_${++callCounter}`;

  const sourceTurns = episode.timeline_turns ?? [];
  if (sourceTurns.length > 0) {
    const limit = Math.max(0, Math.floor(maxTurns));
    if (limit === 0) {return messages;}
    let selected: ReadonlyArray<TraceTurnSummary>;
    if (sourceTurns.length <= limit) {
      selected = sourceTurns;
    } else {
      const headCount = Math.min(40, Math.floor(limit / 4) || 1);
      const tailCount = limit - headCount;
      selected =
        tailCount > 0
          ? [...sourceTurns.slice(0, headCount), ...sourceTurns.slice(-tailCount)]
          : sourceTurns.slice(0, limit);
    }
    for (const turn of selected) {
      messages.push(...formatTurn(turn, pathMap, nextCallId));
    }
    return messages;
  }

  // Fallback for episodes without timeline_turns (e.g. legacy synthetic fixtures).
  if (episode.goal) {
    messages.push({ role: "user", content: scrubForExternalApi(episode.goal, pathMap).slice(0, 800) });
  }
  for (const sk of episode.skills_invoked ?? []) {
    messages.push({ role: "assistant", content: `[SKILL] Loaded skill ${scrubForExternalApi(sk, pathMap)}` });
  }
  for (const rec of episode.recoveries.slice(0, 6)) {
    const failId = nextCallId();
    const okId = nextCallId();
    messages.push(
      {
        role: "assistant",
        content: "",
        tool_calls: [{
          id: failId,
          type: "function",
          function: {
            name: rec.failed_tool,
            arguments: JSON.stringify({ input: scrubForExternalApi(rec.failed_input, pathMap).slice(0, 240) }),
          },
        }],
      },
      {
        role: "tool",
        tool_call_id: failId,
        name: rec.failed_tool,
        content: `FAIL: ${scrubForExternalApi(rec.error_signature, pathMap).slice(0, 240)}`,
      },
      {
        role: "assistant",
        content: "",
        tool_calls: [{
          id: okId,
          type: "function",
          function: {
            name: rec.recovery_tool,
            arguments: JSON.stringify({ input: scrubForExternalApi(rec.recovery_input, pathMap).slice(0, 240) }),
          },
        }],
      },
      {
        role: "tool",
        tool_call_id: okId,
        name: rec.recovery_tool,
        content: "OK",
      },
    );
  }
  for (const loop of (episode.retry_loops ?? []).slice(0, 3)) {
    messages.push({
      role: "assistant",
      content: `[TOOL FAIL] ${loop.tool_name} repeated ${loop.repeat_count}x: ${scrubForExternalApi(loop.error_signature, pathMap).slice(0, 200)}`,
    });
  }
  for (const rb of (episode.rollback_events ?? []).slice(0, 3)) {
    messages.push({
      role: "assistant",
      content: `[TOOL OK] Rollback: ${scrubForExternalApi(rb, pathMap).slice(0, 200)}`,
    });
  }
  for (const cor of episode.corrections.slice(0, 4)) {
    messages.push({
      role: "user",
      content: scrubForExternalApi(cor.user_correction, pathMap).slice(0, 400),
    });
  }

  return messages.slice(0, maxTurns * 2);
}

/**
 * Local ground-truth check: did this trace actually load an instruction file or skill?
 * Used to suppress hallucinated `context_hurt` attributions when no context was loaded.
 */
const CONTEXT_READ_TOOL_RE =
  /^\[TOOL (?:OK|FAIL)\]\s+(?:(?:read|read_file|view_file|load_skill|skill)\([^)]*\b(?:SKILL|AGENTS|CLAUDE)\.md\b|(?:exec|exec_command|shell|bash)\([^)]*\b(?:cat|head|tail|sed|nl|less|more|bat|awk|grep|rg)\b[^)]*\b(?:SKILL|AGENTS|CLAUDE)\.md\b)/i;

const DIRECT_READ_TOOL_NAME_RE = /^(?:read|read_file|view_file|load_skill|skill)$/i;
const SHELL_TOOL_NAME_RE = /^(?:exec|exec_command|shell|bash)$/i;
const SHELL_READ_CONTEXT_RE = /\b(?:cat|head|tail|sed|nl|less|more|bat|awk|grep|rg)\b[\s\S]*\b(?:SKILL|AGENTS|CLAUDE)\.md\b/i;

function hasContextToolCall(msg: DeepStateMessage): boolean {
  if (!msg.tool_calls) {return false;}
  return msg.tool_calls.some((call) => {
    const name = call.function.name;
    const args = call.function.arguments;
    if (DIRECT_READ_TOOL_NAME_RE.test(name) && /\b(?:SKILL|AGENTS|CLAUDE)\.md\b/i.test(args)) {
      return true;
    }
    if (SHELL_TOOL_NAME_RE.test(name) && SHELL_READ_CONTEXT_RE.test(args)) {
      return true;
    }
    return false;
  });
}

export function hasContextTurn(state: Array<DeepStateMessage>): boolean {
  return state.some(
    (m) =>
      m.role === "assistant" &&
      (/^\[(?:SKILL|INSTRUCTION)\]\s/.test(m.content) ||
        CONTEXT_READ_TOOL_RE.test(m.content) ||
        hasContextToolCall(m)),
  );
}
