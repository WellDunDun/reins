import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, join, resolve } from "node:path";
import { isContainedInRoot } from "../checks/instructions";
import { asRecord, parseJsonRecord } from "../schemas";
import { redactText } from "../traces/parser";

export const PROOF_RULE_KINDS = [
  "no-explicit-any", "no-var", "no-console", "no-unused-vars", "no-restricted-imports", "secret-scan",
  "no-default-export", "prefer-const", "no-unused-imports", "sort-imports", "multiple-imports",
] as const;
export type ProofRuleKind = (typeof PROOF_RULE_KINDS)[number];
type Enforcer = "oxlint" | "eslint" | "biome" | "ruff" | "hook";

export interface EnforcementProofResult {
  rule_kind: ProofRuleKind;
  enforcer: Enforcer | "none";
  config_path: string | null;
  command_run: string;
  violating_exit_code: number | null;
  violating_caught: boolean;
  compliant_exit_code: number | null;
  compliant_passed: boolean;
  proven: boolean;
  diagnostic_excerpt: string;
  verified_at: string;
}

interface Source {
  enforcer: Enforcer;
  path: string;
  rules: Set<string>;
  scopedExemptions?: Set<string>;
  restrictedImport?: string;
  scanner?: Array<string>;
  dynamic?: boolean;
  needsEffectTsgo?: boolean;
}

export interface RepoEnforcementContext {
  linterName: string;
  hasHooks: boolean;
  enforcedCapabilities: Set<string>;
  sources: Array<Source>;
}

function readConfig(root: string, path: string): string | undefined {
  try {
    const file = realpathSync(join(root, path));
    if (!isContainedInRoot(root, file)) {return undefined;}
    const stat = statSync(file);
    if (stat.isFile() && stat.size <= 512 * 1024) {return readFileSync(file, "utf8");}
  } catch {
    // Missing or unreadable configuration is not evidence.
  }
  return undefined;
}

// Preserve comment-like text inside quoted options and module paths.
function uncomment(text: string): string {
  return text.replaceAll(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    (match) => match.startsWith("/") ? " " : match);
}

function active(value: unknown): boolean {
  const level = asRecord(value)?.level ?? value;
  return level === "error" || level === "warn";
}

const BIOME_RULES = new Map([
  ["noExplicitAny", "no-explicit-any"], ["noVar", "no-var"], ["useConst", "prefer-const"],
  ["noConsole", "no-console"], ["noUnusedVariables", "no-unused-vars"], ["noUnusedImports", "no-unused-imports"],
  ["noRestrictedImports", "no-restricted-imports"], ["noDefaultExport", "no-default-export"],
]);

function biome(source: Source, text: string): void {
  const cfg = parseJsonRecord(uncomment(text).replaceAll(/,\s*([}\]])/g, "$1"));
  if (!cfg) {return;}
  const linter = asRecord(cfg.linter);
  if (linter?.enabled !== false) {
    for (const group of Object.values(asRecord(linter?.rules) ?? {})) {
      for (const [key, value] of Object.entries(asRecord(group) ?? {})) {
        const name = BIOME_RULES.get(key);
        if (!name || !active(value)) {continue;}
        source.rules.add(name);
        if (key === "noRestrictedImports") {
          const options = asRecord(asRecord(value)?.options);
          source.restrictedImport = Object.keys(asRecord(options?.paths) ?? {})[0];
        }
      }
    }
  }
  const actions = asRecord(asRecord(cfg.assist)?.actions);
  if (Array.isArray(cfg.overrides)) {
    for (const entry of cfg.overrides) {
      const rules = asRecord(asRecord(asRecord(entry)?.linter)?.rules);
      for (const group of Object.values(rules ?? {})) {
        for (const [key, value] of Object.entries(asRecord(group) ?? {})) {
          const name = BIOME_RULES.get(key);
          const level = asRecord(value)?.level ?? value;
          if (name && (level === "off" || level === "allow")) {
            source.scopedExemptions ??= new Set();
            source.scopedExemptions.add(name);
          }
        }
      }
    }
  }
  if (asRecord(cfg.organizeImports)?.enabled === true || asRecord(actions?.source)?.organizeImports === "on") {
    source.rules.add("sort-imports");
  }
  const formatter = asRecord(cfg.formatter);
  const js = asRecord(asRecord(cfg.javascript)?.formatter);
  if (formatter?.enabled === true && js?.enabled !== false) {
    source.rules.add("formatter");
    const style = js?.quoteStyle;
    if (style === "single" || style === "double") {source.rules.add(`quotes-${style}`);}
    const width = js?.indentWidth ?? formatter.indentWidth;
    if ((js?.indentStyle ?? formatter.indentStyle) === "space" && (width === 2 || width === 4)) {
      source.rules.add(`indent-${width}`);
    }
  }
}

// Cloudflare 0.3 inherits these source-file rules from nkzw. Its test overrides
// (including no-explicit-any: off) do not apply to ordinary .ts fixtures.
const CLOUDFLARE = [
  "typescript/no-explicit-any", "no-console", "no-unused-vars", "no-var", "prefer-const",
  "typescript/consistent-type-imports", "typescript/no-non-null-assertion", "typescript/no-unsafe-assignment",
  "typescript/no-unsafe-argument", "typescript/no-unsafe-call", "typescript/no-unsafe-member-access",
  "typescript/no-unsafe-return", "typescript/no-unsafe-type-assertion", "typescript/no-floating-promises",
  "typescript/no-misused-promises", "typescript/unbound-method", "typescript/switch-exhaustiveness-check",
];

function unquote(value: string): string {
  return value.replaceAll(/^['"]|['"]$/g, "");
}

function readRule(source: Source, key: string, options: Array<string>): void {
  const name = key.replace(/^@typescript-eslint\//, "typescript/");
  const level = unquote(options[0] ?? "");
  if (/^(?:off|0|allow)$/.test(level)) {
    source.rules.delete(name);
    return;
  }
  if (!/^(?:warn|error|1|2|deny)$/.test(level)) {return;}
  source.rules.add(name);
  if (name === "no-restricted-imports" || name === "typescript/no-restricted-imports") {
    const path = options.slice(1).find((v, i) => /^["']/.test(v) && options[i + 2] !== ":");
    if (path) {source.restrictedImport = unquote(path).replaceAll("*", "reins");}
  }
  if (name === "quotes" || name.endsWith("/quotes")) {
    const style = unquote(options[2] ?? "");
    if (style === "single" || style === "double") {source.rules.add(`quotes-${style}`);}
  }
}

function tokensOf(text: string): Array<string> {
  return text.match(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[\w$@/-]+|[^\s]/g) ?? [];
}

function jsRules(source: Source, raw: string): void {
  const text = uncomment(raw);
  const tokens = tokensOf(text);
  const preset = text.match(/\bimport\s+([\w$]+)\s+from\s+["']@cloudflare\/oxlint-config["']/)?.[1];
  const inheritsPreset = preset && (
    text.includes(`...${preset}`) || text.includes(`export default ${preset}`) ||
    text.match(/["']?extends["']?\s*:\s*\[([^\]]*)\]/)?.[1]?.split(/[,\s]+/).includes(preset)
  );
  const extendsPackage = /["']?extends["']?\s*:\s*\[?\s*["']@cloudflare\/oxlint-config["']/.test(text);
  if (source.enforcer === "oxlint" && (inheritsPreset || extendsPackage)) {
    for (const name of CLOUDFLARE) {source.rules.add(name);}
    source.scopedExemptions ??= new Set();
    source.scopedExemptions.add("no-explicit-any");
    source.scopedExemptions.add("typescript/no-explicit-any");
  }

  if (source.path.endsWith(".yml")) {
    let inRules = false;
    for (const line of text.split("\n")) {
      if (/^\S/.test(line)) {inRules = /^rules\s*:/.test(line);}
      const match = inRules && line.match(/^\s+['"]?([\w@/-]+)['"]?\s*:\s*(.+)/);
      if (match) {readRule(source, match[1], tokensOf(match[2]).filter((v) => v !== "["));}
    }
  }
  // Read only literal rule entries. Skip nested option objects and record scoped
  // overrides that disable a rule so callers know coverage is partial.
  let depth = 0;
  let rulesDepth = -1;
  let overrideDepth = -1;
  let overrideRulesDepth = -1;
  for (const [index, token] of tokens.entries()) {
    if (token === "{" || token === "[") {
      depth++;
      const key = tokens[index - 1] === ":" ? unquote(tokens[index - 2] ?? "") : "";
      if (key === "overrides") {overrideDepth = depth;}
      if (key === "rules") {
        if (overrideDepth < 0) {rulesDepth = depth;}
        else {overrideRulesDepth = depth;}
      }
    } else if (token === "}" || token === "]") {
      if (depth === rulesDepth) {rulesDepth = -1;}
      if (depth === overrideRulesDepth) {overrideRulesDepth = -1;}
      if (depth === overrideDepth) {overrideDepth = -1;}
      depth--;
    } else if ((depth === rulesDepth || depth === overrideRulesDepth) && token === ":") {
      const array = tokens[index + 1] === "[";
      const start = index + (array ? 2 : 1);
      let end = start + 1;
      if (array) {
        let nested = 1;
        while (end < tokens.length && nested > 0) {
          if (tokens[end] === "[") {nested++;}
          if (tokens[end] === "]") {nested--;}
          end++;
        }
      }
      if (depth === rulesDepth) {
        readRule(source, unquote(tokens[index - 1]), tokens.slice(start, end));
      } else {
        const name = unquote(tokens[index - 1]).replace(/^@typescript-eslint\//, "typescript/");
        const level = unquote(tokens[start] ?? "");
        if (/^(?:off|0|allow)$/.test(level)) {
          source.scopedExemptions ??= new Set();
          source.scopedExemptions.add(name);
          if (name.startsWith("typescript/")) {source.scopedExemptions.add(name.slice("typescript/".length));}
          if (name === "import/no-default-export") {source.scopedExemptions.add("no-default-export");}
          if (name === "import/order" || name === "simple-import-sort/imports") {
            source.scopedExemptions.add("sort-imports");
          }
        }
      }
    }
  }
  for (const name of source.rules) {
    if (name.startsWith("typescript/")) {
      const rule = name.slice("typescript/".length);
      source.rules.add(rule);
      if (source.enforcer === "eslint") {source.rules.add(`@typescript-eslint/${rule}`);}
    }
    if (name === "import/no-default-export") {source.rules.add("no-default-export");}
    if (name === "import/order" || name === "simple-import-sort/imports") {source.rules.add("sort-imports");}
  }
  if (source.enforcer === "oxlint" && (/@effect\/tsgo\b|["']effecttsgo\//.test(text))) {
    source.needsEffectTsgo = true;
  }
  const effectPresetMatch = text.match(
    /\bimport\s*\{\s*[\w$]+(?:\s+as\s+([\w$]+))?\s*\}\s*from\s*["']@effect\/tsgo\/oxlint-presets["']/,
  );
  const effectPresetDefault = text.match(
    /\bimport\s*\{\s*([\w$]+)\s*\}\s*from\s*["']@effect\/tsgo\/oxlint-presets["']/,
  );
  const effectPreset = effectPresetMatch?.[1] ?? effectPresetDefault?.[1];
  if (/\.[cm]?[jt]s$/.test(source.path)) {
    source.dynamic = !declarativeConfig(text, [preset, effectPreset].filter((v): v is string => Boolean(v)));
  }
}

// Only allow the linter to load a literal config, optionally wrapped in
// defineConfig with the known presets. Inspection itself never imports JS.
function declarativeConfig(text: string, presets: Array<string> = []): boolean {
  const body = text
    .replace(/^\s*import\s+[\w$]+\s+from\s+["']@cloudflare\/oxlint-config["']\s*;?/m, "")
    .replace(/^\s*import\s*\{[^}]+\}\s*from\s*["']@effect\/tsgo\/oxlint-presets["']\s*;?/m, "")
    .replace(/^\s*import\s*{\s*defineConfig\s*}\s*from\s*["'](?:oxlint|eslint\/config)["']\s*;?/m, "")
    .trim().replace(/^(?:export\s+default\s+|module\.exports\s*=\s*)/, "")
    .replace(/;\s*$/, "").replace(/^defineConfig\s*\(([\s\S]*)\)$/, "$1");
  const presetSet = new Set(presets);
  const tokens = tokensOf(body);
  return tokens.every((token, i) => {
    if (/^["']/.test(token) || /^(?:true|false|null|\d+|[{}[\],:])$/.test(token)) {return true;}
    if (/^[\w$]+$/.test(token) && tokens[i + 1] === ":") {return true;}
    if (presetSet.size === 0) {return false;}
    return presetSet.has(token) || token === "." || token === "?" ||
      (token === "(" && tokens[i - 1] === ".") || token === ")" ||
      (tokens[i - 1] === "." && /^(?:env|rules|ignorePatterns|overrides)$/.test(token));
  });
}

const RUFF_RULES = new Map([
  ["F401", "no-unused-imports"], ["F841", "no-unused-vars"], ["T201", "no-console"],
  ["I001", "sort-imports"], ["E401", "multiple-imports"],
]);

function priority(code: string, patterns: Array<string>): number {
  return patterns.reduce((best, pattern) => Math.max(best,
    pattern === "ALL" ? 0 : code.startsWith(pattern) ? pattern.length : -1), -1);
}

function ruff(source: Source, raw: string): boolean {
  const text = raw.replaceAll(/#[^\n]*/g, "");
  const project = source.path === "pyproject.toml";
  const sections = text.split(/(?=^[ \t]*\[[\w.-]+\])/m);
  let select = ["E4", "E7", "E9", "F"];
  const extend: Array<string> = [];
  const ignore: Array<string> = [];
  let found = !project;
  for (const section of sections) {
    const header = section.trim().match(/^\[([\w.-]+)\]/)?.[1] ?? "";
    if (project && header !== "tool.ruff" && !header.startsWith("tool.ruff.")) {continue;}
    found = true;
    const group = header.replace(/^tool\.ruff\.?/, "");
    if (group === "format") {
      source.rules.add("formatter");
      const style = section.match(/quote-style\s*=\s*["'](single|double)["']/)?.[1];
      if (style) {source.rules.add(`quotes-${style}`);}
    }
    if (group === "lint.per-file-ignores" || group === "per-file-ignores") {
      for (const [code, kind] of RUFF_RULES) {
        if (section.includes(`"${code}"`) || section.includes(`'${code}'`)) {
          source.scopedExemptions ??= new Set();
          source.scopedExemptions.add(kind);
        }
      }
      continue;
    }
    if (group !== "" && group !== "lint") {continue;}
    for (const match of section.matchAll(/^\s*(?:lint\.)?(select|extend-select|ignore|extend-ignore)\s*=\s*\[([^\]]*)\]/gm)) {
      const codes = match[2].match(/[A-Z]+\d*/g) ?? [];
      if (match[1] === "select") {select = codes;}
      else if (match[1] === "extend-select") {extend.push(...codes);}
      else {ignore.push(...codes);}
    }
  }
  if (!found) {return false;}
  const selected = [...select, ...extend];
  for (const code of new Set([...selected, ...RUFF_RULES.keys()])) {
    if (priority(code, selected) <= priority(code, ignore)) {continue;}
    source.rules.add(code);
    const name = RUFF_RULES.get(code);
    if (name) {source.rules.add(name);}
  }
  return true;
}

function hookCommands(value: unknown): Array<string> {
  if (Array.isArray(value)) {return value.flatMap(hookCommands);}
  const object = asRecord(value);
  if (!object || object.enabled === false || object.disabled === true) {return [];}
  if (typeof object.command === "string") {return [object.command];}
  return Object.values(object).flatMap(hookCommands);
}

function hooks(root: string): Array<Source> {
  const paths = [".claude/settings.json", ".cursor/hooks.json", ".gemini/settings.json",
    ".lefthook.yml", "lefthook.yml", ".pre-commit-config.yaml"];
  for (const dir of [".husky", ".githooks"]) {
    try {
      const folder = realpathSync(join(root, dir));
      if (!isContainedInRoot(root, folder)) {continue;}
      for (const name of readdirSync(folder).sort()) {
        if (!name.startsWith(".") && name !== "_") {paths.push(join(dir, name));}
      }
    } catch {
      // Optional hook directories.
    }
  }
  const result: Array<Source> = [];
  for (const path of paths) {
    const raw = readConfig(root, path);
    if (raw === undefined) {continue;}
    const cfg = path.endsWith(".json") ? parseJsonRecord(raw) : undefined;
    const text = path.endsWith(".json")
      ? hookCommands(cfg?.disableAllHooks === true ? undefined : cfg?.hooks).join("\n")
      : raw.replaceAll(/(?:^|\s)#[^\n]*/gm, "");
    const source: Source = { enforcer: "hook", path, rules: new Set() };
    // Run the quoted ERE as data in a bounded child. Never execute a hook
    // script or pass its shell syntax to the subprocess.
    const pattern = text.match(/\bgrep\s+-[a-zA-Z]*E[a-zA-Z]*\s+['"]([^'"\n]{1,256})['"]/i)?.[1];
    if (pattern && /ghp_|sk-|api[_-]?key|secret|token/i.test(pattern)) {
      source.rules.add("secret-scan");
      source.scanner = ["awk", "-v", `pattern=${pattern}`, '$0 ~ pattern { print "Secret pattern matched"; exit 1 }'];
    }
    if (/\b(?:gitleaks|trufflehog|detect-secrets|git-secrets|secretlint|secrets?[-_ ]?(?:scan|check)|(?:scan|check|block)[-_ ]?secrets?)\b/i.test(text)) {
      source.rules.add("secret-scan");
      if (/\bgitleaks\b/i.test(text)) {source.scanner = ["gitleaks", "dir", "--redact", "--no-banner"];}
      else if (/\btrufflehog\b/i.test(text)) {source.scanner = ["trufflehog", "filesystem", "--no-verification", "--fail"];}
    }
    if (/\b(?:lint|eslint|oxlint|ruff|biome|lint-staged)\b/i.test(text)) {source.rules.add("lint-hook");}
    if (/\b(?:tsc|type[-_ ]?check|mypy|pyright)\b/i.test(text)) {source.rules.add("typecheck-hook");}
    if (/destructive|dangerous|rm\s+-rf|git\s+(?:push\s+--force|reset\s+--hard)/i.test(text)) {
      source.rules.add("destructive-hook");
    }
    result.push(source);
  }
  return result;
}

const CONFIGS: Array<[Enforcer, Array<string>]> = [
  ["oxlint", ["oxlint.config.ts", "oxlint.config.mjs", "oxlint.config.js", ".oxlintrc.json"]],
  ["eslint", ["eslint.config.ts", "eslint.config.js", "eslint.config.mjs", "eslint.config.cjs",
    ".eslintrc.json", ".eslintrc.js", ".eslintrc.cjs", ".eslintrc.yml"]],
  ["biome", ["biome.json", "biome.jsonc"]],
  ["ruff", [".ruff.toml", "ruff.toml", "pyproject.toml"]],
];

export function inspectRepoEnforcement(targetDir: string): RepoEnforcementContext {
  const root = realpathSync(targetDir);
  const sources: Array<Source> = [];
  for (const [enforcer, paths] of CONFIGS) {
    for (const path of paths) {
      const text = readConfig(root, path);
      if (text === undefined) {continue;}
      const source: Source = { enforcer, path, rules: new Set() };
      if (enforcer === "biome") {biome(source, text);}
      else if (enforcer === "ruff") {
        if (!ruff(source, text)) {continue;}
      } else {jsRules(source, text);}
      sources.push(source);
      break;
    }
  }
  const names = sources.map((s) => s.enforcer);
  if (!names.includes("oxlint") && existsSync(join(root, "tools/oxlint"))) {names.push("oxlint");}
  const hookSources = hooks(root);
  sources.push(...hookSources);
  const enforcedCapabilities = new Set(sources.flatMap((s) => [...s.rules]));
  for (const [name, alias] of [["no-explicit-any", "no-any"], ["prefer-const", "use-const"],
    ["secret-scan", "secret-hook"], ["sort-imports", "organize-imports"]]) {
    if (enforcedCapabilities.has(name)) {enforcedCapabilities.add(alias);}
  }
  return {
    sources, enforcedCapabilities, hasHooks: hookSources.length > 0,
    linterName: names.join(" / ") || "your linter (biome / oxlint / eslint / ruff)",
  };
}

interface Fixture {
  bad: string;
  good: string;
  diagnostic: RegExp;
}

const JS_FIXTURES: Partial<Record<ProofRuleKind, Fixture>> = {
  "no-explicit-any": { bad: "export const value: any = 1;", good: "export const value = 1;", diagnostic: /no-explicit-any|noExplicitAny/ },
  "no-var": { bad: "export var value = 1;", good: "export const value = 1;", diagnostic: /no-var\b|noVar\b/ },
  "no-console": { bad: 'console.log("probe");', good: "export const value = 1;", diagnostic: /no-console|noConsole/ },
  "no-unused-vars": { bad: "const unused = 1;\nexport {};", good: "export const unused = 1;", diagnostic: /no-unused-vars|noUnusedVariables/ },
  "no-unused-imports": { bad: 'import { sep } from "node:path";', good: 'export { sep } from "node:path";', diagnostic: /noUnusedImports|no-unused-imports/ },
  "prefer-const": { bad: "let value = 1;\nexport { value };", good: "const value = 1;\nexport { value };", diagnostic: /prefer-const|useConst/ },
  "no-default-export": { bad: "export default 1;", good: "export const value = 1;", diagnostic: /no-default-export|noDefaultExport/ },
  "sort-imports": {
    bad: 'import { z } from "z";\nimport { a } from "a";\nexport const out = [a, z];',
    good: 'import { a } from "a";\nimport { z } from "z";\nexport const out = [a, z];',
    diagnostic: /sort-imports|organizeImports|import\/order|simple-import-sort/,
  },
};

const PY_FIXTURES: Partial<Record<ProofRuleKind, Fixture>> = {
  "no-unused-imports": { bad: "import os", good: "import os\n\ncwd = os.getcwd()", diagnostic: /F401/ },
  "no-unused-vars": { bad: "def probe():\n    value = 1", good: "def probe():\n    return 1", diagnostic: /F841/ },
  "no-console": { bad: 'print("probe")', good: 'value = "probe"', diagnostic: /T201/ },
  "sort-imports": { bad: "import sys\nimport os\n\npaths = (sys.path, os.sep)", good: "import os\nimport sys\n\npaths = (sys.path, os.sep)", diagnostic: /I001/ },
  "multiple-imports": { bad: "import os, sys\n\npaths = (sys.path, os.sep)", good: "import os\nimport sys\n\npaths = (sys.path, os.sep)", diagnostic: /E401/ },
};

function fixtureFor(source: Source, kind: ProofRuleKind, pattern?: string): Fixture | undefined {
  if (kind === "secret-scan") {
    const prefix = source.scanner?.[2]?.includes("sk-") ? "sk-" : "ghp_";
    return { bad: `token = "${prefix}${"REINSsynthetic0123".repeat(2)}"`, good: 'token = ""', diagnostic: /./ };
  }
  if (kind === "no-restricted-imports") {
    return {
      bad: `import ${JSON.stringify(pattern ?? source.restrictedImport ?? "restricted")};`,
      good: "export {};", diagnostic: /no-restricted-imports|noRestrictedImports/,
    };
  }
  return source.enforcer === "ruff" ? PY_FIXTURES[kind] : JS_FIXTURES[kind];
}

interface ProofOptions {
  targetDir: string;
  ruleKind: ProofRuleKind;
  trustConfig?: boolean;
  customCommand?: string;
  pattern?: string;
}

function commandFor(root: string, source: Source, options: ProofOptions): Array<string> {
  if (source.dynamic && options.trustConfig !== true) {return [];}
  const config = join(root, source.path);
  if (options.customCommand) {
    return options.customCommand.trim().match(/"[^"]+"|'[^']+'|\S+/g)?.map(unquote) ?? [];
  }
  switch (source.enforcer) {
    case "oxlint":
      return source.needsEffectTsgo && existsSync(join(root, "node_modules/.bin/effect-tsgo"))
        ? ["effect-tsgo", "oxlint", "--config", config]
        : ["oxlint", "--config", config];
    case "eslint": return ["eslint", "--config", config];
    case "biome": return ["biome", options.ruleKind === "sort-imports" ? "check" : "lint", "--config-path", config];
    case "ruff": return ["ruff", "check", "--no-cache", "--no-fix", "--config", config];
    case "hook": return source.scanner ?? [];
  }
}

function prove(options: ProofOptions, sources: Array<Source>): EnforcementProofResult {
  const { ruleKind: kind, customCommand } = options;
  const root = resolve(options.targetDir);
  const source = sources.find((s) =>
    s.rules.has(kind) && (!s.dynamic || options.trustConfig === true) && (s.enforcer !== "hook" || s.scanner),
  ) ??
    sources.find((s) => s.rules.has(kind)) ??
    (customCommand ? { enforcer: "hook", path: "", rules: new Set<string>() } satisfies Source : undefined);
  const result: EnforcementProofResult = {
    rule_kind: kind, enforcer: source?.enforcer ?? "none", config_path: source?.path || null,
    command_run: "", violating_exit_code: null, compliant_exit_code: null,
    violating_caught: false, compliant_passed: false, proven: false,
    diagnostic_excerpt: "", verified_at: new Date().toISOString(),
  };
  if (!source) {return result;}
  const fixture = fixtureFor(source, kind, options.pattern);
  const [tool, ...args] = commandFor(root, source, options);
  if (!tool || !fixture) {
    result.diagnostic_excerpt = source.dynamic && options.trustConfig !== true
      ? "Skipped dynamic configuration. Pass --trust-config in a trusted repository to execute it."
      : "No supported fixture or scanner for this configuration.";
    return result;
  }

  const local = tool === "ruff" ? join(root, ".venv/bin/ruff") : join(root, "node_modules/.bin", tool);
  const binary = tool.includes("/") ? resolve(root, tool) : existsSync(local) ? local : tool;
  const env = {
    PATH: [process.env.PATH, join(root, "node_modules/.bin")].join(delimiter),
    NO_COLOR: "1",
    ESLINT_USE_FLAT_CONFIG: source.path.startsWith(".eslintrc") ? "false" : "true",
  };
  const extension = kind === "secret-scan" ? "txt" : source.enforcer === "ruff" ? "py"
    : source.enforcer === "eslint" && kind !== "no-explicit-any" ? "js" : "ts";
  const cwd = mkdtempSync(join(tmpdir(), "reins-proof-"));
  try {
    // Give both cases the very same path so filename overrides cannot skew the proof.
    const file = join(cwd, `probe.${extension}`);
    const target = tool === "gitleaks" || tool === "trufflehog" ? cwd : file;
    const argv = args.includes("{file}") ? args.map((arg) => arg === "{file}" ? target : arg) : [...args, target];
    const displayArgs = tool === "awk" ? ["-v", "pattern=<hook-regex>", "<scanner>", target] : argv;
    result.command_run = redactText([basename(tool), ...displayArgs].join(" ").replaceAll(cwd, "<tmp>"));
    function run(content: string) {
      writeFileSync(file, `${content}\n`);
      const child = spawnSync(binary, argv, {
        cwd: tool === "effect-tsgo" ? root : cwd,
        encoding: "utf8", timeout: 15_000, maxBuffer: 512 * 1024, killSignal: "SIGKILL",
        env: { ...env, HOME: cwd, TMPDIR: cwd },
      });
      const output = [child.stdout, child.stderr, child.error?.message].filter(Boolean).join("\n").trim();
      return { code: child.error ? null : child.status, output };
    }
    const bad = run(fixture.bad);
    const good = run(fixture.good);
    result.violating_exit_code = bad.code;
    result.compliant_exit_code = good.code;
    result.violating_caught = bad.code !== null && bad.code !== 0 && bad.output.length > 0 &&
      (Boolean(customCommand) || fixture.diagnostic.test(bad.output));
    result.compliant_passed = good.code === 0;
    result.proven = result.violating_caught && result.compliant_passed;
    result.diagnostic_excerpt = redactText(bad.output.replaceAll(cwd, "<tmp>")).slice(0, 400);
    return result;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

export function proveEnforcementRule(options: ProofOptions): EnforcementProofResult {
  return prove(options, inspectRepoEnforcement(options.targetDir).sources);
}

export function proveAllRepoRules(targetDir: string, options: { trustConfig?: boolean } = {}): Array<EnforcementProofResult> {
  const { sources } = inspectRepoEnforcement(targetDir);
  return PROOF_RULE_KINDS.flatMap((ruleKind) => sources.some((s) => s.rules.has(ruleKind))
    ? [prove({ targetDir, ruleKind, trustConfig: options.trustConfig }, sources)] : []);
}
