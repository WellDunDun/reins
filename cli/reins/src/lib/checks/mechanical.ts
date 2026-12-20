import { asRecord, parseJsonRecord, parseCustomChecksFile } from "../schemas";
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import vm from "node:vm";
import { scanWorkflowsForEnforcement } from "../detection";
import { findFiles } from "../filesystem";
import type { HarnessCheck } from "../types";
import { isContainedInRoot } from "./instructions";

const MAX_CUSTOM_CHECK_BYTES = 256 * 1024;
const MAX_CUSTOM_PATTERN_LEN = 200;
const REGEX_TIMEOUT_MS = 50;


const LINTER_FILES = [
  "oxlint.config.ts",
  "oxlint.config.mjs",
  ".oxlintrc.json",
  "oxlint.json",
  "biome.json",
  "biome.jsonc",
  ".eslintrc.json",
  ".eslintrc.js",
  "eslint.config.js",
  "eslint.config.mjs",
  "eslint.config.ts",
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
      if (/\[tool\.ruff/i.test(readFileSync(pyproject, "utf8"))) {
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

function detectBackPressureSignals(targetDir: string): Array<string> {
  const signals: Array<string> = [];

  const pkgPaths = [
    join(targetDir, "package.json"),
    ...findFiles(targetDir, /^package\.json$/, 2).filter((p) => p !== join(targetDir, "package.json")),
  ];
  let hasTest = false;
  let hasTypecheck = false;
  for (const pkgPath of pkgPaths) {
    if (!existsSync(pkgPath)) {continue;}
    try {
      const scripts = asRecord(parseJsonRecord(readFileSync(pkgPath, "utf8"))?.scripts) ?? {};
      if ("test" in scripts || "verify" in scripts) {hasTest = true;}
      if ("typecheck" in scripts || "type-check" in scripts || "tsc" in scripts || "verify" in scripts) {
        hasTypecheck = true;
      }
    } catch {
      // ignore
    }
  }
  if (hasTest) {signals.push("test");}
  if (hasTypecheck) {signals.push("typecheck");}

  const makefile = join(targetDir, "Makefile");
  if (existsSync(makefile)) {
    try {
      const content = readFileSync(makefile, "utf8");
      if (/^test\s*:/m.test(content)) {signals.push("make:test");}
      if (/^(lint|check)\s*:/m.test(content)) {signals.push("make:check");}
    } catch {
      // ignore
    }
  }

  const pyproject = join(targetDir, "pyproject.toml");
  if (existsSync(pyproject)) {
    try {
      const content = readFileSync(pyproject, "utf8");
      if (/\[tool\.(pytest|unittest)/i.test(content) || existsSync(join(targetDir, "tests")))
        {signals.push("python:tests");}
      if (/\[tool\.(mypy|pyright|ty)/i.test(content)) {signals.push("python:typecheck");}
    } catch {
      // ignore
    }
  }

  if (existsSync(join(targetDir, "Cargo.toml"))) {signals.push("cargo:test+types");}
  if (existsSync(join(targetDir, "go.mod"))) {signals.push("go:test+types");}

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
  const detected: Array<string> = [];

  const harnessHookConfigs: Array<[string, string]> = [
    [join(targetDir, ".claude", "settings.json"), ".claude/settings.json hooks"],
    [join(targetDir, ".cursor", "hooks.json"), ".cursor/hooks.json"],
    [join(targetDir, ".gemini", "settings.json"), ".gemini/settings.json hooks"],
  ];
  for (const [configPath, label] of harnessHookConfigs) {
    if (!existsSync(configPath)) {continue;}
    try {
      const parsed = parseJsonRecord(readFileSync(configPath, "utf8"));
      const hooks = asRecord(parsed?.hooks) ?? (configPath.endsWith("hooks.json") ? parsed : undefined);
      if (hooks && Object.keys(hooks).length > 0) {
        detected.push(label);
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
    if (existsSync(full)) {detected.push(label);}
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
    join(targetDir, ".gemini", "settings.json"),
    join(targetDir, ".opencode", "opencode.json"),
    join(targetDir, "opencode.json"),
    join(targetDir, ".mcp.json"),
    join(targetDir, "mcp.json"),
  ];
  for (const mcpPath of mcpPaths) {
    if (!existsSync(mcpPath)) {continue;}
    try {
      const config = parseJsonRecord(readFileSync(mcpPath, "utf8"));
      if (!config) {continue;}
      const isSettingsFile = mcpPath.endsWith("settings.json") || mcpPath.endsWith("opencode.json");
      const servers = config.mcpServers ?? config.mcp ?? config.servers ?? (isSettingsFile ? undefined : config);
      if (typeof servers !== "object" || servers === null || Array.isArray(servers)) {continue;}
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
  const rulesDirs = [
    join(targetDir, ".claude", "rules"),
    join(targetDir, ".cursor", "rules"),
    join(targetDir, ".opencode", "rules"),
  ];
  for (const dir of rulesDirs) {
    if (!existsSync(dir)) {continue;}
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

function readBoundedText(filePath: string): string {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, "r");
    const size = Math.min(statSync(filePath).size, MAX_CUSTOM_CHECK_BYTES);
    if (size === 0) {return "";}
    const buf = Buffer.allocUnsafe(size);
    const bytesRead = readSync(fd, buf, 0, size, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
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

function testRegexBounded(
  pattern: string,
  content: string,
): { ok: true; matched: boolean } | { ok: false; reason: string } {
  if (pattern.length > MAX_CUSTOM_PATTERN_LEN) {
    return { ok: false, reason: `regex exceeds ${MAX_CUSTOM_PATTERN_LEN} characters` };
  }
  if (/([+*?]\)?[+*?]|(\.\*){3,}|\\[1-9])/.test(pattern)) {
    return { ok: false, reason: "regex rejected (unsafe quantifiers or backreference)" };
  }
  try {
    // Validate compilation first.
    new RegExp(pattern, "i");
  } catch {
    return { ok: false, reason: "invalid regex pattern" };
  }
  try {
    const matched = Boolean(
      vm.runInNewContext('new RegExp(pattern, "i").test(content)', { pattern, content }, { timeout: REGEX_TIMEOUT_MS }),
    );
    return { ok: true, matched };
  } catch {
    return { ok: false, reason: `regex evaluation exceeded ${REGEX_TIMEOUT_MS}ms budget` };
  }
}

function resolveContainedCustomPath(
  rootReal: string,
  relCheckPath: string,
): { safe: boolean; fullPath: string; exists: boolean } {
  if (isAbsolute(relCheckPath)) {return { safe: false, fullPath: "", exists: false };}
  const candidate = resolve(rootReal, relCheckPath);
  if (!isContainedInRoot(rootReal, candidate)) {return { safe: false, fullPath: "", exists: false };}
  if (!existsSync(candidate)) {return { safe: true, fullPath: candidate, exists: false };}
  try {
    const actual = realpathSync(candidate);
    if (!isContainedInRoot(rootReal, actual)) {return { safe: false, fullPath: "", exists: false };}
    return { safe: true, fullPath: actual, exists: true };
  } catch {
    return { safe: false, fullPath: "", exists: false };
  }
}

function readChecks(path: string): string {
  try {return readFileSync(path, "utf8");} catch {return "";}
}

function runCustomChecks(targetDir: string): Array<HarnessCheck> {
  const checksPath = join(targetDir, ".reins", "custom-checks.json");
  if (!existsSync(checksPath)) {return [];}

  const parsed = parseCustomChecksFile(readChecks(checksPath));
  if (!parsed) {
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

  if (!parsed.checks) {return [];}
  const rootReal = realpathSync(resolve(targetDir));
  const results: Array<HarnessCheck> = [];
  for (const check of parsed.checks) {
    if (!check.name || !check.path || (check.type !== "file-exists" && check.type !== "file-contains")) {continue;}

    const resolved = resolveContainedCustomPath(rootReal, check.path);
    if (!resolved.safe) {
      results.push({
        code: `custom.${check.name}`,
        category: "mechanical",
        path: check.path,
        status: "fail",
        message: `[custom] ${check.name}: path escapes target repository (${check.path}).`,
        fix: "Restrict custom-checks.json paths to files inside the repository.",
      });
      continue;
    }

    if (check.type === "file-exists") {
      results.push({
        code: `custom.${check.name}`,
        category: "mechanical",
        path: check.path,
        status: resolved.exists ? "pass" : "fail",
        message: `[custom] ${check.name}: ${check.path} ${resolved.exists ? "exists" : "missing"}.`,
        fix: resolved.exists ? "" : `Restore or create ${check.path}.`,
      });
      continue;
    }

    if (check.type === "file-contains" && check.pattern) {
      if (!resolved.exists) {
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
        const content = readBoundedText(resolved.fullPath);
        const matchRes = testRegexBounded(check.pattern, content);
        if (!matchRes.ok) {
          results.push({
            code: `custom.${check.name}`,
            category: "mechanical",
            path: check.path,
            status: "warn",
            message: `[custom] ${check.name}: ${matchRes.reason}.`,
            fix: "Simplify the regex pattern in .reins/custom-checks.json.",
          });
          continue;
        }
        results.push({
          code: `custom.${check.name}`,
          category: "mechanical",
          path: check.path,
          status: matchRes.matched ? "pass" : "fail",
          message: `[custom] ${check.name}: pattern ${matchRes.matched ? "matched" : "not found"} in ${check.path}.`,
          fix: matchRes.matched ? "" : `Ensure ${check.path} satisfies '${check.pattern}'.`,
        });
      } catch {
        results.push({
          code: `custom.${check.name}`,
          category: "mechanical",
          path: check.path,
          status: "warn",
          message: `[custom] ${check.name}: error reading ${check.path}.`,
          fix: "Verify file permissions and path in .reins/custom-checks.json.",
        });
      }
    }
  }
  return results;
}

export function inspectMechanical(targetDir: string): Array<HarnessCheck> {
  const checks: Array<HarnessCheck> = [
    checkLinter(targetDir),
    checkBackPressure(targetDir),
    checkHooks(targetDir),
    checkCiGates(targetDir),
  ];

  const mcp = checkMcpBloat(targetDir);
  if (mcp) {checks.push(mcp);}

  const scoped = checkScopedRules(targetDir);
  if (scoped) {checks.push(scoped);}

  checks.push(...runCustomChecks(targetDir));
  return checks;
}
