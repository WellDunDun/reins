import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { buildTracesReport, renderTracesMarkdown } from "../traces/analyzer";
import { syncTraceIndex } from "../traces/index-store";
import { canonicalProjectName, matchesTargetRepo } from "../traces/parser";
import type { HarnessName, TracesReport } from "../types";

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
}

export function collectTracesReport(options: TracesOptions): TracesReport {
  const targetDir = resolve(options.path);
  const projectName = options.all ? "all indexed projects" : canonicalProjectName(targetDir) || basename(targetDir);

  const { episodes, scanned } = syncTraceIndex({
    harness: options.harness ?? "auto",
    sourceDir: options.traceDir,
    limit: options.limit ?? 200,
    cachePath: options.cachePath,
    force: options.forceSync,
    persist: !options.traceDir,
  });

  const matched = options.all ? episodes : episodes.filter((ep) => matchesTargetRepo(ep, targetDir));
  const docPaths = options.all
    ? []
    : [join(targetDir, "AGENTS.md"), join(targetDir, "CLAUDE.md"), join(targetDir, "README.md")].filter(existsSync);

  return buildTracesReport({
    project: projectName,
    scope: options.all ? "all" : "repo",
    sessionsScanned: scanned,
    episodes: matched,
    docPaths,
    maxItems: options.maxItems ?? 12,
  });
}

export function runTraces(options: TracesOptions): void {
  if (!options.all && !existsSync(resolve(options.path))) {
    console.error(JSON.stringify({ error: `Directory does not exist: ${resolve(options.path)}` }));
    process.exit(1);
  }

  const report = collectTracesReport(options);
  const useMarkdown = options.format === "markdown" || Boolean(options.asSkill);

  if (useMarkdown) {
    const md = renderTracesMarkdown(report, options.asSkill);
    if (options.out) {
      const outPath = resolve(options.out);
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, md, "utf-8");
      console.log(
        JSON.stringify(
          {
            command: "traces",
            schema_version: "2.0",
            written: outPath,
            sessions_matched: report.sessions_matched,
            verified_recoveries: report.verified_recoveries,
            doc_drift_alerts: report.doc_drift_alerts.length,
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
    writeFileSync(outPath, JSON.stringify(report, null, 2), "utf-8");
  }
  console.log(JSON.stringify(report, null, 2));
}
