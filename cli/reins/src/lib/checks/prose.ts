import { inspectRepoEnforcement } from "../enforcement/proof";
import type { RepoEnforcementContext } from "../enforcement/proof";
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import type { Dirent } from 'node:fs';
import { join, relative, resolve } from "node:path";
import type { HarnessCheck } from "../types";
import { isContainedInRoot } from "./instructions";

interface ProseRulePattern {
  id: string;
  capability?: string;
  target: "lint-or-type" | "hook-or-script";
  pattern: RegExp;
  reason: string;
  fix: (ctx: RepoEnforcementContext) => string;
}

const ENFORCEABLE_PATTERNS: Array<ProseRulePattern> = [
  {
    id: "forbidden-import",
    capability: "no-restricted-imports",
    target: "lint-or-type",
    pattern: /\b(?:never|don'?t|do not|forbid|avoid|must not)\s+(?:import|require)\b/i,
    reason: "Import restriction stated in prose",
    fix: (ctx) =>
      `Enforce this import boundary in ${ctx.linterName} (e.g. no-restricted-imports / custom rule whose error names the approved module), verify it fails on a violation, then delete this prose line.`,
  },
  {
    id: "no-any",
    capability: "no-explicit-any",
    target: "lint-or-type",
    pattern: /\b(?:never|don'?t|do not|avoid|forbid|no)\s+(?:use\s+)?(?:`any`|any\b(?:\s+types?\b|(?=[.!?]|$)))|\bnoExplicitAny\b/i,
    reason: "TypeScript `any` ban stated in prose",
    fix: (ctx) =>
      `Enforce 'noExplicitAny' as an error in ${ctx.linterName}, verify it fails on a violation, then delete this prose line.`,
  },
  {
    id: "no-console",
    capability: "no-console",
    target: "lint-or-type",
    pattern: /\b(?:never|don'?t|do not|avoid|no)\s+(?:leave|use)?\s*`?console\.(?:log|debug|warn)`?/i,
    reason: "Console usage ban stated in prose",
    fix: (ctx) =>
      `Enforce no-console in ${ctx.linterName} with an error naming the project logger, verify it fails on a violation, then delete this prose line.`,
  },
  {
    id: "no-print",
    capability: "T201",
    target: "lint-or-type",
    pattern: /\b(?:never|don'?t|do not|avoid|no)\s+(?:use\s+)?`?print\s*\(/i,
    reason: "Python print ban stated in prose",
    fix: () => "Enable Ruff T201 and verify it on a print statement.",
  },
  {
    id: "unused-imports",
    capability: "no-unused-imports",
    target: "lint-or-type",
    pattern: /\b(?:never|don'?t|do not|avoid|no)\s+(?:(?:leave|use|keep)\s+)?unused\s+imports?\b/i,
    reason: "Unused import ban stated in prose",
    fix: (ctx) => `Enable the unused import rule in ${ctx.linterName} and verify it on an unused import.`,
  },
  {
    id: "unused-vars",
    capability: "no-unused-vars",
    target: "lint-or-type",
    pattern: /\b(?:never|don'?t|do not|avoid|no)\s+(?:(?:leave|use|declare)\s+)?unused\s+(?:variables?|vars?)\b/i,
    reason: "Unused variable ban stated in prose",
    fix: (ctx) => `Enable the unused variable rule in ${ctx.linterName}, then verify it on a violation.`,
  },
  {
    id: "use-const",
    capability: "prefer-const",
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
    capability: "no-default-export",
    target: "lint-or-type",
    pattern: /\b(?:never|don'?t|do not|avoid|no)\s+(?:use\s+)?default\s+exports?\b|\bprefer\s+named\s+exports?\b/i,
    reason: "Export style rule stated in prose",
    fix: (ctx) =>
      `Enforce no-default-export in ${ctx.linterName} with an error naming named exports, then delete this prose line.`,
  },
  {
    id: "import-sorting",
    capability: "sort-imports",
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
    id: "lint-hook",
    capability: "lint-hook",
    target: "hook-or-script",
    pattern: /\b(?:always|must)\s+run\s+(?:the\s+)?(?:lint|linter|eslint|oxlint|ruff|biome)\s+before\s+commit/i,
    reason: "Pre-commit lint requirement stated in prose",
    fix: () => "Run lint in a pre-commit hook and link the check.",
  },
  {
    id: "typecheck-hook",
    capability: "typecheck-hook",
    target: "hook-or-script",
    pattern: /\b(?:always|must)\s+run\s+(?:the\s+)?(?:type[- ]?check|tsc)\s+before\s+commit/i,
    reason: "Pre-commit typecheck requirement stated in prose",
    fix: () => "Run typechecking in a pre-commit hook and link the check.",
  },
  {
    id: "secret-commit-prose",
    capability: "secret-scan",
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
    capability: "destructive-hook",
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

function collectProseTargets(root: string): Array<string> {
  const candidates: Array<string> = [];
  const seenReal = new Set<string>();

  const addIfContained = (filePath: string): void => {
    if (!existsSync(filePath)) {return;}
    try {
      const actual = realpathSync(filePath);
      if (!isContainedInRoot(root, actual) || seenReal.has(actual)) {return;}
      seenReal.add(actual);
      candidates.push(actual);
    } catch {
      // ignore broken symlinks
    }
  };

  function walkAgents(dir: string, depth: number): void {
    if (depth > 4) {return;}
    let entries: Array<Dirent>;
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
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

  for (const rulesDir of [
    join(root, ".claude", "rules"),
    join(root, ".cursor", "rules"),
    join(root, ".opencode", "rules"),
  ]) {
    if (!existsSync(rulesDir)) {continue;}
    let entries: Array<Dirent>;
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

function scanProseFile(root: string, filePath: string, ctx: RepoEnforcementContext): Array<HarnessCheck> {
  const rel = relative(root, filePath);
  let content: string;
  try {
    content = readFileSync(filePath, "utf8");
  } catch {
    return [];
  }

  const checks: Array<HarnessCheck> = [];
  const lines = content.split("\n");
  let inFence = false;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? "";
    const trimmed = raw.trim();
    if (/^(?:`{3,}|~{3,})/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence || trimmed.length < 10 || trimmed.startsWith("#")) {continue;}
    if (ALREADY_LINKED_TO_ENFORCER_RE.test(trimmed) || META_POLICY_RE.test(trimmed)) {continue;}

    for (const rule of ENFORCEABLE_PATTERNS) {
      if (!rule.pattern.test(trimmed)) {continue;}
      const capability = rule.capability ?? `indent-${trimmed.match(/\b([24])[\s-]space\s+indent/i)?.[1] ?? ""}`;
      const evidence = ctx.sources.find((source) => {
        if (!source.rules.has(capability)) {return false;}
        if (capability === "no-console" && source.enforcer === "ruff") {return false;}
        if (capability === "no-restricted-imports") {
          const path = source.restrictedImport;
          return path && trimmed.includes(path);
        }
        return true;
      });
      const lineNum = i + 1;
      checks.push({
        code: evidence ? "prose.duplicate-enforced" : `prose.enforceable.${rule.target}`,
        category: "instructions",
        path: `${rel}:${lineNum}`,
        status: "warn",
        message: evidence
          ? `Duplicate prose at ${rel}:${lineNum} (${rule.reason} — ${capability} configured in ${evidence.path}): "${trimmed.slice(0, 120)}"`
          : `Enforceable prose at ${rel}:${lineNum} (${rule.reason} → ${rule.target}): "${trimmed.slice(0, 120)}"`,
        fix: evidence
          ? `Verify that ${evidence.path} covers this case, then remove line ${lineNum} in ${rel}.`
          : rule.fix(ctx),
      });
      break;
    }
  }

  return checks;
}

export function inspectEnforceableProse(targetDir: string): Array<HarnessCheck> {
  const root = realpathSync(resolve(targetDir));
  const ctx = inspectRepoEnforcement(root);
  const files = collectProseTargets(root);
  const findings: Array<HarnessCheck> = [];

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
