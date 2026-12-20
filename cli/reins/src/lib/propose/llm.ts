import { execFile, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Option, Schema } from "effect";
import { scrubForExternalApi as scrubText } from "../traces/scrub";

export type LlmAgent = "claude" | "codex" | "opencode" | "pi";

export interface LlmOptions {
  agent?: LlmAgent;
  model?: string;
  effort?: "low" | "medium" | "high";
  timeoutMs?: number;
  confirmSend?: boolean;
  transport?: LlmTransport;
}

export interface LlmPayload {
  system: string;
  user: string;
  character_count: number;
}

export interface LlmTransport {
  send(payload: LlmPayload, options: Pick<LlmOptions, "agent" | "model" | "effort">, signal: AbortSignal): Promise<string>;
}

const agents: ReadonlyArray<LlmAgent> = ["claude", "codex", "opencode", "pi"];

const runFile = promisify(execFile);

async function detectAgent(signal: AbortSignal): Promise<LlmAgent> {
  for (const agent of agents) {
    try {
      await runFile("which", [agent], { signal, timeout: 1000, killSignal: "SIGKILL" });
      return agent;
    } catch {
      signal.throwIfAborted();
    }
  }
  throw new Error("No supported local LLM agent found");
}

function argumentsFor(agent: LlmAgent, model?: string, effort?: LlmOptions["effort"]): Array<string> {
  const selection = model ? ["--model", model] : [];
  switch (agent) {
    case "claude":
      return ["-p", "--tools", "", "--no-session-persistence", ...selection, ...(effort ? ["--effort", effort] : [])];
    case "codex":
      return ["exec", "--skip-git-repo-check", "--ephemeral", "--sandbox", "read-only", ...selection,
        ...(effort ? ["-c", `model_reasoning_effort="${effort}"`] : []), "-"];
    case "opencode": {
      const targetModel = model && effort && !model.includes("#") ? `${model}#${effort}` : model;
      return ["run", ...(targetModel ? ["--model", targetModel] : [])];
    }
    case "pi":
      return ["-p", "--mode", "text", "--no-session", "--no-tools", "--no-extensions",
        "--no-skills", "--no-prompt-templates", ...selection, ...(effort ? ["--thinking", effort] : [])];
  }
}

// Never run an agent from the repository where it could automatically load the
// very instructions being evaluated. Keep the payload out of the process list.
const localTransport: LlmTransport = {
  async send(payload, options, signal) {
    const agent = options.agent ?? await detectAgent(signal);
    signal.throwIfAborted();
    if (!agents.includes(agent)) {throw new Error("Unsupported local LLM agent");}
    if (options.model?.startsWith("-")) {throw new Error("Invalid model name");}
    const cwd = mkdtempSync(join(tmpdir(), "reins-propose-"));
    try {
      return await new Promise<string>((resolve, reject) => {
        const child = spawn(agent, argumentsFor(agent, options.model, options.effort), {
          cwd, signal, killSignal: "SIGKILL", stdio: ["pipe", "pipe", "ignore"],
          env: agent === "opencode" ? { ...process.env, OPENCODE_PERMISSION: '{"*":"deny"}' } : process.env,
        });
        let output = "";
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
          output += chunk;
          if (output.length > 1_048_576) {
            child.kill("SIGKILL");
            reject(new Error("LLM response exceeded size limit"));
          }
        });
        child.on("error", reject);
        child.on("close", (code) => {
          if (code === 0) {resolve(output);}
          else {reject(new Error(`${agent} failed to generate a proposal`));}
        });
        child.stdin.on("error", (error) => {
          child.kill("SIGKILL");
          reject(error);
        });
        child.stdin.end(`${payload.system}\n\n${payload.user}`);
      });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  },
};

const nonBlank = Schema.String.check(Schema.isPattern(/\S/));
const draftSchema = Schema.Struct({ proposed_content: nonBlank, rationale: nonBlank });
const decodeDraft = Schema.decodeUnknownOption(draftSchema, { onExcessProperty: "error" });

function parseDraft(raw: string): typeof draftSchema.Type {
  const text = raw.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text);
  let json: unknown;
  try {
    json = JSON.parse(fenced?.[1] ?? text);
  } catch {
    throw new Error("Invalid LLM proposal JSON");
  }
  const decoded = decodeDraft(json);
  if (Option.isNone(decoded)) {throw new Error("Invalid LLM proposal fields");}
  return decoded.value;
}

export type LlmResult =
  | { sent: false; reason: "confirmation_required"; preview: LlmPayload }
  | { sent: true; draft: typeof draftSchema.Type };

// The trace scrubber flattens whitespace. Keep source line breaks only when
// they give exactly the same sanitized text as scrubbing the entire message.
// Multi-line secrets and code fences must never be exposed by splitting first.
function scrubMessage(message: string, paths: Map<string, string>): string {
  const linePaths = new Map(paths);
  const clean = scrubText(message, paths);
  if (!message.includes("\n")) {return clean;}
  const lines = message.split(/\r?\n/).map((line) => {
    const indent = /^[ \t]*/.exec(line)?.[0] ?? "";
    return indent + scrubText(line, linePaths);
  }).join("\n");
  return lines.replaceAll(/\s+/g, " ").trim() === clean ? lines : clean;
}

const fencedBlockRe = /^([ \t]*```[^\n]*\r?\n[\s\S]*?\r?\n[ \t]*```[ \t]*)$/gm;

export interface ScrubRestoration {
  scrubbed: string;
  restore: (draft: string) => string;
}

// Replace safe fenced blocks in the editable file with opaque tokens so outbound
// prompts stay scrubbed while untouched examples are restored in returned drafts.
export function prepareEditableSource(source: string): ScrubRestoration {
  const blocks = new Map<string, string>();
  const tokenized = source.replaceAll(fencedBlockRe, (block) => {
    // Only preserve blocks that do not contain secrets or PII.
    const cleanBlock = scrubText(block);
    if (cleanBlock.includes("[REDACTED") || cleanBlock.includes("[SECRET")) {return block;}
    const token = `REINS_FENCED_BLOCK_${blocks.size + 1}`;
    blocks.set(token, block);
    return token;
  });
  const paths = new Map<string, string>();
  const scrubbed = scrubMessage(tokenized, paths);
  const reversiblePaths: Array<[string, string]> = [];
  for (const [original, alias] of paths) {
    if (!original.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(original)) {
      reversiblePaths.push([alias, original]);
    }
  }
  return {
    scrubbed,
    restore(draft: string): string {
      let restored = draft;
      for (const [alias, original] of reversiblePaths) {
        restored = restored.replaceAll(alias, original);
      }
      for (const [token, block] of blocks) {
        restored = restored.replaceAll(token, block);
      }
      return restored;
    },
  };
}

export function previewLlmPrompt(system: string, user: string): LlmPayload {
  const paths = new Map<string, string>();
  const cleanSystem = scrubMessage(system, paths);
  const cleanUser = scrubMessage(user, paths);
  return { system: cleanSystem, user: cleanUser, character_count: cleanSystem.length + cleanUser.length };
}

export async function runLlm(input: LlmOptions & {
  system: string;
  user: string;
  validatePayload?: (payload: LlmPayload) => void;
}): Promise<LlmResult> {
  const preview = previewLlmPrompt(input.system, input.user);
  input.validatePayload?.(preview);
  if (input.confirmSend !== true) {return { sent: false, reason: "confirmation_required", preview };}
  const { agent, model, effort, timeoutMs = 60_000, transport = localTransport } = input;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new RangeError("Invalid LLM timeout");
  }
  const controller = new AbortController();
  const deadline = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener("abort", () => reject(new Error("LLM request timed out")), { once: true });
  });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await Promise.race([transport.send(preview, { agent, model, effort }, controller.signal), deadline]);
    return { sent: true, draft: parseDraft(response) };
  } finally {
    clearTimeout(timer);
  }
}
