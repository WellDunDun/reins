import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { loadSuppressions } from "../interventions/store";
import { buildTracesReport, renderTracesMarkdown } from "../traces/analyzer";
import { syncTraceIndex } from "../traces/index-store";
import { canonicalProjectName, matchesTargetRepo } from "../traces/parser";
import { discoverInstalledRepoSkills } from "../traces/pruning";
import { DEFAULT_RAVEN_MODEL, runDeepAnalysis } from '../traces/raven-deep';
import type { DeepFetchFn } from '../traces/raven-deep';
import type { HarnessName, TraceEpisode, TracesReport } from "../types";

export interface TracesOptions {
  path: string;
  all?: boolean;
  limit?: number;
  maxItems?: number;
  harness?: "auto" | HarnessName;
  traceDir?: string;
  cachePath?: string;
  format?: "json" | "markdown";
  asSkill?: string;
  out?: string;
  forceSync?: boolean;
  deep?: boolean;
  allowExternal?: boolean;
  dryRun?: boolean;
  fullPreview?: boolean;
  persistCache?: boolean;
  perHarness?: boolean;
  suppressionsPath?: string;
  deepLimit?: number;
  deepCachePath?: string;
  model?: string;
  apiKey?: string;
  fetchFn?: DeepFetchFn;
}

export function loadMatchedTraces(options: TracesOptions): { report: TracesReport; matched: Array<TraceEpisode> } {
  const targetDir = resolve(options.path);
  const projectName = options.all ? "all indexed projects" : canonicalProjectName(targetDir) || basename(targetDir);

  const { episodes, scanned } = syncTraceIndex({
    harness: options.harness ?? "auto",
    sourceDir: options.traceDir,
    limit: options.limit ?? 200,
    cachePath: options.cachePath,
    force: options.forceSync,
    persist: options.persistCache ?? !options.traceDir,
    perHarness: options.perHarness,
  });

  const matched = options.all ? episodes : episodes.filter((ep) => matchesTargetRepo(ep, targetDir));
  const docPaths = options.all
    ? []
    : [join(targetDir, "AGENTS.md"), join(targetDir, "CLAUDE.md"), join(targetDir, "README.md")].filter(existsSync);
  const installedSkills = options.all ? [] : discoverInstalledRepoSkills(targetDir);

  const report = buildTracesReport({
    project: projectName,
    scope: options.all ? "all" : "repo",
    sessionsScanned: scanned,
    episodes: matched,
    docPaths,
    installedSkills,
    suppressions: loadSuppressions({ targetDir, suppressionsPath: options.suppressionsPath })
      .filter((entry) => !options.all || entry.scope === "global"),
    maxItems: options.maxItems ?? 12,
  });

  return { report, matched };
}

export function collectTracesReport(options: TracesOptions): TracesReport {
  return loadMatchedTraces(options).report;
}

export async function collectTracesReportAsync(options: TracesOptions): Promise<TracesReport> {
  const { report, matched } = loadMatchedTraces(options);
  if (options.deep) {
    report.deep_analysis = await runDeepAnalysis(matched, {
      allowExternal: options.allowExternal,
      dryRun: options.dryRun,
      fullPreview: options.fullPreview,
      limit: options.deepLimit ?? 5,
      model: options.model ?? DEFAULT_RAVEN_MODEL,
      apiKey: options.apiKey,
      fetchFn: options.fetchFn,
      deepCachePath: options.deepCachePath,
      persistCache: options.persistCache,
    });
  }
  return report;
}

export async function runTraces(options: TracesOptions): Promise<void> {
  if (!options.all && !existsSync(resolve(options.path))) {
    console.error(JSON.stringify({ error: `Directory does not exist: ${resolve(options.path)}` }));
    process.exit(1);
  }

  let report: TracesReport;
  try {
    report = await collectTracesReportAsync(options);
  } catch (error) {
    console.error(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    process.exit(1);
  }

  const useMarkdown = options.format === "markdown" || Boolean(options.asSkill);

  if (useMarkdown) {
    const md = renderTracesMarkdown(report, options.asSkill);
    if (options.out) {
      const outPath = resolve(options.out);
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, md, "utf8");
      console.log(
        JSON.stringify(
          {
            command: "traces",
            schema_version: report.schema_version,
            written: outPath,
            sessions_matched: report.sessions_matched,
            verified_recoveries: report.verified_recoveries,
            doc_drift_alerts: report.doc_drift_alerts.length,
            unused_skills: report.unused_skills.length,
            retry_loops: report.retry_loops.length,
          },
          null,
          2,
        ),
      );
      return;
    }
    console.log(md);
    return;
  }

  if (options.out) {
    const outPath = resolve(options.out);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(report, null, 2), "utf8");
  }
  console.log(JSON.stringify(report, null, 2));
}
