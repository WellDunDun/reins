import { existsSync } from "node:fs";
import { basename, resolve } from "node:path";
import { inspectInstructions } from "../checks/instructions";
import { inspectMechanical } from "../checks/mechanical";
import { inspectEnforceableProse } from "../checks/prose";
import { isSuppressed, loadSuppressions } from "../interventions/store";
import { canonicalProjectName } from "../traces/parser";
import { collectTracesReport } from "./traces";
import type { DoctorReport, HarnessCheck, HarnessName } from "../types";

export interface DoctorOptions {
  path: string;
  traces?: boolean;
  limit?: number;
  harness?: "auto" | HarnessName;
  traceDir?: string;
  cachePath?: string;
  persistCache?: boolean;
  suppressionsPath?: string;
}

export function buildDoctorReport(options: DoctorOptions): DoctorReport {
  const targetDir = resolve(options.path);
  const projectName = canonicalProjectName(targetDir) || basename(targetDir);
  const tracesEnabled = options.traces !== false;

  let suppressions: ReturnType<typeof loadSuppressions> = [];
  try {
    suppressions = loadSuppressions({ targetDir, suppressionsPath: options.suppressionsPath });
  } catch {
    suppressions = [];
  }
  const nowMs = Date.now();
  const proseChecks = inspectEnforceableProse(targetDir).filter(
    (check) =>
      !isSuppressed(suppressions, "prose-rule", check.code, nowMs) &&
      (!check.path || !isSuppressed(suppressions, "prose-rule", check.path, nowMs)),
  );

  const checks: Array<HarnessCheck> = [
    ...inspectInstructions(targetDir),
    ...proseChecks,
    ...inspectMechanical(targetDir),
  ];

  let traceSummary: DoctorReport["trace_summary"];

  if (tracesEnabled) {
    const traceReport = collectTracesReport({ ...options, maxItems: 10 });

    traceSummary = {
      suppressed_count: traceReport.suppressed_count,
      sessions_matched: traceReport.sessions_matched,
      verified_recoveries: traceReport.verified_recoveries,
      verified_corrections: traceReport.verified_corrections,
      doc_drift_alerts: traceReport.doc_drift_alerts.length,
      unused_skills: traceReport.unused_skills.length,
      retry_loops: traceReport.retry_loops.length,
      skill_associations: traceReport.skill_associations.length,
      read_hotspots: traceReport.read_hotspots.length,
      deceptive_completions: traceReport.deceptive_completions.length,
      correction_spirals: traceReport.correction_spirals,
    };

    if (traceReport.sessions_matched === 0) {
      checks.push({
        code: "traces.none-found",
        category: "traces",
        status: "pass",
        message: "No local traces matched this repository across configured harnesses.",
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

      const skillFixes = {
        archive_or_prune: "Confirm the newest model handles these tasks unaided before archiving the skill.",
        improve_trigger: "Clarify when to use the skill in its SKILL.md description or add a hook.",
        keep_domain_specific: "Keep the skill until sessions cover its domain.",
        review: "Review the SKILL.md trigger and gather more relevant sessions before pruning.",
      };
      for (const sk of traceReport.unused_skills.slice(0, 5)) {
        checks.push({
          code: "traces.unused-skill",
          category: "traces",
          path: sk.path,
          status: "warn",
          message: `[${sk.reason}] Unused skill '${sk.skill}'. ${sk.explanation}`,
          fix: skillFixes[sk.recommended_action],
        });
      }

      const claims = traceReport.deceptive_completions;
      const contradicted = claims.filter((c) => c.kind === "contradicted_claim").length;
      const warnClaims = contradicted > 0 || claims.length >= 2;
      if (warnClaims)
        {checks.push({
          code: "traces.deceptive-completion",
          category: "traces",
          status: "warn",
          message: `Review only. ${contradicted} contradicted and ${claims.length - contradicted} unverified completion claims.`,
          fix: "Compare each claim with the last check after editing. Trace coverage may be incomplete.",
        });}
      for (const hit of traceReport.read_hotspots.slice(0, 3))
        {checks.push({
          code: "traces.read-thrash",
          category: "traces",
          status: "warn",
          path: hit.path,
          message: `${hit.count} overlapping reads of ${hit.path} across ${hit.sessions} sessions.`,
          fix: "Review repeated reads and use focused ranges where appropriate.",
        });}
      for (const loop of traceReport.retry_loops.slice(0, 3)) {
        checks.push({
          code: "traces.retry-loop",
          category: "traces",
          status: "warn",
          message: `[${loop.evidence_state} · ${loop.support_sessions} session(s), ${loop.repeat_count}x repeats] Retry loop in ${loop.tool_name}: "${loop.error_signature.slice(0, 120)}"`,
          fix: `Add a deterministic pre-check, clearer error message, or fix for '${loop.command_snippet.slice(0, 120)}' so agents stop retrying in a loop.`,
        });
      }

      for (const assoc of traceReport.skill_associations.slice(0, 3)) {
        checks.push({
          code: "traces.skill-association",
          category: "traces",
          status: "warn",
          message: `Review only: skill '${assoc.skill}' correlates with higher retry-loop/rollback rate (${Math.round(assoc.adverse_rate_with_skill * 100)}% vs ${Math.round(assoc.adverse_rate_without_skill * 100)}% without).`,
          fix: `Inspect sessions invoking '${assoc.skill}' (or run 'reins traces . --deep --dry-run') before pruning; correlation alone is not causal proof.`,
        });
      }

      if (
        !warnClaims &&
        !traceReport.read_hotspots.length &&
        verifiedFixes.length === 0 &&
        traceReport.doc_drift_alerts.length === 0 &&
        verifiedCorrections.length === 0 &&
        traceReport.unused_skills.length === 0 &&
        traceReport.retry_loops.length === 0 &&
        traceReport.skill_associations.length === 0
      ) {
        checks.push({
          code: "traces.clean",
          category: "traces",
          status: "pass",
          message: `Scanned ${traceReport.sessions_matched} local session(s); no verified recurring failures, retry loops, dead skills, or doc drift detected.`,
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
    ...(traceSummary && { trace_summary: traceSummary }),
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
