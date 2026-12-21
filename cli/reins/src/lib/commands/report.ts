import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { loadInterventions } from "../interventions/store";
import { renderVisualReportHtml } from "../report/html";
import type { VisualReportInput } from "../report/html";
import { loadCachedDeepReport } from "../traces/raven-deep";
import { buildDoctorReport } from "./doctor";
import { runProof } from "./prove";
import { collectTracesReportAsync, loadMatchedTraces } from "./traces";
import type { TracesOptions } from "./traces";

export interface ReportOptions extends Pick<TracesOptions,
  "path" | "all" | "limit" | "maxItems" | "harness" | "traceDir" | "cachePath" |
  "forceSync" | "persistCache" | "perHarness" | "suppressionsPath" |
  "deep" | "allowExternal" | "deepLimit" | "model" | "apiKey" | "fetchFn"
> {
  outPath?: string;
  writeFile?: boolean;
  ledgerPath?: string;
  noTraces?: boolean;
  trustConfig?: boolean;
  includeProof?: boolean;
  deepCachePath?: string;
}

function reportSlug(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]+/g, "-")
    .replaceAll(/^-+|-+$/g, "")
    .slice(0, 64);
  return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : "repo";
}

/**
 * Default report path lives under `~/.reins/reports/` (mode 0600), outside any git checkout,
 * so private trace excerpts are never accidentally staged with `git add .`.
 */
export function defaultReportPath(project: string, all: boolean): string {
  const fileName = all ? "all.html" : `${reportSlug(project)}.html`;
  return join(homedir(), ".reins", "reports", fileName);
}

function writeReport(path: string, html: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(tmp, html, { flag: "wx", mode: 0o600 });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

function finalizeVisualReport(options: ReportOptions, traces: VisualReportInput["traces"]) {
  const isAll = Boolean(options.all);
  const targetDir = resolve(options.path);
  const hasDirectory = statSync(targetDir, { throwIfNoEntry: false })?.isDirectory();
  if (!isAll && !hasDirectory) {
    throw new Error(`Directory does not exist: ${targetDir}`);
  }
  // Machine-wide (`--all`) reports stay strictly cross-repo: never leak cwd's doctor/proof/ledger.
  const doctor = !isAll && hasDirectory
    ? buildDoctorReport({ path: targetDir, traces: false, suppressionsPath: options.suppressionsPath })
    : undefined;
  const proofOptions = { path: targetDir, trustConfig: options.trustConfig };
  const proof = !isAll && hasDirectory && options.includeProof !== false ? runProof(proofOptions) : undefined;
  let interventions: VisualReportInput["interventions"];
  let interventionsError = false;
  if (!isAll || options.ledgerPath) {
    try {
      interventions = loadInterventions({ targetDir, ledgerPath: options.ledgerPath });
    } catch {
      // Preserve the distinction between a corrupt ledger and an intentionally omitted one.
      interventions = undefined;
      interventionsError = true;
    }
  }
  const project = isAll ? "all repositories" : (doctor?.project ?? basename(targetDir));
  const scope = isAll ? "all" : "repo";
  const outputPath = resolve(options.outPath ?? defaultReportPath(project, isAll));
  const html = renderVisualReportHtml({
    project, scope, generatedAt: new Date().toISOString(), doctor, proof, traces, interventions, interventionsError,
  });
  if (options.writeFile !== false) {writeReport(outputPath, html);}
  const skills = traces?.unused_skills ?? [];
  const deep = traces?.deep_analysis;
  return {
    command: "report",
    schema_version: "1.0",
    project,
    scope,
    output_path: outputPath,
    bytes: Buffer.byteLength(html, "utf8"),
    summary: {
      doctor_passed: doctor?.summary.passed ?? 0,
      doctor_warnings: doctor?.summary.warnings ?? 0,
      doctor_failed: doctor?.summary.failed ?? 0,
      rules_proven: proof?.proven ?? 0,
      rules_total: proof?.total ?? 0,
      sessions_matched: traces?.sessions_matched ?? 0,
      unused_skills: skills.length,
      trigger_gaps: skills.filter((s) => s.reason === "trigger_gap").length,
      model_retired_skills: skills.filter((s) => s.reason === "model_retired").length,
      verified_recoveries: traces?.verified_recoveries ?? 0,
      retry_loops: traces?.retry_loops.length ?? 0,
      read_hotspots: traces?.read_hotspots.length ?? 0,
      active_interventions: interventions?.filter((entry) => entry.status === "active").length ?? 0,
      ...(deep ? {
        deep_sessions_analyzed: deep.sessions_analyzed,
        deep_frustrated_sessions: deep.findings.filter((f) => (f.user_frustrated_prob ?? 0) >= 0.7).length,
        deep_context_harm_verified: deep.detours_detected,
        deep_alignment_alerts: deep.alignment_alerts_detected,
      } : null),
    },
  } as const;
}

export function buildVisualReport(options: ReportOptions) {
  let traces: VisualReportInput["traces"];
  if (!options.noTraces) {
    const { report, matched } = loadMatchedTraces(options);
    // Automatically attach cached Raven-1 findings when reading default traces or explicit deepCachePath.
    if (!options.traceDir || options.deepCachePath) {
      const cachedDeep = loadCachedDeepReport(matched, {
        model: options.model,
        deepCachePath: options.deepCachePath,
      });
      if (cachedDeep) {
        report.deep_analysis = cachedDeep;
      }
    }
    traces = report;
  }
  return finalizeVisualReport(options, traces);
}

export async function buildVisualReportAsync(options: ReportOptions) {
  if (!options.deep || options.noTraces) {
    return buildVisualReport(options);
  }
  const traces = await collectTracesReportAsync({
    ...options,
    deep: true,
    deepLimit: options.deepLimit ?? 10,
  });
  return finalizeVisualReport(options, traces);
}
