import { asRecord, parseJsonRecord } from "./schemas";
import type { JsonObject } from "./schemas";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { findFiles } from "./filesystem";

export function scanWorkflowsForEnforcement(workflowDir: string): Array<string> {
  const steps: Set<string> = new Set();
  const keywordPatterns: Array<{ step: string; pattern: RegExp }> = [
    { step: "lint", pattern: /\b(lint|eslint|biome\s+check)\b/ },
    { step: "test", pattern: /\b(test|vitest|jest)\b/ },
    { step: "typecheck", pattern: /\b(typecheck|type-check|tsc\s+--no-?emit)\b/ },
    { step: "build", pattern: /\bbuild\b/ },
    { step: "audit", pattern: /\baudit\b/ },
    { step: "prettier", pattern: /\bprettier\b/ },
    { step: "format", pattern: /\bformat\b/ },
  ];
  try {
    const files = readdirSync(workflowDir).filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"));
    for (const file of files) {
      const content = readFileSync(join(workflowDir, file), "utf8").toLowerCase();
      for (const { step, pattern } of keywordPatterns) {
        if (pattern.test(content)) {steps.add(step);}
      }
    }
  } catch {
    // no workflows
  }
  return [...steps];
}

export function detectMonorepoWorkspaces(pkgJsonPath: string): Array<string> {
  try {
    const pkg = parseJsonRecord(readFileSync(pkgJsonPath, "utf8"));
    const workspaces = asRecord(pkg?.workspaces)?.packages ?? pkg?.workspaces;
    if (Array.isArray(workspaces)) {return workspaces.filter((item): item is string => typeof item === "string");}
  } catch {
    // Ignore unreadable manifests.
  }
  return [];
}

function isCliPackage(pkg: JsonObject): boolean {
  const hasBin =
    typeof pkg.bin === "string" ||
    (typeof pkg.bin === "object" && pkg.bin !== null && Object.keys(pkg.bin).length > 0);
  const hasCliName = typeof pkg.name === "string" && /(^|[-_])cli($|[-_])/.test(pkg.name);
  const hasCliKeywords =
    Array.isArray(pkg.keywords) &&
    pkg.keywords.some((k) => typeof k === "string" && /(cli|command-?line|terminal)/i.test(k));
  return hasBin || hasCliName || hasCliKeywords;
}

export function detectCliProject(targetDir: string, rootPkgJsonPath: string): boolean {
  if (existsSync(rootPkgJsonPath)) {
    try {
      const rootPkg = parseJsonRecord(readFileSync(rootPkgJsonPath, "utf8")) ?? {};
      if (isCliPackage(rootPkg)) {return true;}
    } catch {
      // ignore parse errors
    }
  }

  const pkgJsonFiles = findFiles(targetDir, /^package\.json$/, 4).filter(
    (f) => f !== rootPkgJsonPath && !f.includes("node_modules"),
  );
  for (const pkgPath of pkgJsonFiles) {
    try {
      const pkg = parseJsonRecord(readFileSync(pkgPath, "utf8")) ?? {};
      if (isCliPackage(pkg)) {return true;}
    } catch {
      // ignore parse errors
    }
  }
  return false;
}

function detectReadmeSignals(targetDir: string): Array<string> {
  const readmePath = join(targetDir, "README.md");
  if (!existsSync(readmePath)) {return [];}

  try {
    const readmeContent = readFileSync(readmePath, "utf8");
    return /\bdoctor\b|\bhealth check\b/i.test(readmeContent) ? ["doctor docs"] : [];
  } catch {
    return [];
  }
}

function detectWorkflowSignals(targetDir: string): Array<string> {
  const workflowDir = join(targetDir, ".github", "workflows");
  if (!existsSync(workflowDir)) {return [];}

  try {
    const files = readdirSync(workflowDir).filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"));
    for (const file of files) {
      const workflowContent = readFileSync(join(workflowDir, file), "utf8");
      if (/\baudit\b|\bdoctor\b/i.test(workflowContent)) {return ["ci diagnostic checks"];}
    }
  } catch {
    return [];
  }

  return [];
}

function detectSourceSignals(targetDir: string): Array<string> {
  const sourceFiles = findFiles(targetDir, /^index\.(ts|js|mjs|cjs)$/, 5).filter((f) => !f.includes("node_modules"));
  for (const file of sourceFiles) {
    try {
      const sourceContent = readFileSync(file, "utf8");
      if (/function\s+doctor\s*\(|--help|Unknown command|printHelp/i.test(sourceContent)) {
        return ["cli diagnostic command surface"];
      }
    } catch {
      // ignore read errors
    }
  }

  return [];
}

function detectTestSignals(targetDir: string): Array<string> {
  const testFiles = findFiles(targetDir, /\.(test|spec)\.(ts|js|mjs|cjs)$/, 5).filter(
    (f) => !f.includes("node_modules"),
  );
  for (const file of testFiles) {
    try {
      const testContent = readFileSync(file, "utf8");
      if (/--help|Unknown command|doctor/i.test(testContent)) {return ["cli diagnostic tests"];}
    } catch {
      // ignore read errors
    }
  }

  return [];
}

export function checkWorkflowConfigForPattern(targetDir: string, pattern: RegExp): boolean {
  const workflowFiles = ["WORKFLOW.md", join(".codex", "WORKFLOW.md"), "workflow.yml"];
  const safePattern = new RegExp(pattern.source, pattern.flags.replaceAll(/[gy]/g, ""));
  for (const file of workflowFiles) {
    const filePath = join(targetDir, file);
    if (!existsSync(filePath)) {continue;}
    try {
      const content = readFileSync(filePath, "utf8");
      if (safePattern.test(content)) {return true;}
    } catch {
      // ignore read errors
    }
  }
  return false;
}

export function checkWorkflowsForMergeProtection(workflowDir: string): boolean {
  if (!existsSync(workflowDir)) {return false;}
  try {
    const files = readdirSync(workflowDir).filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"));
    for (const file of files) {
      const content = readFileSync(join(workflowDir, file), "utf8");
      if (/required.*review|require.*approval|branch.*protect/i.test(content)) {return true;}
    }
  } catch {
    // no workflows
  }
  return false;
}

export function detectCliDiagnosabilitySignals(targetDir: string): Array<string> {
  const signals = new Set<string>();
  const probes = [
    detectReadmeSignals(targetDir),
    detectWorkflowSignals(targetDir),
    detectSourceSignals(targetDir),
    detectTestSignals(targetDir),
  ];

  for (const probeSignals of probes) {
    for (const signal of probeSignals) {
      signals.add(signal);
    }
  }

  return [...signals];
}
