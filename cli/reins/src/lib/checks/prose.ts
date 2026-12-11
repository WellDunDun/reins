import { type Dirent, existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { HarnessCheck } from "../types";
import { isContainedInRoot } from "./instructions";

interface RepoEnforcementContext {
  linterName: string;
  hasHooks: boolean;
  enforcedCapabilities: Set<string>;
}

interface ProseRulePattern {
  id: string;
  capability?: string;
  target: "lint-or-type" | "hook-or-script";
  pattern: RegExp;
  reason: string;
  fix: (ctx: RepoEnforcementContext) => string;
}

const ENFORCEABLE_PATTERNS: ProseRulePattern[] = [
  {
    id: "forbidden-import",
    target: "lint-or-type",
    pattern: /\b(?:never|don'?t|do not|forbid|avoid|must not)\s+(?:import|require)\b/i,
    reason: "Import restriction stated in prose",
    fix: (ctx) =>
      `Enforce this import boundary in ${ctx.linterName} (e.g. no-restricted-imports / custom rule whose error names the approved module), verify it fails on a violation, then delete this prose line.`,
  },
  {
    id: "no-any",
    capability: "no-any",
    target: "lint-or-type",
    pattern: /\b(?:never|don'?t|do not|avoid|forbid|no)\s+(?:use\s+)?`?any`?\s+(?:type|types)?\b|\bnoExplicitAny\b/i,
    reason: "TypeScript `any` ban stated in prose",
    fix: (ctx) =>
      `Enforce 'noExplicitAny' as an error in ${ctx.linterName} / tsconfig strict mode, verify it fails on a violation, then delete this prose line.`,
  },
  {
    id: "no-console",
    target: "lint-or-type",
    pattern: /\b(?:never|don'?t|do not|avoid|no)\s+(?:leave|use)?\s*`?console\.(?:log|debug|warn)`?/i,
    reason: "Console usage ban stated in prose",
    fix: (ctx) =>
      `Enforce no-console in ${ctx.linterName} with an error naming the project logger, verify it fails on a violation, then delete this prose line.`,
  },
  {
    id: "use-const",
    capability: "use-const",
    target: "lint-or-type",
    pattern: /\b(?:always|prefer)\s+(?:use\s+)?`?const`?\s+over\s+`?let`?\b/i,
    reason: "Variable `const` preference stated in prose",
    fix: (ctx) => `Enforce useConst in ${ctx.linterName}, then delete this prose line.`,
  },
  {
    id: "no-var",
    capability: "no-var",
    target: "lint-or-type",
    pattern: /\b(?:never|don'?t|do not|forbid|avoid|no)\s+(?:use\s+)?`?var`?\b/i,
    reason: "`var` ban stated in prose",
    fix: (ctx) => `Enforce noVar in ${ctx.linterName}, verify it fails on a violation, then delete this prose line.`,
  },
  {
    id: "default-export",
    target: "lint-or-type",
    pattern: /\b(?:never|don'?t|do not|avoid|no)\s+(?:use\s+)?default\s+exports?\b|\bprefer\s+named\s+exports?\b/i,
    reason: "Export style rule stated in prose",
    fix: (ctx) =>
      `Enforce no-default-export in ${ctx.linterName} with an error naming named exports, then delete this prose line.`,
  },
  {
    id: "import-sorting",
    capability: "organize-imports",
    target: "lint-or-type",
    pattern: /\bsort\s+imports?\s+alphabetically\b|\bkeep\s+imports?\s+sorted\b/i,
    reason: "Import-sorting rule stated in prose",
    fix: (ctx) => `Enable automated import sorting in ${ctx.linterName}, then delete this prose line.`,
  },
  {
    id: "formatting-quotes-single",
    capability: "quotes-single",
    target: "lint-or-type",
    pattern: /\b(?:use|always\s+use|prefer)\s+single\s+quotes\b/i,
    reason: "Single-quote formatting rule stated in prose",
    fix: (ctx) =>
      `Configure quoteStyle: "single" in ${ctx.linterName} / formatter config, then delete this prose line.`,
  },
  {
    id: "formatting-quotes-double",
    capability: "quotes-double",
    target: "lint-or-type",
    pattern: /\b(?:use|always\s+use|prefer)\s+double\s+quotes\b/i,
    reason: "Double-quote formatting rule stated in prose",
    fix: (ctx) =>
      `Configure quoteStyle: "double" in ${ctx.linterName} / formatter config, then delete this prose line.`,
  },
  {
    id: "formatting-prose",
    target: "lint-or-type",
    pattern: /\b(?:2|4)[\s-]space\s+indent|\b(?:always|never)\s+use\s+semicolons\b/i,
    reason: "Formatting rule stated in prose",
    fix: (ctx) =>
      `Configure indentation/semicolons in ${ctx.linterName} / formatter config, then delete this prose line.`,
  },
  {
    id: "secret-commit-prose",
    capability: "secret-hook",
    target: "hook-or-script",
    pattern: /\b(?:never|don'?t|do not)\s+commit\s+(?:secrets?|credentials?|\.env|api\s*keys?|tokens?)\b/i,
    reason: "Secret-commit ban stated in prose",
    fix: (ctx) =>
      ctx.hasHooks
        ? "Ensure your pre-commit / Claude PreToolUse hook blocks secrets (e.g. gitleaks) and link the check instead of restating prose."
        : "Enforce secret blocking mechanically with a pre-commit hook (gitleaks) or Claude PreToolUse hook, verify it blocks a dummy secret, then trim this prose.",
  },
  {
    id: "dangerous-shell-prose",
    target: "hook-or-script",
    pattern:
      /\b(?:never|don'?t|do not)\s+(?:run|execute)\s+`?(?:rm\s+-rf|git\s+push\s+--force|git\s+reset\s+--hard)`?/i,
    reason: "Destructive shell command ban stated in prose",
    fix: () =>
      "Block destructive commands mechanically with a Claude Code PreToolUse hook or branch protection rather than relying on prose alone.",
  },
];

// Lines that already point to a concrete lint rule, test, or hook script should not be flagged as unbacked prose.
const ALREADY_LINKED_TO_ENFORCER_RE =
  /\[[^\]]+\]\([^)]*(?:lint|rule|husky|pre-commit|hook|check-|oxlint|biome|eslint|ruff|test)[^)]*\)/i;

// Lines explaining meta-policy about linters/hooks (e.g. "Put deterministic rules in linters...") are not violations.
const META_POLICY_RE =
  /\binstead of (?:adding more )?prose\b|\benforce(?:d)? (?:it )?with a lint|\blink the check here\b/i;

function isRuleActive(val: unknown): boolean {
  if (val === "error" || val === "warn") return true;
  if (typeof val === "object" && val !== null && "level" in val) {
    const lvl = (val as { level?: unknown }).level;
    return lvl === "error" || lvl === "warn";
  }
  return false;
}

function parseBiomeCapabilities(biomePath: string, enforcedCapabilities: Set<string>): void {
  try {
    // Strip simple line comments so biome.jsonc parses cleanly too.
    const raw = readFileSync(biomePath, "utf-8").replace(/^\s*\/\/.*$/gm, "");
    const cfg = JSON.parse(raw) as {
      organizeImports?: { enabled?: boolean };
      formatter?: { enabled?: boolean };
      javascript?: { formatter?: { quoteStyle?: string } };
      linter?: {
        enabled?: boolean;
        rules?: {
          suspicious?: Record<string, unknown>;
          style?: Record<string, unknown>;
        };
      };
    };

    if (cfg.linter?.enabled !== false) {
      if (isRuleActive(cfg.linter?.rules?.suspicious?.noExplicitAny)) enforcedCapabilities.add("no-any");
      if (isRuleActive(cfg.linter?.rules?.style?.useConst)) enforcedCapabilities.add("use-const");
      if (isRuleActive(cfg.linter?.rules?.style?.noVar)) enforcedCapabilities.add("no-var");
    }
    if (cfg.organizeImports?.enabled === true) {
      enforcedCapabilities.add("organize-imports");
    }
    if (cfg.formatter?.enabled === true) {
      const quoteStyle = cfg.javascript?.formatter?.quoteStyle;
      if (quoteStyle === "single") enforcedCapabilities.add("quotes-single");
      if (quoteStyle === "double") enforcedCapabilities.add("quotes-double");
    }
  } catch {
    // ignore unreadable or non-JSONC config
  }
}

function detectRepoEnforcementContext(targetDir: string): RepoEnforcementContext {
  const enforcedCapabilities = new Set<string>();
  let linterName = "your linter (biome / oxlint / eslint / ruff)";

  const biomePath = existsSync(join(targetDir, "biome.json"))
    ? join(targetDir, "biome.json")
    : existsSync(join(targetDir, "biome.jsonc"))
      ? join(targetDir, "biome.jsonc")
      : null;

  if (biomePath) {
    linterName = "biome.json";
    parseBiomeCapabilities(biomePath, enforcedCapabilities);
  } else if (existsSync(join(targetDir, "tools", "oxlint")) || existsSync(join(targetDir, ".oxlintrc.json"))) {
    linterName = "oxlint";
  } else if (
    ["eslint.config.js", "eslint.config.mjs", "eslint.config.ts", ".eslintrc.json", ".eslintrc.js"].some((f) =>
      existsSync(join(targetDir, f)),
    )
  ) {
    linterName = "eslint";
  } else if (existsSync(join(targetDir, "ruff.toml")) || existsSync(join(targetDir, ".ruff.toml"))) {
    linterName = "ruff";
  }

  const hasHooks =
    existsSync(join(targetDir, ".husky")) ||
    existsSync(join(targetDir, ".githooks")) ||
    existsSync(join(targetDir, ".lefthook.yml")) ||
    existsSync(join(targetDir, "lefthook.yml")) ||
    existsSync(join(targetDir, ".pre-commit-config.yaml")) ||
    existsSync(join(targetDir, ".claude", "settings.json"));

  const preCommitPath = join(targetDir, ".husky", "pre-commit");
  if (existsSync(preCommitPath)) {
    try {
      if (/gitleaks|secret|trufflehog/i.test(readFileSync(preCommitPath, "utf-8"))) {
        enforcedCapabilities.add("secret-hook");
      }
    } catch {
      // ignore
    }
  }

  return { linterName, hasHooks, enforcedCapabilities };
}

const IGNORED_DIRS = new Set([
  ".git",
  ".worktrees",
  ".t3",
  ".conductor",
  "node_modules",
  "vendor",
  "dist",
  "build",
  ".next",
  ".venv",
  "venv",
  ".context",
  ".repos",
  ".factory",
  ".agents",
]);

function collectProseTargets(root: string): string[] {
  const candidates: string[] = [];
  const seenReal = new Set<string>();

  const addIfContained = (filePath: string): void => {
    if (!existsSync(filePath)) return;
    try {
      const actual = realpathSync(filePath);
      if (!isContainedInRoot(root, actual) || seenReal.has(actual)) return;
      seenReal.add(actual);
      candidates.push(filePath);
    } catch {
      // ignore broken symlinks
    }
  };

  function walkAgents(dir: string, depth: number): void {
    if (depth > 4) return;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name) && !(entry.name === "worktrees" && dir.endsWith("/.claude"))) {
          walkAgents(full, depth + 1);
        }
        continue;
      }
      if (entry.name === "AGENTS.md" || entry.name === "CLAUDE.md") {
        addIfContained(full);
      }
    }
  }

  walkAgents(root, 0);

  for (const rulesDir of [join(root, ".claude", "rules"), join(root, ".cursor", "rules")]) {
    if (!existsSync(rulesDir)) continue;
    let entries: Dirent[];
    try {
      entries = readdirSync(rulesDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isFile() && /\.(?:md|mdc)$/i.test(entry.name)) {
        addIfContained(join(rulesDir, entry.name));
      }
    }
  }

  return candidates;
}

function scanProseFile(root: string, filePath: string, ctx: RepoEnforcementContext): HarnessCheck[] {
  const rel = relative(root, filePath);
  let content: string;
  try {
    content = readFileSync(filePath, "utf-8");
  } catch {
    return [];
  }

  const checks: HarnessCheck[] = [];
  const lines = content.split("\n");
  let inFence = false;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? "";
    const trimmed = raw.trim();
    if (/^(?:`{3,}|~{3,})/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence || trimmed.length < 10 || trimmed.startsWith("#")) continue;
    if (ALREADY_LINKED_TO_ENFORCER_RE.test(trimmed) || META_POLICY_RE.test(trimmed)) continue;

    for (const rule of ENFORCEABLE_PATTERNS) {
      if (!rule.pattern.test(trimmed)) continue;
      const alreadyEnforced = rule.capability !== undefined && ctx.enforcedCapabilities.has(rule.capability);
      const lineNum = i + 1;
      checks.push({
        code: alreadyEnforced ? "prose.duplicate-enforced" : `prose.enforceable.${rule.target}`,
        category: "instructions",
        path: `${rel}:${lineNum}`,
        status: "warn",
        message: alreadyEnforced
          ? `Duplicate prose at ${rel}:${lineNum} (${rule.reason} — already enforced by ${ctx.linterName}/hooks): "${trimmed.slice(0, 120)}"`
          : `Enforceable prose at ${rel}:${lineNum} (${rule.reason} → ${rule.target}): "${trimmed.slice(0, 120)}"`,
        fix: alreadyEnforced
          ? `Delete line ${lineNum} in ${rel} — never keep duplicate prose beside an active deterministic check.`
          : rule.fix(ctx),
      });
      break;
    }
  }

  return checks;
}

export function inspectEnforceableProse(targetDir: string): HarnessCheck[] {
  const root = realpathSync(resolve(targetDir));
  const ctx = detectRepoEnforcementContext(root);
  const files = collectProseTargets(root);
  const findings: HarnessCheck[] = [];

  for (const file of files) {
    findings.push(...scanProseFile(root, file, ctx));
  }

  if (findings.length === 0 && files.length > 0) {
    return [
      {
        code: "prose.clean",
        category: "instructions",
        status: "pass",
        message: `No mechanically enforceable or duplicate lint prose detected across ${files.length} instruction file(s).`,
        fix: "",
      },
    ];
  }

  return findings;
}
