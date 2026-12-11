import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import type {
  DocDriftAlert,
  ErrorRecoveryArc,
  EvidenceMetrics,
  GraduationTarget,
  RankedCorrection,
  RankedRecovery,
  TraceEpisode,
  TracesReport,
  UserCorrection,
} from "../types";
import { redactText } from "./parser";

const BURST_WINDOW_MS = 5 * 60 * 1000; // SelfTune 5-minute correlated burst collapse

function normalizeKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/['"`]/g, "")
    .replace(/\b[0-9a-f]{7,40}\b/g, "<hex>")
    .replace(/\b\d+\b/g, "<n>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

function parseTimestampMs(ts: string): number {
  const ms = Date.parse(ts);
  return Number.isNaN(ms) ? 0 : ms;
}

/**
 * SelfTune heuristic: collapse retry bursts within 5 minutes so one frustrated retry loop
 * doesn't falsely inflate recurrence into `verified`.
 */
export function collapseCorrelatedItems<T extends { session_id: string; project: string; timestamp: string }>(
  items: T[],
  keyFn: (item: T) => string,
  windowMs = BURST_WINDOW_MS,
): T[] {
  const sorted = [...items].sort((a, b) => parseTimestampMs(a.timestamp) - parseTimestampMs(b.timestamp));
  const lastSeenByKey = new Map<string, { ts: number; sessionId: string }>();
  const kept: T[] = [];

  for (const item of sorted) {
    const key = `${item.project.toLowerCase()}|${keyFn(item)}`;
    const ts = parseTimestampMs(item.timestamp);
    const prev = lastSeenByKey.get(key);
    if (prev && (prev.sessionId === item.session_id || (ts > 0 && prev.ts > 0 && ts - prev.ts <= windowMs))) {
      continue;
    }
    lastSeenByKey.set(key, { ts, sessionId: item.session_id });
    kept.push(item);
  }
  return kept;
}

export function computeEvidenceMetrics(supportSessions: number, projectDiversity: number): EvidenceMetrics {
  const s = Math.max(1, supportSessions);
  const p = Math.max(1, projectDiversity);
  const raw = Math.min(1, 0.28 + 0.32 * Math.log2(s + 1) + 0.12 * Math.min(p - 1, 3));
  const confidence = Math.round(raw * 1000) / 1000;
  return {
    support_sessions: s,
    project_diversity: p,
    confidence,
    evidence_state: s >= 2 ? "verified" : "exploratory",
  };
}

/**
 * Structural graduation ladder (aligned with encode-lessons-in-structure / no-prose):
 *   1. Type, import, lint, AST, or schema violations -> `lint-or-type`
 *      (enforce via type or lint rule whose error names the replacement, prove it fails, delete prose)
 *   2. Repeatable build/codegen/test prerequisites -> `hook-or-script`
 *      (enforce mechanically in the script or PreToolUse/PostToolUse hook, delete prose)
 *   3. Machine/network/git transport quirks -> `local-recall` (keep out of AGENTS.md completely)
 *   4. Irreducible repo judgment calls -> `agents-md` (1 concise line; delete once structurally enforced)
 */
export function classifyGraduation(arc: ErrorRecoveryArc): { target: GraduationTarget; reason: string } {
  const combined = `${arc.error_signature} ${arc.failed_input} ${arc.recovery_input}`.toLowerCase();

  if (
    /http\.postbuffer|remote end hung up|econnreset|etimedout|ssl|proxy|rate limit|429|file has been modified since read/.test(
      combined,
    )
  ) {
    return {
      target: "local-recall",
      reason: "Environment/transport quirk — keep out of AGENTS.md and serve via 'reins recall' / 'reins mcp'.",
    };
  }

  if (
    /error ts\d+|typeerror|syntaxerror|oxlint|biome|eslint|ruff|mypy|pyright|no-restricted-imports|import boundary|\blint\b/.test(
      combined,
    )
  ) {
    return {
      target: "lint-or-type",
      reason:
        "Enforce via type constraint or lint rule whose error message names the replacement; prove it fails on a real violation, then delete any prose.",
    };
  }

  if (/cannot find module|are stale|generate:|build:|schema|vitest|pytest|cargo test/.test(combined)) {
    return {
      target: "hook-or-script",
      reason:
        "Repeatable build/check prerequisite — enforce mechanically in the script or a PreToolUse/PostToolUse hook, then delete any duplicate prose.",
    };
  }

  return {
    target: "agents-md",
    reason: "Irreducible repo workflow fact — add one concise line to AGENTS.md only if it cannot be enforced in code.",
  };
}

function recoveryIdentityKey(rec: ErrorRecoveryArc): string {
  return `${normalizeKey(rec.error_signature)}|${normalizeKey(rec.recovery_tool)}|${normalizeKey(rec.recovery_input)}`;
}

export function rankRecoveries(rawRecoveries: ErrorRecoveryArc[]): RankedRecovery[] {
  const deduped = collapseCorrelatedItems(rawRecoveries, (r) => recoveryIdentityKey(r));
  const groups = new Map<string, { sessions: Set<string>; projects: Set<string>; representative: ErrorRecoveryArc }>();

  for (const rec of deduped) {
    const key = recoveryIdentityKey(rec);
    const existing = groups.get(key);
    if (!existing) {
      groups.set(key, {
        sessions: new Set([rec.session_id]),
        projects: new Set([rec.project]),
        representative: rec,
      });
    } else {
      existing.sessions.add(rec.session_id);
      existing.projects.add(rec.project);
      if (parseTimestampMs(rec.timestamp) >= parseTimestampMs(existing.representative.timestamp)) {
        existing.representative = rec;
      }
    }
  }

  const ranked: RankedRecovery[] = [];
  for (const group of groups.values()) {
    const metrics = computeEvidenceMetrics(group.sessions.size, group.projects.size);
    const grad = classifyGraduation(group.representative);
    ranked.push({
      ...group.representative,
      ...metrics,
      graduation_target: grad.target,
      graduation_reason: grad.reason,
    });
  }

  ranked.sort((a, b) => {
    if (a.evidence_state !== b.evidence_state) return a.evidence_state === "verified" ? -1 : 1;
    if (b.support_sessions !== a.support_sessions) return b.support_sessions - a.support_sessions;
    return parseTimestampMs(b.timestamp) - parseTimestampMs(a.timestamp);
  });
  return ranked;
}

export function rankCorrections(rawCorrections: UserCorrection[]): RankedCorrection[] {
  const deduped = collapseCorrelatedItems(rawCorrections, (c) => normalizeKey(c.user_correction));
  const groups = new Map<string, { sessions: Set<string>; projects: Set<string>; representative: UserCorrection }>();

  for (const cor of deduped) {
    const key = normalizeKey(cor.user_correction);
    const existing = groups.get(key);
    if (!existing) {
      groups.set(key, {
        sessions: new Set([cor.session_id]),
        projects: new Set([cor.project]),
        representative: cor,
      });
    } else {
      existing.sessions.add(cor.session_id);
      existing.projects.add(cor.project);
      if (parseTimestampMs(cor.timestamp) >= parseTimestampMs(existing.representative.timestamp)) {
        existing.representative = cor;
      }
    }
  }

  const ranked: RankedCorrection[] = [];
  for (const group of groups.values()) {
    const metrics = computeEvidenceMetrics(group.sessions.size, group.projects.size);
    ranked.push({ ...group.representative, ...metrics });
  }

  ranked.sort((a, b) => {
    if (a.evidence_state !== b.evidence_state) return a.evidence_state === "verified" ? -1 : 1;
    if (b.support_sessions !== a.support_sessions) return b.support_sessions - a.support_sessions;
    return parseTimestampMs(b.timestamp) - parseTimestampMs(a.timestamp);
  });
  return ranked;
}

function extractDocumentedCommands(markdown: string): string[] {
  const commands = new Set<string>();
  const cmdRe =
    /`((?:npm|npx|pnpm|bun|bunx|yarn|uv|uvx|pytest|python3?|pip|cargo|go|make|git|gh|docker|reins)\s+[^`\n]{2,160})`/g;
  for (const match of markdown.matchAll(cmdRe)) {
    if (match[1]) commands.add(match[1].trim());
  }
  return [...commands];
}

export function detectStaticDocDrift(
  docPaths: string[],
  recoveries: RankedRecovery[],
  corrections: RankedCorrection[],
): DocDriftAlert[] {
  const alerts: DocDriftAlert[] = [];
  const seen = new Set<string>();

  for (const docPath of docPaths) {
    if (!existsSync(docPath)) continue;
    let content: string;
    try {
      content = readFileSync(docPath, "utf-8");
    } catch {
      continue;
    }
    const docName = basename(docPath);
    const documented = extractDocumentedCommands(content);

    for (const cmd of documented) {
      const cmdLower = cmd.toLowerCase();
      const flags = [...cmd.matchAll(/(--[a-z0-9][a-z0-9-]{6,})/gi)].map((m) => (m[1] ?? "").toLowerCase());

      for (const rec of recoveries) {
        if (rec.failed_input.toLowerCase().includes(cmdLower)) {
          const key = `${docName}|${cmdLower}|failed`;
          if (seen.has(key)) continue;
          seen.add(key);
          alerts.push({
            doc_file: docName,
            documented_command: redactText(cmd),
            drift_type: "failed_in_trace",
            evidence: rec.error_signature,
            working_fix: `${rec.recovery_tool}: ${rec.recovery_input.slice(0, 160)}`,
            session_id: rec.session_id,
            harness: rec.harness,
          });
        }
      }

      for (const cor of corrections) {
        const corLower = cor.user_correction.toLowerCase();
        const hit = corLower.includes(cmdLower) || flags.some((flag) => corLower.includes(flag));
        if (hit) {
          const key = `${docName}|${cmdLower}|corrected`;
          if (seen.has(key)) continue;
          seen.add(key);
          alerts.push({
            doc_file: docName,
            documented_command: redactText(cmd),
            drift_type: "user_corrected",
            evidence: cor.user_correction.slice(0, 180),
            working_fix: cor.agent_followup,
            session_id: cor.session_id,
            harness: cor.harness,
          });
        }
      }
    }
  }

  return alerts;
}

export function buildTracesReport(options: {
  project: string;
  scope: "repo" | "all";
  sessionsScanned: number;
  episodes: TraceEpisode[];
  docPaths: string[];
  maxItems?: number;
}): TracesReport {
  const maxItems = options.maxItems ?? 12;
  const byHarness: Record<string, number> = {};
  const projectCounts = new Map<string, number>();
  const allRecoveries: ErrorRecoveryArc[] = [];
  const allCorrections: UserCorrection[] = [];

  for (const ep of options.episodes) {
    byHarness[ep.harness] = (byHarness[ep.harness] ?? 0) + 1;
    projectCounts.set(ep.project, (projectCounts.get(ep.project) ?? 0) + 1);
    allRecoveries.push(...ep.recoveries);
    allCorrections.push(...ep.corrections);
  }

  const rankedRecoveries = rankRecoveries(allRecoveries);
  const rankedCorrections = rankCorrections(allCorrections);
  const driftAlerts = detectStaticDocDrift(options.docPaths, rankedRecoveries, rankedCorrections);

  const topProjects = [...projectCounts.entries()]
    .map(([project, sessions]) => ({ project, sessions }))
    .sort((a, b) => b.sessions - a.sessions)
    .slice(0, 10);

  return {
    command: "traces",
    schema_version: "2.0",
    project: options.project,
    scope: options.scope,
    sessions_scanned: options.sessionsScanned,
    sessions_matched: options.episodes.length,
    by_harness: byHarness,
    recoveries_deduped: rankedRecoveries.length,
    verified_recoveries: rankedRecoveries.filter((r) => r.evidence_state === "verified").length,
    corrections_deduped: rankedCorrections.length,
    verified_corrections: rankedCorrections.filter((c) => c.evidence_state === "verified").length,
    doc_drift_alerts: driftAlerts,
    recoveries: rankedRecoveries.slice(0, maxItems),
    corrections: rankedCorrections.slice(0, maxItems),
    top_projects: topProjects,
  };
}

export function renderTracesMarkdown(report: TracesReport, asSkill?: string): string {
  const lines: string[] = [];

  if (asSkill) {
    lines.push("---");
    lines.push(`name: ${asSkill}`);
    lines.push(
      `description: Trace-verified runbook and guardrails distilled from ${report.sessions_matched} coding-agent sessions for ${report.project}.`,
    );
    lines.push("---", "");
  }

  lines.push(`# Trace Harness Report — \`${report.project}\``);
  lines.push("");
  lines.push(
    `> Distilled from **${report.sessions_matched}** session(s) (**${report.verified_recoveries}** verified recurring fixes out of ${report.recoveries_deduped}; **${report.verified_corrections}** verified corrections out of ${report.corrections_deduped}; **${report.doc_drift_alerts.length}** static-doc drift alert(s)).`,
  );
  lines.push("");

  if (report.doc_drift_alerts.length > 0) {
    lines.push("## Static-Doc Drift Alerts");
    lines.push("");
    for (const alert of report.doc_drift_alerts) {
      lines.push(
        `- **\`${alert.doc_file}\`** documents \`${alert.documented_command}\` (${alert.drift_type}, \`${alert.harness}:${alert.session_id.slice(0, 10)}\`)`,
      );
      lines.push(`  - Observed: ${alert.evidence}`);
      lines.push(`  - Working fix: \`${alert.working_fix}\``);
    }
    lines.push("");
  }

  const recoveriesToShow = asSkill
    ? report.recoveries.filter((r) => r.evidence_state === "verified")
    : report.recoveries;
  const correctionsToShow = asSkill
    ? report.corrections.filter((c) => c.evidence_state === "verified")
    : report.corrections;

  if (recoveriesToShow.length > 0) {
    lines.push("## Recurring Error → Recovery Runbook");
    lines.push("");
    for (const r of recoveriesToShow) {
      lines.push(
        `- **[${r.evidence_state} · ${r.support_sessions} session(s), conf=${r.confidence} · graduate→\`${r.graduation_target}\`]** \`${r.failed_tool}\` failed with: \`${r.error_signature}\``,
      );
      lines.push(`  - Working fix (\`${r.recovery_tool}\`): \`${r.recovery_input.slice(0, 200)}\``);
      lines.push(`  - Graduation: ${r.graduation_reason}`);
    }
    lines.push("");
  }

  if (correctionsToShow.length > 0) {
    lines.push("## Developer Corrections");
    lines.push("");
    for (const c of correctionsToShow) {
      lines.push(
        `- **[${c.evidence_state} · ${c.support_sessions} session(s), conf=${c.confidence}]** "${c.user_correction}"`,
      );
      lines.push(`  - After: \`${c.preceding_action}\``);
    }
    lines.push("");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}
