import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { scanWorkflowsForEnforcement } from "../detection";
import { findFiles } from "../filesystem";
import type { HarnessCheck } from "../types";

interface CustomCheck {
  name: string;
  type: "file-exists" | "file-contains";
  path: string;
  pattern?: string;
}

const LINTER_FILES = [
  "biome.json",
  "biome.jsonc",
  ".eslintrc.json",
  ".eslintrc.js",
  "eslint.config.js",
  "eslint.config.mjs",
  "eslint.config.ts",
  ".oxlintrc.json",
  "oxlint.json",
  "ruff.toml",
  ".ruff.toml",
];

function checkLinter(targetDir: string): HarnessCheck {
  const found = LINTER_FILES.find((file) => existsSync(join(targetDir, file)));
  if (found) {
    return {
      code: "mechanical.linter",
      category: "mechanical",
      path: found,
      status: "pass",
      message: `Linter configured (${found}).`,
      fix: "",
    };
  }

  // Also check custom repo lint scripts or ruff inside pyproject.toml.
  const pyproject = join(targetDir, "pyproject.toml");
  if (existsSync(pyproject)) {
    try {
      if (/\[tool\.ruff/i.test(readFileSync(pyproject, "utf-8"))) {
        return {
          code: "mechanical.linter",
          category: "mechanical",
          path: "pyproject.toml",
          status: "pass",
          message: "Linter configured (ruff in pyproject.toml).",
          fix: "",
        };
      }
    } catch {
      // ignore
    }
  }

  const lintScripts = existsSync(join(targetDir, "scripts"))
    ? findFiles(join(targetDir, "scripts"), /lint|oxlint|structure/i, 2)
    : [];
  const oxlintTools = existsSync(join(targetDir, "tools", "oxlint"));
  if (lintScripts.length > 0 || oxlintTools) {
    return {
      code: "mechanical.linter",
      category: "mechanical",
      status: "pass",
      message: "Custom lint/structural enforcement detected.",
      fix: "",
    };
  }

  return {
    code: "mechanical.linter",
    category: "mechanical",
    status: "warn",
    message: "No mechanical linter configuration detected.",
    fix: "Add biome, oxlint, eslint, or ruff so style and boundary rules are enforced mechanically instead of in AGENTS.md prose.",
  };
}

function detectBackPressureSignals(targetDir: string): string[] {
  const signals: string[] = [];

  const pkgPaths = [
    join(targetDir, "package.json"),
    ...findFiles(targetDir, /^package\.json$/, 2).filter((p) => p !== join(targetDir, "package.json")),
  ];
  let hasTest = false;
  let hasTypecheck = false;
  for (const pkgPath of pkgPaths) {
    if (!existsSync(pkgPath)) continue;
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf-8")) as { scripts?: Record<string, string> };
      const scripts = pkg.scripts ?? {};
      if ("test" in scripts || "verify" in scripts) hasTest = true;
      if ("typecheck" in scripts || "type-check" in scripts || "tsc" in scripts || "verify" in scripts) {
        hasTypecheck = true;
      }
    } catch {
      // ignore
    }
  }
  if (hasTest) signals.push("test");
  if (hasTypecheck) signals.push("typecheck");

  const makefile = join(targetDir, "Makefile");
  if (existsSync(makefile)) {
    try {
      const content = readFileSync(makefile, "utf-8");
      if (/^test\s*:/m.test(content)) signals.push("make:test");
      if (/^(lint|check)\s*:/m.test(content)) signals.push("make:check");
    } catch {
      // ignore
    }
  }

  const pyproject = join(targetDir, "pyproject.toml");
  if (existsSync(pyproject)) {
    try {
      const content = readFileSync(pyproject, "utf-8");
      if (/\[tool\.(pytest|unittest)/i.test(content) || existsSync(join(targetDir, "tests")))
        signals.push("python:tests");
      if (/\[tool\.(mypy|pyright|ty)/i.test(content)) signals.push("python:typecheck");
    } catch {
      // ignore
    }
  }

  if (existsSync(join(targetDir, "Cargo.toml"))) signals.push("cargo:test+types");
  if (existsSync(join(targetDir, "go.mod"))) signals.push("go:test+types");

  return [...new Set(signals)];
}

function checkBackPressure(targetDir: string): HarnessCheck {
  const signals = detectBackPressureSignals(targetDir);
  if (signals.length >= 2 || signals.includes("cargo:test+types") || signals.includes("go:test+types")) {
    return {
      code: "mechanical.back-pressure",
      category: "mechanical",
      status: "pass",
      message: `Fast local back-pressure detected (${signals.join(", ")}).`,
      fix: "",
    };
  }
  if (signals.length === 1) {
    return {
      code: "mechanical.back-pressure",
      category: "mechanical",
      status: "warn",
      message: `Partial local back-pressure (${signals[0]} only).`,
      fix: "Add both fast unit tests and typecheck/lint scripts so agents get immediate deterministic feedback before opening a PR.",
    };
  }
  return {
    code: "mechanical.back-pressure",
    category: "mechanical",
    status: "warn",
    message: "No local test or typecheck back-pressure detected.",
    fix: "Expose fast local verification scripts (test + typecheck) and reference the exact command in AGENTS.md.",
  };
}

function checkHooks(targetDir: string): HarnessCheck {
  const detected: string[] = [];

  const claudeSettings = join(targetDir, ".claude", "settings.json");
  if (existsSync(claudeSettings)) {
    try {
      const parsed = JSON.parse(readFileSync(claudeSettings, "utf-8")) as { hooks?: Record<string, unknown> };
      if (parsed.hooks && Object.keys(parsed.hooks).length > 0) {
        detected.push(".claude/settings.json hooks");
      }
    } catch {
      // ignore
    }
  }

  const gitHooks: Array<[string, string]> = [
    [join(targetDir, ".husky"), ".husky"],
    [join(targetDir, ".githooks"), ".githooks"],
    [join(targetDir, ".lefthook.yml"), ".lefthook.yml"],
    [join(targetDir, "lefthook.yml"), "lefthook.yml"],
    [join(targetDir, ".pre-commit-config.yaml"), ".pre-commit-config.yaml"],
  ];
  for (const [full, label] of gitHooks) {
    if (existsSync(full)) detected.push(label);
  }

  if (detected.length > 0) {
    return {
      code: "mechanical.hooks",
      category: "mechanical",
      status: "pass",
      message: `Deterministic lifecycle/git hooks configured (${detected.join(", ")}).`,
      fix: "",
    };
  }

  return {
    code: "mechanical.hooks",
    category: "mechanical",
    status: "warn",
    message: "No deterministic lifecycle hooks configured (Claude hooks, husky, lefthook, pre-commit).",
    fix: "Enforce non-negotiable rules (secret scans, lint, typecheck) with Claude Code PreToolUse/PostToolUse hooks or git hooks rather than AGENTS.md prose.",
  };
}

function checkCiGates(targetDir: string): HarnessCheck {
  const workflowDir = join(targetDir, ".github", "workflows");
  const hasOtherCi =
    existsSync(join(targetDir, ".gitlab-ci.yml")) ||
    existsSync(join(targetDir, ".circleci")) ||
    existsSync(join(targetDir, "Jenkinsfile"));

  if (!existsSync(workflowDir) && !hasOtherCi) {
    return {
      code: "mechanical.ci",
      category: "mechanical",
      status: "warn",
      message: "No CI pipeline detected.",
      fix: "Add CI workflows running lint, tests, and typecheck on every push/PR.",
    };
  }

  if (!existsSync(workflowDir)) {
    return {
      code: "mechanical.ci",
      category: "mechanical",
      status: "pass",
      message: "CI pipeline detected.",
      fix: "",
    };
  }

  const steps = scanWorkflowsForEnforcement(workflowDir);
  if (steps.length >= 2) {
    return {
      code: "mechanical.ci",
      category: "mechanical",
      status: "pass",
      message: `CI enforces ${steps.length} quality gates (${steps.join(", ")}).`,
      fix: "",
    };
  }

  return {
    code: "mechanical.ci",
    category: "mechanical",
    status: "warn",
    message: `CI exists but enforces fewer than 2 quality gates (${steps.join(", ") || "none detected"}).`,
    fix: "Add lint, test, and typecheck steps to .github/workflows/.",
  };
}

function checkMcpBloat(targetDir: string): HarnessCheck | null {
  const mcpPaths = [
    join(targetDir, ".claude", "mcp.json"),
    join(targetDir, ".cursor", "mcp.json"),
    join(targetDir, ".mcp.json"),
    join(targetDir, "mcp.json"),
  ];
  for (const mcpPath of mcpPaths) {
    if (!existsSync(mcpPath)) continue;
    try {
      const config = JSON.parse(readFileSync(mcpPath, "utf-8")) as {
        mcpServers?: Record<string, unknown>;
        servers?: Record<string, unknown>;
      };
      const servers = config.mcpServers ?? config.servers ?? config;
      if (typeof servers !== "object" || servers === null || Array.isArray(servers)) continue;
      const count = Object.keys(servers).length;
      if (count > 10) {
        return {
          code: "mechanical.mcp-bloat",
          category: "mechanical",
          status: "warn",
          message: `MCP tool proliferation: ${count} servers configured (recommend <=10).`,
          fix: "Prune unused MCP servers to avoid context bloat and degraded tool selection.",
        };
      }
      if (count > 0) {
        return {
          code: "mechanical.mcp-healthy",
          category: "mechanical",
          status: "pass",
          message: `MCP server surface is lean (${count} server(s)).`,
          fix: "",
        };
      }
    } catch {
      // ignore invalid JSON
    }
  }
  return null;
}

function checkScopedRules(targetDir: string): HarnessCheck | null {
  const rulesDirs = [join(targetDir, ".claude", "rules"), join(targetDir, ".cursor", "rules")];
  for (const dir of rulesDirs) {
    if (!existsSync(dir)) continue;
    try {
      const files = readdirSync(dir).filter((f) => !f.startsWith("."));
      if (files.length > 0) {
        return {
          code: "mechanical.scoped-rules",
          category: "mechanical",
          status: "pass",
          message: `Path-scoped rule files configured (${files.length} file(s)).`,
          fix: "",
        };
      }
    } catch {
      // ignore
    }
  }
  return null;
}

function runCustomChecks(targetDir: string): HarnessCheck[] {
  const checksPath = join(targetDir, ".reins", "custom-checks.json");
  if (!existsSync(checksPath)) return [];

  let parsed: { checks?: unknown[] };
  try {
    parsed = JSON.parse(readFileSync(checksPath, "utf-8")) as { checks?: unknown[] };
  } catch {
    return [
      {
        code: "mechanical.custom-invalid",
        category: "mechanical",
        path: ".reins/custom-checks.json",
        status: "warn",
        message: "Could not parse .reins/custom-checks.json.",
        fix: "Fix JSON syntax in .reins/custom-checks.json.",
      },
    ];
  }

  if (!Array.isArray(parsed.checks)) return [];
  const results: HarnessCheck[] = [];
  for (const raw of parsed.checks) {
    if (typeof raw !== "object" || raw === null) continue;
    const check = raw as Partial<CustomCheck>;
    if (!check.name || !check.path || (check.type !== "file-exists" && check.type !== "file-contains")) continue;
    const fullPath = join(targetDir, check.path);

    if (check.type === "file-exists") {
      const ok = existsSync(fullPath);
      results.push({
        code: `custom.${check.name}`,
        category: "mechanical",
        path: check.path,
        status: ok ? "pass" : "fail",
        message: `[custom] ${check.name}: ${check.path} ${ok ? "exists" : "missing"}.`,
        fix: ok ? "" : `Restore or create ${check.path}.`,
      });
      continue;
    }

    if (check.type === "file-contains" && check.pattern) {
      if (/([+*?]\)?[+*?]|(\.\*){3,})/.test(check.pattern)) {
        results.push({
          code: `custom.${check.name}`,
          category: "mechanical",
          path: check.path,
          status: "warn",
          message: `[custom] ${check.name}: regex rejected (nested quantifiers).`,
          fix: "Simplify the regex pattern in .reins/custom-checks.json.",
        });
        continue;
      }
      if (!existsSync(fullPath)) {
        results.push({
          code: `custom.${check.name}`,
          category: "mechanical",
          path: check.path,
          status: "fail",
          message: `[custom] ${check.name}: ${check.path} missing.`,
          fix: `Create ${check.path}.`,
        });
        continue;
      }
      try {
        const regex = new RegExp(check.pattern, "i");
        const matched = regex.test(readFileSync(fullPath, "utf-8"));
        results.push({
          code: `custom.${check.name}`,
          category: "mechanical",
          path: check.path,
          status: matched ? "pass" : "fail",
          message: `[custom] ${check.name}: pattern ${matched ? "matched" : "not found"} in ${check.path}.`,
          fix: matched ? "" : `Ensure ${check.path} satisfies '${check.pattern}'.`,
        });
      } catch {
        results.push({
          code: `custom.${check.name}`,
          category: "mechanical",
          path: check.path,
          status: "warn",
          message: `[custom] ${check.name}: invalid regex pattern.`,
          fix: "Fix regex syntax in .reins/custom-checks.json.",
        });
      }
    }
  }
  return results;
}

export function inspectMechanical(targetDir: string): HarnessCheck[] {
  const checks: HarnessCheck[] = [
    checkLinter(targetDir),
    checkBackPressure(targetDir),
    checkHooks(targetDir),
    checkCiGates(targetDir),
  ];

  const mcp = checkMcpBloat(targetDir);
  if (mcp) checks.push(mcp);

  const scoped = checkScopedRules(targetDir);
  if (scoped) checks.push(scoped);

  checks.push(...runCustomChecks(targetDir));
  return checks;
}
