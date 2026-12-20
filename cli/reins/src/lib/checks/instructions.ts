import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import type { Dirent } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { HarnessCheck } from "../types";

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

interface MarkdownLink {
  label: string;
  target: string;
}

// Inspect Markdown links without executing commands or escaping the repo root.
export function extractMarkdownLinks(markdown: string): Array<MarkdownLink> {
  const withoutFences = markdown.replaceAll(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1\s*$/gm, "");
  const result = [...withoutFences.matchAll(/(?<!!)\[([^\]]+)\]\(<?([^\s)>]+)>?(?:\s+"[^"]*")?\)/g)].map((match) => ({
    label: match[1] ?? "",
    target: match[2] ?? "",
  }));

  const references = new Map(
    [...withoutFences.matchAll(/^\s*\[([^\]]+)\]:\s*<?([^\s>]+)>?/gm)].map((match) => [
      (match[1] ?? "").toLowerCase(),
      match[2] ?? "",
    ]),
  );

  for (const match of withoutFences.matchAll(/(?<!!)\[([^\]]+)\]\[([^\]]*)\]/g)) {
    const label = match[1] ?? "";
    const target = references.get((match[2] || label).toLowerCase());
    if (target) {result.push({ label, target });}
  }
  return result;
}

function isExternalTarget(target: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("#") || target.startsWith("//");
}

export function isContainedInRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function resolveLocalFile(root: string, sourceFile: string, target: string): string | undefined {
  if (isExternalTarget(target)) {return undefined;}
  let decoded: string;
  try {
    decoded = decodeURIComponent(target.split(/[?#]/)[0] ?? "");
  } catch {
    return undefined;
  }
  if (!decoded || isAbsolute(decoded)) {return undefined;}
  const candidate = resolve(dirname(sourceFile), decoded);
  if (!existsSync(candidate)) {return undefined;}
  let actual: string;
  try {
    actual = realpathSync(candidate);
  } catch {
    return undefined;
  }
  if (!isContainedInRoot(root, actual)) {return undefined;}
  try {
    return statSync(actual).isFile() ? actual : undefined;
  } catch {
    return undefined;
  }
}

function walkInstructionFiles(root: string): { agents: Array<string>; adapters: Array<string> } {
  const agents: Array<string> = [];
  const adapters: Array<string> = [];

  function walk(dir: string): void {
    let entries: Array<Dirent>;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = resolve(dir, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name) && !(entry.name === "worktrees" && dir.endsWith("/.claude"))) {
          walk(full);
        }
        continue;
      }
      if (entry.name === "AGENTS.md") {agents.push(full);}
      if (entry.name === "CLAUDE.md") {adapters.push(full);}
    }
  }

  walk(root);
  return { agents, adapters };
}

function checkLocalLinks(root: string, filePath: string, relPath: string, content: string): Array<HarnessCheck> {
  const checks: Array<HarnessCheck> = [];
  let brokenCount = 0;
  for (const link of extractMarkdownLinks(content)) {
    if (isExternalTarget(link.target)) {continue;}
    // Allow directory links like `verification/e2e` only if that path exists inside the repo.
    const clean = link.target.split(/[?#]/)[0] ?? "";
    if (!clean || isAbsolute(clean)) {continue;}
    const candidate = resolve(dirname(filePath), clean);
    if (!existsSync(candidate)) {
      brokenCount++;
      checks.push({
        code: "instructions.link-broken",
        category: "instructions",
        path: relPath,
        status: "fail",
        message: `Broken local link in ${relPath}: ${link.target}`,
        fix: `Update or remove the dead reference '${link.target}' so agents do not chase stale paths.`,
      });
      continue;
    }
    try {
      const actual = realpathSync(candidate);
      if (!isContainedInRoot(root, actual)) {
        brokenCount++;
        checks.push({
          code: "instructions.link-outside-repo",
          category: "instructions",
          path: relPath,
          status: "fail",
          message: `Link escapes repository root in ${relPath}: ${link.target}`,
          fix: "Point instruction links only to files inside the repository.",
        });
      }
    } catch {
      brokenCount++;
    }
  }

  if (brokenCount === 0 && extractMarkdownLinks(content).some((l) => !isExternalTarget(l.target))) {
    checks.push({
      code: "instructions.links-valid",
      category: "instructions",
      path: relPath,
      status: "pass",
      message: `All local links in ${relPath} resolve inside the repository.`,
      fix: "",
    });
  }
  return checks;
}

function inspectAgentsFile(root: string, filePath: string): Array<HarnessCheck> {
  const checks: Array<HarnessCheck> = [];
  const rel = relative(root, filePath);
  const safe = resolveLocalFile(root, filePath, "./AGENTS.md");
  if (!safe) {
    return [
      {
        code: "instructions.unreadable",
        category: "instructions",
        path: rel,
        status: "fail",
        message: `${rel} is broken or resolves outside the repository.`,
        fix: "Replace with a repository-local AGENTS.md file.",
      },
    ];
  }

  const content = readFileSync(safe, "utf8");
  const lines = content.split("\n").length;
  const words = content.trim().split(/\s+/).filter(Boolean).length;

  if (words > 1000 || lines > 150) {
    checks.push({
      code: "instructions.budget",
      category: "instructions",
      path: rel,
      status: "warn",
      message: `${rel} is heavy (${lines} lines / ${words} words in always-loaded context).`,
      fix: "Trim always-loaded prose to non-obvious repo facts (<100 lines). Move procedural checks to hooks/scripts or linked runbooks.",
    });
  } else {
    checks.push({
      code: "instructions.concise",
      category: "instructions",
      path: rel,
      status: "pass",
      message: `${rel} is lean (${lines} lines / ${words} words).`,
      fix: "",
    });
  }

  checks.push(...checkLocalLinks(root, filePath, rel, content));

  // If the repo explicitly links a router (e.g. docs/ROUTER.md), validate every target inside it too.
  const routerLinks = extractMarkdownLinks(content).filter(
    (link) => /documentation router/i.test(link.label) || /(?:^|\/)ROUTER\.md(?:#.*)?$/i.test(link.target),
  );
  for (const route of routerLinks) {
    const routerFile = resolveLocalFile(root, filePath, route.target);
    if (!routerFile) {continue;}
    const routerRel = relative(root, routerFile);
    checks.push(...checkLocalLinks(root, routerFile, routerRel, readFileSync(routerFile, "utf8")));
  }

  return checks;
}

function inspectClaudeAdapter(root: string, filePath: string): HarnessCheck {
  const rel = relative(root, filePath);
  const safe = resolveLocalFile(root, filePath, "./CLAUDE.md");
  if (!safe) {
    return {
      code: "instructions.adapter-broken",
      category: "instructions",
      path: rel,
      status: "fail",
      message: `${rel} is broken or resolves outside the repository.`,
      fix: "Use a local symlink (CLAUDE.md -> AGENTS.md) or keep a synchronized copy.",
    };
  }

  const canonical = resolveLocalFile(root, filePath, "./AGENTS.md");
  if (!canonical) {
    return {
      code: "instructions.adapter-only",
      category: "instructions",
      path: rel,
      status: "warn",
      message: `${rel} exists without a sibling AGENTS.md.`,
      fix: "Move shared instructions into AGENTS.md and symlink CLAUDE.md -> AGENTS.md so Codex, Claude Code, and other tools share one source of truth.",
    };
  }

  const content = readFileSync(safe, "utf8");
  const isSymlinkAlias = safe === canonical;
  const isExactCopy = content === readFileSync(canonical, "utf8");
  if (isSymlinkAlias || isExactCopy) {
    return {
      code: "instructions.adapter-sync",
      category: "instructions",
      path: rel,
      status: "pass",
      message: isSymlinkAlias ? `${rel} symlinks cleanly to AGENTS.md.` : `${rel} matches AGENTS.md exactly.`,
      fix: "",
    };
  }

  const usesImport = [...content.matchAll(/^\s*@([^\s]+)\s*$/gm)].some((match) => {
    const resolved = resolveLocalFile(root, filePath, match[1] ?? "");
    return resolved !== undefined && /(?:^|\/)AGENTS\.md$/.test(resolved);
  });

  return {
    code: "instructions.adapter-drift",
    category: "instructions",
    path: rel,
    status: "warn",
    message: usesImport
      ? `${rel} uses @AGENTS.md import (can fail to load root guidance from nested working directories).`
      : `${rel} diverges from AGENTS.md; shared guidance may drift.`,
    fix: "Prefer a same-directory symlink (CLAUDE.md -> AGENTS.md) or keep only Claude-specific overrides.",
  };
}

export function inspectInstructions(targetDir: string): Array<HarnessCheck> {
  const root = realpathSync(resolve(targetDir));
  const { agents, adapters } = walkInstructionFiles(root);
  const checks: Array<HarnessCheck> = [];

  const rootAgents = resolve(root, "AGENTS.md");
  if (!agents.includes(rootAgents)) {
    checks.push({
      code: "instructions.root-missing",
      category: "instructions",
      path: "AGENTS.md",
      status: "fail",
      message: "Root AGENTS.md is missing.",
      fix: "Run 'reins init .' to create a concise AGENTS.md with verified commands and boundaries.",
    });
  }

  for (const agentFile of agents) {
    checks.push(...inspectAgentsFile(root, agentFile));
  }

  for (const adapterFile of adapters) {
    checks.push(inspectClaudeAdapter(root, adapterFile));
  }

  // Deduplicate identical checks.
  return checks.filter(
    (check, idx, all) =>
      all.findIndex(
        (other) => other.code === check.code && other.path === check.path && other.message === check.message,
      ) === idx,
  );
}
