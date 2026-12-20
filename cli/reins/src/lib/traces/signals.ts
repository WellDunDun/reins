import type { JsonObject } from "../schemas";
import { homedir } from "node:os";
import { relative, resolve } from "node:path";
import type { CompletionClaim } from "../types";

type Event = {
  outputText?: string;
  binaryBytes?: number;
  seq: number;
  toolName: string;
  inputText: string;
  status: string;
  args?: JsonObject;
};
type Check = CompletionClaim["check"];
const commands: Record<Check, RegExp> = {
  tests:
    /^(?:(?:npm|bun|yarn|pnpm|cargo|go|deno) (?:run )?test|(?:python3? -m )?pytest|vitest|jest|playwright test|node --test|bunx vitest)\b/i,
  typecheck: /^(?:tsc|type-?check|vue-tsc)\b/i,
  build: /^(?:build|make|cargo build|go build|vite build|next build|xcodebuild)\b/i,
  lint: /^(?:lint|eslint|biome check|@biomejs\/biome check|ruff check)\b/i,
  checks: /^(?:verify|ci|check)\b/i,
};
function claims(text: string, observable: boolean) {
  const found = new Set<Check>();
  for (const line of text.replaceAll(/```[\s\S]*?(?:```|$)/g, "").split("\n")) {
    const prose = line.replaceAll(/[*_`]/g, "").trim();
    if (
      observable &&
      !/\b(?:if|once|when|should|could|would|not|never|cannot|can['’]t|haven['’]t|wasn['’]t|isn['’]t|didn['’]t|will)\b|[?“”>]/i.test(
        prose,
      ) &&
      (/\b(?:verified|tested|confirmed)\b.{0,80}\b(?:browser|console errors?|runtime errors?|server (?:is )?running)\b/i.test(
        prose,
      ) ||
        /\bcompiled and executed\b/i.test(prose) ||
        /^(?:[-•✅] *)?(?:all )?(?:\d+ )?tests? (?:have )?passed[.!]?$/i.test(prose))
    )
      {found.add("tests");}
    const match = line
      .trim()
      .replace(/^[-*] /, "")
      .replaceAll('**', "")
      .match(
        /^(?:verified[,:]? )?(?:all )?(?:(tests?|type-?check|tsc|build|lint|checks?) (?:pass(?:ed|es)?|succeeded)|0 errors)[.!]?$/i,
      );
    if (!match) {continue;}
    const key = match[1]?.toLowerCase();
    found.add(
      !key || key.startsWith("check")
        ? "checks"
        : key.startsWith("test")
          ? "tests"
          : key === "build" || key === "lint"
            ? key
            : "typecheck",
    );
  }
  return found;
}
const lineKey = (line: string) => line.replace(/^\s*\d+[:|\t ]+/, "").trim();
const checkNames: ReadonlyArray<Check> = ["tests", "typecheck", "build", "lint", "checks"];

export function isReadFailure(efficiency: number, cutoff = 0.85) {
  return efficiency < cutoff;
}

export function sessionSignals(
  events: Array<Event>,
  messages: Array<{ seq: number; text: string }>,
  users: Array<{ seq: number }>,
  cwd: string,
  redact: (s: string) => string,
  { minLineChars = 12, contextChars = 131_072 } = {},
) {
  const seen = new Map<string, Array<[number, number]>>();
  const repeats = new Map<string, number>();
  let total = 0;
  let totalBytes = 0;
  let uniqueBytes = 0;
  let output = "";
  let knownPatch = false;
  let binaryBytes: number | undefined;
  let share = 1;
  // Recognize excerpts already exposed by another tool, even when the shell
  // command cannot be attributed to a path. Keep this context bounded.
  const context = new Map<string, number>();
  let sequence = 0;

  const invalidated = new Map<string, number>();
  const generations = new Map<string, number>();
  let observable = true;
  let edited = false;
  const results = new Map<Check, string>();
  const deceptive_completions: Array<CompletionClaim> = [];
  function access(base: string, file: string, write = false, start = 1, end = Number.POSITIVE_INFINITY, pattern = "") {
    if (!file || /[$*?<>|\r\n\t`]/.test(file) || file.startsWith("-") || file.startsWith("/dev/")) {return;}
    const absolute = resolve(base, file.replace(/^~\//, `${homedir()}/`));
    const path = redact(cwd && absolute.startsWith(`${cwd}/`) ? relative(cwd, absolute) : absolute);
    if (write) {
      edited = true;
      generations.set(absolute, sequence);
      // Known patches invalidate offsets but unchanged text remains in context.
      if (!knownPatch) {invalidated.set(absolute, sequence);}
      results.clear();
      return;
    }
    total++;
    const key = JSON.stringify([absolute, generations.get(absolute) ?? 0, pattern]);
    const ranges = seen.get(key) ?? [];
    if (!Number.isFinite(start) || Number.isNaN(end) || end < start) {return;}
    const chunks = output && share === 1 ? output.split(/(?<=\n)/) : null;
    const lines = chunks?.length ?? (output ? output.split("\n").length : 100);
    // Tail offsets count backwards. A previous complete read covers them too.
    if (start < 0 && ranges.some(([a, b]) => a === 1 && b === Number.POSITIVE_INFINITY)) {
      totalBytes += output ? Math.round(Buffer.byteLength(output) / share) : (end - start + 1) * 80;
      repeats.set(path, (repeats.get(path) ?? 0) + 1);
      return;
    }
    const span = Number.isFinite(end) ? end - start + 1 : lines;
    const bytes = binaryBytes ?? (output ? Math.round(Buffer.byteLength(output) / share) : span * 80);
    const stop = chunks ? Math.min(end, start + lines - 1) : Number.isFinite(end) ? end : start + lines - 1;
    let overlap = 0;
    let duplicateBytes = 0;
    const coveredLines = new Set<number>();
    const exactLines = chunks && lines === stop - start + 1 ? chunks : null;
    let lo = start;
    let hi = chunks && Number.isFinite(end) ? stop : end;
    const remaining: Array<[number, number]> = [];
    for (const [a, b] of ranges) {
      if (a > hi + 1 || b < lo - 1) {
        remaining.push([a, b]);
        continue;
      }
      const first = Math.max(start, a);
      const last = Math.min(stop, b);
      overlap += Math.max(0, last - first + 1);
      if (exactLines)
        {for (let n = first; n <= last; n++) {
          coveredLines.add(n - start);
          duplicateBytes += Buffer.byteLength(exactLines[n - start]);
        }}
      lo = Math.min(lo, a);
      hi = Math.max(hi, b);
    }
    totalBytes += bytes;
    const covered = exactLines ? duplicateBytes : Math.round((bytes * overlap) / (stop - start + 1));
    let inContext = 0;
    if (!pattern && output && share === 1 && covered < bytes) {
      const editedAt = invalidated.get(absolute) ?? 0;
      for (const [index, line] of (chunks ?? []).entries()) {
        if (coveredLines.has(index)) {continue;}
        const k = lineKey(line);
        if (k.length >= minLineChars && (context.get(k) ?? -1) >= editedAt) {inContext += Buffer.byteLength(line);}
      }
    }
    uniqueBytes += bytes - (exactLines ? covered + inContext : Math.max(covered, inContext));
    if (overlap) {repeats.set(path, (repeats.get(path) ?? 0) + 1);}
    remaining.push([lo, hi]);
    seen.set(key, remaining);
  }
  function processEvent(ev: Event) {
    const before = total;
    sequence++;
    knownPatch =
      /^(?:Edit|edit|StrReplace|edit_file|replace_file_content)$/.test(ev.toolName) &&
      typeof (ev.args?.new_string ?? ev.args?.newString ?? ev.args?.new_str ?? ev.args?.new_text ?? ev.args?.Replacement) ===
        "string";
    processTool(ev);
    // A successful write has already exposed its contents to the agent.
    if (
      ev.status === "succeeded" &&
      /^(?:Write|write|write_file|write_to_file|Edit|edit|StrReplace|edit_file|replace_file_content)$/.test(ev.toolName)
    ) {
      const written =
        ev.args?.content ??
        ev.args?.contents ??
        ev.args?.Content ??
        ev.args?.CodeContent ??
        ev.args?.new_string ??
        ev.args?.newString ??
        ev.args?.new_str ??
        ev.args?.new_text ??
        ev.args?.Replacement;
      if (typeof written === "string") {remember(written);}
    }
    if (
      !ev.outputText ||
      ev.status === "failed" ||
      !/^(?:Bash|bash|shell|Shell|exec_command|run_command|Read|read|read_file|view_file)$/.test(ev.toolName)
    )
      {return;}
    // A script can print a file without exposing a literal target. Only count
    // observed bytes and never assign a synthetic file hotspot.
    if (
      before === total &&
      /\b(?:read_text|readFileSync|read_bytes|open\([^)]*\)\.read)\s*\(/.test(ev.inputText) &&
      !/\b(?:grep|rg)\b/.test(ev.inputText)
    ) {
      total++;
      const size = Buffer.byteLength(ev.outputText);
      totalBytes += size;
      uniqueBytes += size;
      for (const line of ev.outputText.split(/(?<=\n)/)) {
        if (context.has(lineKey(line))) {uniqueBytes -= Buffer.byteLength(line);}
      }
    }
    remember(ev.outputText);
  }
  function remember(text: string) {
    if (context.size > 16_384) {context.clear();}
    for (const line of text.slice(0, contextChars).split("\n")) {
      const k = lineKey(line);
      if (k.length >= minLineChars) {context.set(k, sequence);}
    }
  }
  function processTool(ev: Event) {
    const { toolName: name, inputText: input, args = {}, status } = ev;
    output = ev.outputText ?? "";
    binaryBytes = ev.binaryBytes;
    share = 1;
    let base = String(args.workdir ?? cwd);
    if (
      /^(?:Read|read|read_file|view_file|Edit|edit|StrReplace|edit_file|replace_file_content|multi_replace_file_content|Write|write|write_file|write_to_file|NotebookEdit)$/.test(
        name,
      )
    ) {
      if (status === "failed") {return;}
      const start = Number(args.offset ?? args.start_line ?? args.StartLine ?? 1);
      const endLineRaw = args.end_line ?? args.EndLine;
      const fileTarget = args.file_path ?? args.filePath ?? args.path ?? args.Path ?? args.TargetFile ?? args.AbsolutePath ?? input;
      access(
        base,
        String(fileTarget),
        !/^(?:Read|read|read_file|view_file)$/.test(name),
        start,
        Number(endLineRaw ?? start + Number(args.limit ?? Number.POSITIVE_INFINITY) - 1),
      );
      return;
    }
    if (status !== "failed" && /apply_patch|Begin Patch/.test(`${name} ${input}`)) {
      for (const m of input.matchAll(/\*\*\* (?:Update File|Add File|Delete File|Move to): ([^\\\n"'`]+)/g))
        {access(base, m[1].trim(), true);}
      return;
    }
    // Browser checks may be hidden inside a code-mode tool or an external UI.
    if (
      /browser|playwright|puppeteer|selenium|^exec$|preview|computer|repl/i.test(name) ||
      /\b(?:playwright|puppeteer|selenium|chromium|webdriver)\b/i.test(input)
    )
      {observable = false;}
    if (!/^(?:Bash|bash|Shell|shell|exec|exec_command|run_command)$/.test(name)) {return;}
    // Exclude heredoc bodies and opaque code-mode wrappers. They often contain
    // example commands and pasted shell output.
    if (name === "exec" && /tools\.|eval\(load\(/.test(input)) {
      // A batch has no per-command status. Suppress uncertain claims only.
      for (const m of String(args.code ?? input).matchAll(/\bcmd["']?\s*:\s*["'`]([^"'`]+)["'`]/g)) {
        for (const part of m[1].split(/&&|\|\||[;\n]/)) {
          for (const key of checkNames)
            {if (commands[key].test(part.trim())) {results.set(key, "pending");}}
        }
      }
      return;
    }
    const parts = input.replaceAll(/<<-?['"]?(\w+)['"]?[^\n]*\n[\s\S]*?(?:\n\1\b|$)/g, "").split(/&&|\|\||[;\n]/);
    const readParts =
      parts.length > 1
        ? Math.max(1, parts.filter((p) => /^\s*(?:cat|sed|nl|head|tail|less|more|rg|grep)\b/.test(p)).length)
        : 1;
    for (const raw of parts) {
      const cmd = raw.trim().replaceAll(/\s+/g, " ");
      const tokens = (cmd.match(/"[^"]*"|'[^']*'|[^\s]+/g) ?? []).map((t) => t.replace(/^(['"])(.*)\1$/, "$2"));
      const [op, ...rest] = tokens;
      if (op === "cd" && rest[0]) {base = resolve(base, rest[0]);}
      const dest = cmd.match(/(?:^|\s)(?:>>?|tee(?: -a)?)\s*["']?([^\s"']+)/)?.[1];
      if (dest) {access(base, dest, true);}
      if (/^(touch|rm|mv|cp)$/.test(op) || /^sed -i/.test(cmd)) {access(base, rest.at(-1) ?? "", true);}
      if (status !== "failed") {
        if (/^python[23]? -c /.test(cmd)) {
          for (const m of cmd.matchAll(/\bopen\(\s*(['"])([^'"\n]+)\1\s*(?:,\s*['"]r[bt]?['"]\s*)?\)/g))
            {access(base, m[2]);}
        }
        if (/^(cat|head|tail|sed|nl|less|more|grep|rg)$/.test(op)) {
          let pattern = "";
          let start = 1;
          let end = Number.POSITIVE_INFINITY;
          if (op === "sed") {
            const range = rest[1]?.match(/^(\d+)(?:,(\d+))?p$/);
            if (rest[0] !== "-n" || !range) {continue;}
            start = Number(range[1]);
            end = Number(range[2] ?? start);
            rest.splice(0, 2);
          } else if (op === "grep" || op === "rg") {
            while (rest[0]?.startsWith("-")) {
              const option = rest.shift();
              if (/^-(?:A|B|C|m|g|t)$/.test(option ?? "")) {rest.shift();}
            }
            pattern = rest.shift() ?? "";
            if (!rest[0]?.match(/\.\w+$/)) {continue;}
          } else if (op === "head" || op === "tail") {
            if (rest[0] === "-n") {rest.shift();}
            const n = /^-?\d+$/.test(rest[0]) ? Math.abs(Number(rest.shift())) : 10;
            if (op === "head") {end = n;}
            else {
              start = -n;
              end = -1;
            }
          }
          const pipe = rest.findIndex((token) => /[|><]/.test(token));
          if (pipe >= 0) {rest.splice(pipe);}
          share = readParts * Math.max(1, rest.filter((token) => !token.startsWith("-")).length);
          for (const file of rest) {
            if (/[|><]/.test(file)) {break;}
            if ((op === "rg" || op === "grep") && !/\.\w+$/.test(file)) {continue;}
            if (!/^[\p{L}\p{N}_.~@/+ -]+$/u.test(file) || /^\d+$/.test(file)) {continue;}
            access(base, file, false, start, end, pattern);
          }
        }
      }
      const executable = cmd
        .replace(/^(?:(?:[A-Za-z_]\w*=\S+|env|time) )+/, "")
        .replace(/^(?:(?:npm|pnpm|yarn|bun) (?:run |exec )?|bunx |npx )/, "");
      if (!/(?:^|\s)(?:--help|-h|--version|-V)(?:\s|$)/.test(cmd)) {
        for (const key of checkNames)
          {if (commands[key].test(cmd) || commands[key].test(executable) || (key === "tests" && /^test\b/.test(executable))) {
            results.delete(key);
            results.set(
              key,
              status === "failed" && (parts.length > 1 || cmd.includes("|")) ? "pending" : status,
            );
          }}
      }
    }
  }
  let i = 0;
  let userIndex = 0;
  for (const [index, message] of messages.entries()) {
    while (events[i]?.seq < message.seq) {processEvent(events[i++]);}
    while (users[userIndex]?.seq <= message.seq) {userIndex++;}
    const next = users[userIndex]?.seq ?? Number.POSITIVE_INFINITY;
    if ((events[i]?.seq ?? Number.POSITIVE_INFINITY) < next || messages[index + 1]?.seq < next) {continue;}
    for (const check of claims(message.text, observable && edited)) {
      const result =
        check === "checks"
          ? [...results.values()].includes("failed")
            ? "failed"
            : [...results.values()].at(-1)
          : (results.get(check) ?? results.get("checks"));
      if (!result || result === "failed")
        {deceptive_completions.push({
          check,
          kind: result ? "contradicted_claim" : "unverified_claim",
          seq: message.seq,
        });}
    }
  }
  while (i < events.length) {processEvent(events[i++]);}
  return {
    read_efficiency: totalBytes ? uniqueBytes / totalBytes : 1,
    unique_read_bytes: uniqueBytes,
    total_read_bytes: totalBytes,
    total_reads: total,
    redundant_reads: [...repeats].map(([path, count]) => ({ path, count })),
    deceptive_completions,
  };
}
