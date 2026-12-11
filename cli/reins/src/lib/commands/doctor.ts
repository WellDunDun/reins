import { existsSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { inspectInstructions } from "../checks/instructions";
import { inspectMechanical } from "../checks/mechanical";
import { inspectEnforceableProse } from "../checks/prose";
import { buildTracesReport } from "../traces/analyzer";
import { syncTraceIndex } from "../traces/index-store";
import { canonicalProjectName, matchesTargetRepo } from "../traces/parser";
import type { DoctorReport, HarnessCheck, HarnessName } from "../types";

export interface DoctorOptions {
  path: string;
  traces?: boolean;
  limit?: number;
  harness?: "auto" | HarnessName;
  traceDir?: string;
  cachePath?: string;
  persistCache?: boolean;
}

export function buildDoctorReport(options: DoctorOptions): DoctorReport {
  const targetDir = resolve(options.path);
  const projectName = canonicalProjectName(targetDir) || basename(targetDir);
  const tracesEnabled = options.traces !== false;

  const checks: HarnessCheck[] = [
    ...inspectInstructions(targetDir),
    ...inspectEnforceableProse(targetDir),
    ...inspectMechanical(targetDir),
  ];

  let traceSummary: DoctorReport["trace_summary"];

  if (tracesEnabled) {
    const { episodes, scanned } = syncTraceIndex({
      harness: options.harness ?? "auto",
      sourceDir: options.traceDir,
      limit: options.limit ?? 200,
      cachePath: options.cachePath,
      persist: options.persistCache ?? !options.traceDir,
    });

    const repoEpisodes = episodes.filter((ep) => matchesTargetRepo(ep, targetDir));
    const docPaths = [join(targetDir, "AGENTS.md"), join(targetDir, "CLAUDE.md"), join(targetDir, "README.md")].filter(
      existsSync,
    );

    const traceReport = buildTracesReport({
      project: projectName,
      scope: "repo",
      sessionsScanned: scanned,
      episodes: repoEpisodes,
      docPaths,
      maxItems: 10,
    });

    traceSummary = {
      sessions_matched: traceReport.sessions_matched,
      verified_recoveries: traceReport.verified_recoveries,
      verified_corrections: traceReport.verified_corrections,
      doc_drift_alerts: traceReport.doc_drift_alerts.length,
    };

    if (traceReport.sessions_matched === 0) {
      checks.push({
        code: "traces.none-found",
        category: "traces",
        status: "pass",
        message: "No local Claude Code or Codex traces matched this repository.",
        fix: "",
      });
    } else {
      for (const alert of traceReport.doc_drift_alerts.slice(0, 5)) {
        checks.push({
          code: "traces.doc-drift",
          category: "traces",
          path: alert.doc_file,
          status: "warn",
          message: `Documented command '${alert.documented_command}' in ${alert.doc_file} ${alert.drift_type === "failed_in_trace" ? "failed" : "was overridden"} in a real session (${alert.evidence.slice(0, 110)}).`,
          fix: `Update ${alert.doc_file} or add a mechanical check. Observed working fix: ${alert.working_fix.slice(0, 140)}`,
        });
      }

      const verifiedFixes = traceReport.recoveries.filter((r) => r.evidence_state === "verified");
      for (const rec of verifiedFixes.slice(0, 5)) {
        checks.push({
          code: `traces.recurring-fix.${rec.graduation_target}`,
          category: "traces",
          status: rec.graduation_target === "local-recall" ? "pass" : "warn",
          message: `[verified · ${rec.support_sessions} sessions] Recurring ${rec.failed_tool} failure: "${rec.error_signature.slice(0, 120)}"`,
          fix: `Graduate to ${rec.graduation_target}: ${rec.graduation_reason} Working recovery: ${rec.recovery_input.slice(0, 150)}`,
        });
      }

      const verifiedCorrections = traceReport.corrections.filter((c) => c.evidence_state === "verified");
      for (const cor of verifiedCorrections.slice(0, 3)) {
        checks.push({
          code: "traces.recurring-correction",
          category: "traces",
          status: "warn",
          message: `[verified · ${cor.support_sessions} sessions] Repeated developer correction: "${cor.user_correction.slice(0, 140)}"`,
          fix: "Encode this preference as a hook/linter rule or a concise 1-line invariant in AGENTS.md.",
        });
      }

      if (verifiedFixes.length === 0 && traceReport.doc_drift_alerts.length === 0 && verifiedCorrections.length === 0) {
        checks.push({
          code: "traces.clean",
          category: "traces",
          status: "pass",
          message: `Scanned ${traceReport.sessions_matched} local session(s); no verified recurring failures or doc drift detected.`,
          fix: "",
        });
      }
    }
  }

  const passed = checks.filter((c) => c.status === "pass").length;
  const warnings = checks.filter((c) => c.status === "warn").length;
  const failed = checks.filter((c) => c.status === "fail").length;

  return {
    command: "doctor",
    schema_version: "2.0",
    project: projectName,
    target: targetDir,
    traces_enabled: tracesEnabled,
    summary: { passed, warnings, failed, total: checks.length },
    checks,
    ...(traceSummary ? { trace_summary: traceSummary } : {}),
  };
}

export function runDoctor(options: DoctorOptions): void {
  const targetDir = resolve(options.path);
  if (!existsSync(targetDir)) {
    console.error(JSON.stringify({ error: `Directory does not exist: ${targetDir}` }));
    process.exit(1);
  }
  const report = buildDoctorReport(options);
  console.log(JSON.stringify(report, null, 2));
}
