import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { inspectEnforceableProse } from "../checks/prose";
import { inspectRepoEnforcement, proveAllRepoRules, proveEnforcementRule } from "./proof";

const roots: Array<string> = [];

function repository(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "reins-config-"));
  roots.push(root);
  for (const [file, text] of Object.entries(files)) {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) {rmSync(root, { recursive: true, force: true });}
});

describe("static enforcement inspection", () => {
  test("applies Cloudflare source defaults, global disables and scoped exceptions", () => {
    const root = repository({
      "oxlint.config.ts": `import cf from "@cloudflare/oxlint-config";
        export default { extends: [cf], rules: { "no-console": "off" },
          overrides: [{ files: ["*.test.ts"], rules: { "no-var": "off" } }] };`,
    });
    const rules = inspectRepoEnforcement(root).enforcedCapabilities;
    for (const kind of ["no-explicit-any", "no-var", "no-unused-vars", "typescript/no-unsafe-return"]) {
      expect(rules.has(kind)).toBe(true);
    }
    expect(rules.has("no-console")).toBe(false);
    expect(rules.has("no-default-export")).toBe(false);
  });

  test("honors explicit Oxlint JSON rules and ignores commented settings", () => {
    const root = repository({
      ".oxlintrc.json": `{ "rules": { /* "no-console": "error", */ "no-var": "deny",
        "typescript/no-explicit-any": ["warn"], "no-unused-vars": "off" } }`,
    });
    const rules = inspectRepoEnforcement(root).enforcedCapabilities;
    expect(rules.has("no-var")).toBe(true);
    expect(rules.has("no-any")).toBe(true);
    expect(rules.has("no-unused-vars")).toBe(false);
    expect(rules.has("no-console")).toBe(false);
  });

  test("reads flat ESLint rule arrays without executing config code", () => {
    const root = repository({
      "eslint.config.mjs": `throw new Error("must never execute");
        export default [{ rules: { '@typescript-eslint/no-explicit-any': 2, 'no-console': [1],
          'import/no-default-export': 'error', 'no-restricted-imports': ['error', { paths: ['internal'] }],
          'no-var': 0, 'no-unused-vars': 'warn' } }];`,
    });
    const { enforcedCapabilities: rules, sources } = inspectRepoEnforcement(root);
    for (const name of ["no-explicit-any", "no-console", "no-restricted-imports", "no-default-export", "no-unused-vars"]) {
      expect(rules.has(name)).toBe(true);
    }
    expect(rules.has("no-var")).toBe(false);
    expect(sources[0].restrictedImport).toBe("internal");
    expect(proveEnforcementRule({ targetDir: root, ruleKind: "no-console" }).command_run).toBe("");
  });

  test("parses legacy ESLint YAML and numeric severities", () => {
    const root = repository({ ".eslintrc.yml": "rules:\n  no-console: 0\n  no-var: error\n  no-unused-vars: [2]\n" });
    expect(inspectRepoEnforcement(root).enforcedCapabilities).toEqual(new Set(["no-var", "no-unused-vars"]));
  });

  test("reads explicit Biome JSONC rules independently of formatter settings", () => {
    const root = repository({
      "biome.jsonc": `{ // rules only
        "linter": { "rules": { "suspicious": { "noExplicitAny": { "level": "error" }, "noConsole": "warn" },
          "correctness": { "noUnusedVariables": "error" }, "style": { "noVar": "off" } } },
        "formatter": { "enabled": false }, "javascript": { "formatter": { "quoteStyle": "single" } },
      }`,
    });
    const rules = inspectRepoEnforcement(root).enforcedCapabilities;
    expect(rules.has("no-any")).toBe(true);
    expect(rules.has("no-console")).toBe(true);
    expect(rules.has("no-unused-vars")).toBe(true);
    expect(rules.has("no-var")).toBe(false);
    expect(rules.has("quotes-single")).toBe(false);
  });

  test("limits Ruff selection to its TOML sections and respects specific ignores", () => {
    const root = repository({
      "pyproject.toml": `[tool.other]
select = ["ALL"]
[tool.ruff.lint]
select = [
  "F401", "E", "I"
]
extend-select = ["T20"]
ignore = ["E401"]
[tool.ruff.format]
quote-style = 'single'
[tool.other.format]
quote-style = 'double'`,
    });
    const rules = inspectRepoEnforcement(root).enforcedCapabilities;
    for (const name of ["no-unused-imports", "T201", "no-console", "organize-imports", "quotes-single"]) {
      expect(rules.has(name)).toBe(true);
    }
    expect(rules.has("E401")).toBe(false);
    expect(rules.has("no-unused-vars")).toBe(false);
    expect(rules.has("quotes-double")).toBe(false);
  });

  test("combines hook and linter evidence for duplicate prose", () => {
    const root = repository({
      ".claude/settings.json": JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ command: "block-destructive.sh" }] }] } }),
      ".cursor/hooks.json": JSON.stringify({ hooks: { beforeShellExecution: [{ command: "gitleaks protect" }] } }),
      ".gemini/settings.json": JSON.stringify({ hooks: { BeforeTool: [{ command: "bun run typecheck" }] } }),
      ".husky/pre-commit": "bun run lint",
      ".ruff.toml": '[lint]\nselect = ["I"]',
      ".eslintrc.json": '{"rules":{"import/no-default-export":"error"}}',
      ".oxlintrc.json": '{"rules":{"no-console":"error"}}',
      "AGENTS.md": ["Never commit secrets.", "Do not run git reset --hard.", "Always run lint before commit.",
        "Always run typecheck before commit.", "Sort imports alphabetically.", "Never use default exports.",
        "Never use console.log.", "Never use var."].join("\n"),
    });
    expect(inspectEnforceableProse(root).map((c) => c.code)).toEqual([
      ...Array.from({ length: 7 }, () => "prose.duplicate-enforced"), "prose.enforceable.lint-or-type",
    ]);
  });

  test("keeps Python print checks and restricted import paths specific to the stated rule", () => {
    const root = repository({
      "ruff.toml": '[lint]\nselect = ["T20", "F401"]',
      "eslint.config.js": 'export default [{ rules: { "no-restricted-imports": ["error", "private-lib"] } }];',
      "AGENTS.md": ["Never use print().", "Never use console.log.", "No unused imports.",
        "Never import private-lib.", "Never import other-lib."].join("\n"),
    });
    expect(inspectEnforceableProse(root).map((c) => c.code)).toEqual([
      "prose.duplicate-enforced", "prose.enforceable.lint-or-type", "prose.duplicate-enforced",
      "prose.duplicate-enforced", "prose.enforceable.lint-or-type",
    ]);
  });

  test("detects pre-commit and Lefthook commands but ignores commented hooks", () => {
    const root = repository({
      ".pre-commit-config.yaml": "repos:\n  - hooks:\n    - id: detect-secrets",
      "lefthook.yml": "pre-commit:\n  commands:\n    check:\n      run: bun run typecheck\n# eslint",
    });
    const rules = inspectRepoEnforcement(root).enforcedCapabilities;
    expect(rules.has("secret-scan")).toBe(true);
    expect(rules.has("typecheck-hook")).toBe(true);
    expect(rules.has("lint-hook")).toBe(false);
  });
});

describe("executable proof", () => {
  test("skips dynamic JS configurations unless explicitly trusted", () => {
    const targetDir = repository({
      "eslint.config.mjs": `throw new Error("must never execute");
        export default [{ rules: { "no-var": "error" } }];`,
    });
    const single = proveEnforcementRule({ targetDir, ruleKind: "no-var" });
    const [all] = proveAllRepoRules(targetDir, { trustConfig: false });
    for (const proof of [single, all]) {
      expect(proof.command_run).toBe("");
      expect(proof.violating_exit_code).toBeNull();
      expect(proof.proven).toBe(false);
      expect(proof.diagnostic_excerpt).toContain("--trust-config");
    }
  });

  test("proves a dynamic Oxlint config only with explicit trust", () => {
    const targetDir = repository({
      "oxlint.config.mjs": `const config = { rules: { "no-var": "error" } };
        export default config;`,
    });
    const bin = join(targetDir, "node_modules/.bin");
    mkdirSync(bin, { recursive: true });
    symlinkSync(resolve(import.meta.dir, "../../../../../node_modules/.bin/oxlint"), join(bin, "oxlint"));
    expect(proveAllRepoRules(targetDir)[0].command_run).toBe("");
    const [proof] = proveAllRepoRules(targetDir, { trustConfig: true });
    expect(proof.diagnostic_excerpt).toContain("no-var");
    expect(proof.proven).toBe(true);
    expect(proof.command_run).toContain("<tmp>/probe.ts");
  }, 35_000);

  test("Reins' actual Cloudflare Oxlint config rejects violations and accepts clean source", () => {
    const targetDir = resolve(import.meta.dir, "../../../../..");
    for (const ruleKind of ["no-explicit-any", "no-var"] as const) {
      const proof = proveEnforcementRule({ targetDir, ruleKind });
      expect(proof.enforcer).toBe("oxlint");
      expect(proof.config_path).toBe("oxlint.config.ts");
      expect(proof.diagnostic_excerpt).toContain(ruleKind);
      expect(proof.violating_exit_code).toBe(1);
      expect(proof.compliant_exit_code).toBe(0);
      expect(proof.proven).toBe(true);
    }
  }, 65_000);

  test("a disabled rule is never proven", () => {
    const targetDir = repository({ ".oxlintrc.json": '{"rules":{"no-var":"off"}}' });
    expect(proveEnforcementRule({ targetDir, ruleKind: "no-var" }).proven).toBe(false);
    expect(proveAllRepoRules(targetDir)).toEqual([]);
  });

  test("exercises the secret pattern without running the hook script", () => {
    const targetDir = repository({
      ".husky/pre-commit": "grep -Eq 'ghp_[a-zA-Z0-9]{36}' staged && exit 1\nexit 42",
    });
    const results = proveAllRepoRules(targetDir);
    expect(results).toHaveLength(1);
    expect(results[0].enforcer).toBe("hook");
    expect(results[0].proven).toBe(true);
    expect(results[0].diagnostic_excerpt).toBe("Secret pattern matched");
  });

  test("runs a custom scanner on synthetic data, redacts diagnostics and removes fixtures", () => {
    const targetDir = repository({
      "scanner.cjs": `const fs = require('node:fs');
        const text = fs.readFileSync(process.argv[2], 'utf8');
        if (text.includes('ghp_')) { console.error(process.cwd(), text); process.exit(1); }`,
    });
    const proof = proveEnforcementRule({ targetDir, ruleKind: "secret-scan", customCommand: `node "${targetDir}/scanner.cjs"` });
    expect(proof.proven).toBe(true);
    expect(proof.diagnostic_excerpt).toContain("[REDACTED_GH_TOKEN]");
    expect(proof.diagnostic_excerpt).not.toContain("ghp_");
    expect(readdirSync(targetDir)).toEqual(["scanner.cjs"]);
    expect(existsSync(join(targetDir, "probe.txt"))).toBe(false);
  });
});
