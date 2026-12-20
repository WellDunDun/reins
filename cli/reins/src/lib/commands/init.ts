import { existsSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { asRecord, parseJsonRecord } from "../schemas";

export interface InitOptions {
  path: string;
  name?: string;
  force?: boolean;
  symlinkClaude?: boolean;
}

export interface InitResult {
  command: "init";
  schema_version: "2.0";
  project: string;
  target: string;
  created: Array<string>;
  skipped: Array<string>;
  next_step: string;
}

function detectCommands(targetDir: string): { install: string; test: string; lint: string; typecheck: string } {
  const pkgPath = join(targetDir, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = parseJsonRecord(readFileSync(pkgPath, "utf8"));
      if (pkg) {
        const scripts = asRecord(pkg.scripts) ?? {};
        const runner =
          existsSync(join(targetDir, "bun.lock")) || existsSync(join(targetDir, "bun.lockb"))
            ? "bun"
            : existsSync(join(targetDir, "pnpm-lock.yaml"))
              ? "pnpm"
              : "npm";
        const run = runner === "npm" || runner === "bun" ? `${runner} run` : runner;
        return {
          install: `${runner} install`,
          test: "test" in scripts ? `${run} test` : `${run} test # TODO: verify`,
          lint: "lint" in scripts ? `${run} lint` : "# TODO: add linter script",
          typecheck: "typecheck" in scripts ? `${run} typecheck` : "# TODO: add typecheck script",
        };
      }
    } catch {
      // fallback below
    }
  }

  if (existsSync(join(targetDir, "pyproject.toml"))) {
    return {
      install: "uv sync",
      test: "pytest",
      lint: "ruff check .",
      typecheck: "pyright",
    };
  }

  if (existsSync(join(targetDir, "Cargo.toml"))) {
    return {
      install: "cargo fetch",
      test: "cargo test",
      lint: "cargo clippy --all-targets",
      typecheck: "cargo check",
    };
  }

  return {
    install: "# TODO: add install command",
    test: "# TODO: add fast test command",
    lint: "# TODO: add linter command",
    typecheck: "# TODO: add typecheck command",
  };
}

function renderLeanAgentsMd(projectName: string, cmds: ReturnType<typeof detectCommands>): string {
  return `# ${projectName}

Keep this file concise (<60 lines). Put deterministic style/safety rules in linters, hooks, or CI scripts instead of prose.

## Verified Commands

- Install: \`${cmds.install}\`
- Test: \`${cmds.test}\`
- Lint: \`${cmds.lint}\`
- Typecheck: \`${cmds.typecheck}\`

## Non-Obvious Invariants

- Add only verified repo-specific rules that agents repeatedly miss (run \`reins traces .\` to harvest from real sessions).

## Boundaries

- Enforce secret scanning and destructive-command guards mechanically (pre-commit / Claude PreToolUse hooks) rather than relying on prose.
- Keep only irreducible judgment calls here; delete any prose once a lint rule, type, or test enforces it.
`;
}

export function scaffoldRepo(options: InitOptions): InitResult {
  const targetDir = resolve(options.path);
  const projectName = options.name || basename(targetDir);
  const agentsPath = join(targetDir, "AGENTS.md");
  const created: Array<string> = [];
  const skipped: Array<string> = [];

  if (existsSync(agentsPath) && !options.force) {
    skipped.push("AGENTS.md");
  } else {
    const cmds = detectCommands(targetDir);
    writeFileSync(agentsPath, renderLeanAgentsMd(projectName, cmds), "utf8");
    created.push("AGENTS.md");
  }

  if (options.symlinkClaude !== false) {
    const claudePath = join(targetDir, "CLAUDE.md");
    if (existsSync(claudePath) && !options.force) {
      skipped.push("CLAUDE.md");
    } else {
      try {
        if (existsSync(claudePath)) {
          unlinkSync(claudePath);
        }
        symlinkSync("AGENTS.md", claudePath);
        created.push("CLAUDE.md -> AGENTS.md");
      } catch {
        skipped.push("CLAUDE.md");
      }
    }
  }

  return {
    command: "init",
    schema_version: "2.0",
    project: projectName,
    target: targetDir,
    created,
    skipped,
    next_step: "Run 'reins doctor .' to check instructions, hooks, and real agent traces.",
  };
}

export function runInit(options: InitOptions): void {
  const targetDir = resolve(options.path);
  if (!existsSync(targetDir)) {
    console.error(JSON.stringify({ error: `Directory does not exist: ${targetDir}` }));
    process.exit(1);
  }
  console.log(JSON.stringify(scaffoldRepo(options), null, 2));
}
