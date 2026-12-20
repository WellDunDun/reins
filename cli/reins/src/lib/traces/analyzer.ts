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
import { isSuppressed } from "../interventions/store";
import type { SuppressionEntry } from "../interventions/store";
import { redactText } from "./parser";
import { analyzeOfflinePruning, deduplicateEpisodes } from './pruning';
import type { InstalledSkill } from './pruning';

const BURST_WINDOW_MS = 5 * 60 * 1000; // SelfTune 5-minute correlated burst collapse

function normalizeKey(text: string): string {
  return text
    .toLowerCase()
    .replaceAll(/['"`]/g, "")
    .replaceAll(/\b[0-9a-f]{7,40}\b/g, "<hex>")
    .replaceAll(/\b\d+\b/g, "<n>")
    .replaceAll(/\s+/g, " ")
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
  items: Array<T>,
  keyFn: (item: T) => string,
  windowMs = BURST_WINDOW_MS,
): Array<T> {
  const sorted = [...items].sort((a, b) => parseTimestampMs(a.timestamp) - parseTimestampMs(b.timestamp));
  const lastSeenByKey = new Map<string, { ts: number; sessionId: string }>();
  const kept: Array<T> = [];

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
    /http\.postbuffer|remote end hung up|econnreset|etimedout|ssl|proxy|rate limit|429|computer timed out|file has been modified since read|textencoder is not defined|apply_patch verification failed/.test(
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

// Preserve case, flags, argument values and the entire fix. Only canonicalize
// known checkout layouts and generated temp directories, keeping relative paths.
function stablePaths(value: string): string {
  return value
    .replaceAll(
      /(?:~|\/(?:Users|home)\/[^/\s]+)\/(?:Documents\/GitHub\/([^/\s]+)(?:\/(?:\.claude\/worktrees|\.worktrees)\/[^/\s]+)?|\.codex\/worktrees\/[^/\s]+\/([^/\s]+)|(?:\.t3\/worktrees|conductor\/workspaces)\/([^/\s]+)\/[^/\s]+)(?=\/|\s|$)/g,
      (_, main, codex, other) => `<repo>/${main ?? codex ?? other}`,
    )
    .replaceAll(/\/(?:private\/)?tmp\/([\w.-]+?[-.])?(?:[a-f\d]{6,}|[a-f\d-]{36})(?=\/)/gi, "/tmp/$1<id>")
    .trim();
}

function recoveryIdentityKey(rec: ErrorRecoveryArc): string {
  const signature = stablePaths(rec.error_signature).replaceAll(/(\.[a-zA-Z]{1,8})(?::\d+(?::\d+)?|\(\d+,\d+\))/g, "$1");
  const tool = /^(?:Bash|Shell|shell|exec_command)$/.test(rec.recovery_tool) ? "shell" : rec.recovery_tool;
  const fix = stablePaths(rec.recovery_input);
  // Timestamp-only field replacements recur with different log entries. Require
  // both sides of the hunk and the same target as the failed patch.
  const target = signature.match(/^apply_patch verification failed: Failed to find expected lines in (.+):$/)?.[1];
  if (target) {
    const patch = fix.replaceAll(String.raw`\n`, "\n");
    const update = patch.match(
      /\*\*\* Update File: (.+)\n@@\n-([^:\n]+): \d{4}-\d\d-\d\dT[\d:+.Z-]+\n\+\2: \d{4}-\d\d-\d\dT[\d:+.Z-]+(?:\n|$)/,
    );
    if (update && update[1] === target && target.endsWith(".md"))
      {return JSON.stringify([signature, tool, "timestamp", update[2]]);}
  }
  return JSON.stringify([signature, tool, fix, rec.recovery_suffix_id]);
}

export function rankRecoveries(rawRecoveries: Array<ErrorRecoveryArc>): Array<RankedRecovery> {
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

  const ranked: Array<RankedRecovery> = [];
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
    if (a.evidence_state !== b.evidence_state) {return a.evidence_state === "verified" ? -1 : 1;}
    if (b.support_sessions !== a.support_sessions) {return b.support_sessions - a.support_sessions;}
    return parseTimestampMs(b.timestamp) - parseTimestampMs(a.timestamp);
  });
  return ranked;
}

export function rankCorrections(rawCorrections: Array<UserCorrection>): Array<RankedCorrection> {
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

  const ranked: Array<RankedCorrection> = [];
  for (const group of groups.values()) {
    const metrics = computeEvidenceMetrics(group.sessions.size, group.projects.size);
    ranked.push({ ...group.representative, ...metrics });
  }

  ranked.sort((a, b) => {
    if (a.evidence_state !== b.evidence_state) {return a.evidence_state === "verified" ? -1 : 1;}
    if (b.support_sessions !== a.support_sessions) {return b.support_sessions - a.support_sessions;}
    return parseTimestampMs(b.timestamp) - parseTimestampMs(a.timestamp);
  });
  return ranked;
}

function extractDocumentedCommands(markdown: string): Array<string> {
  const commands = new Set<string>();
  const cmdRe =
    /`((?:npm|npx|pnpm|bun|bunx|yarn|uv|uvx|pytest|python3?|pip|cargo|go|make|git|gh|docker|reins)\s+[^`\n]{2,160})`/g;
  for (const match of markdown.matchAll(cmdRe)) {
    if (match[1]) {commands.add(match[1].trim());}
  }
  return [...commands];
}

export function detectStaticDocDrift(
  docPaths: Array<string>,
  recoveries: Array<RankedRecovery>,
  corrections: Array<RankedCorrection>,
): Array<DocDriftAlert> {
  const alerts: Array<DocDriftAlert> = [];
  const seen = new Set<string>();

  for (const docPath of docPaths) {
    if (!existsSync(docPath)) {continue;}
    let content: string;
    try {
      content = readFileSync(docPath, "utf8");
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
          if (seen.has(key)) {continue;}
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
          if (seen.has(key)) {continue;}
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

export function aggregateSignals(episodes: Array<TraceEpisode>) {
  const hotspots = new Map<string, TracesReport["read_hotspots"][number]>();
  for (const ep of episodes)
    {for (const { path, count } of ep.redundant_reads) {
      const key = JSON.stringify([ep.project, path]);
      const row = hotspots.get(key) ?? { project: ep.project, path, count: 0, sessions: 0 };
      row.sessions++;
      row.count += count;
      hotspots.set(key, row);
    }}
  return {
    read_hotspots: [...hotspots.values()]
      .filter((r) => r.sessions >= 2)
      .sort((a, b) => b.sessions - a.sessions || b.count - a.count || a.path.localeCompare(b.path)),
    deceptive_completions: episodes.flatMap((e) =>
      e.deceptive_completions.map((c) => ({ ...c, session_id: e.session_id })),
    ),
    correction_spirals: episodes.reduce((sum, e) => sum + e.correction_spirals, 0),
  };
}
export function buildTracesReport(options: {
  project: string;
  scope: "repo" | "all";
  sessionsScanned: number;
  episodes: Array<TraceEpisode>;
  docPaths: Array<string>;
  suppressions?: Array<SuppressionEntry>;
  installedSkills?: Array<InstalledSkill>;
  maxItems?: number;
}): TracesReport {
  const maxItems = options.maxItems ?? 12;
  const uniqueEpisodes = deduplicateEpisodes(options.episodes);
  const byHarness: Record<string, number> = {};
  const projectCounts = new Map<string, number>();
  const allRecoveries: Array<ErrorRecoveryArc> = [];
  const allCorrections: Array<UserCorrection> = [];

  for (const ep of uniqueEpisodes) {
    byHarness[ep.harness] = (byHarness[ep.harness] ?? 0) + 1;
    projectCounts.set(ep.project, (projectCounts.get(ep.project) ?? 0) + 1);
    allRecoveries.push(...ep.recoveries);
    allCorrections.push(...ep.corrections);
  }

  const rankedRecoveries = rankRecoveries(allRecoveries);
  const rankedCorrections = rankCorrections(allCorrections);
  const driftAlerts = detectStaticDocDrift(options.docPaths, rankedRecoveries, rankedCorrections);
  const pruning = analyzeOfflinePruning(uniqueEpisodes, options.installedSkills ?? []);

  const signals = aggregateSignals(uniqueEpisodes);
  const entries = options.suppressions ?? [];
  const now = Date.now();
  let suppressed = 0;
  function visible(kind: SuppressionEntry["kind"], target: string) {
    if (!isSuppressed(entries, kind, target, now)) {return true;}
    suppressed++;
    return false;
  }
  const unused = pruning.unused_skills.filter((s) => visible("unused-skill", s.skill));
  const associations = pruning.skill_associations.filter((s) => visible("skill-association", s.skill));
  const loops = pruning.retry_loops.filter((s) => visible("retry-loop", s.error_signature));
  signals.read_hotspots = signals.read_hotspots.filter((s) => visible("read-hotspot", s.path));
  const reads = uniqueEpisodes.filter((ep) => ep.total_reads > 0);
  const topProjects = [...projectCounts.entries()]
    .map(([project, sessions]) => ({ project, sessions }))
    .sort((a, b) => b.sessions - a.sessions)
    .slice(0, 10);

  return {
    command: "traces",
    schema_version: "2.1",
    project: options.project,
    scope: options.scope,
    sessions_scanned: options.sessionsScanned,
    sessions_matched: uniqueEpisodes.length,
    by_harness: byHarness,
    recoveries_deduped: rankedRecoveries.length,
    verified_recoveries: rankedRecoveries.filter((r) => r.evidence_state === "verified").length,
    corrections_deduped: rankedCorrections.length,
    verified_corrections: rankedCorrections.filter((c) => c.evidence_state === "verified").length,
    doc_drift_alerts: driftAlerts,
    ...signals,
    suppressed_count: suppressed,
    tool_count: uniqueEpisodes.reduce((n, ep) => n + ep.tool_count, 0),
    skill_session_pairs: uniqueEpisodes.reduce((n, ep) => n + ep.skills_invoked.length, 0),
    total_reads: reads.reduce((n, ep) => n + ep.total_reads, 0),
    read_efficiency: reads.length ? reads.reduce((n, ep) => n + ep.read_efficiency, 0) / reads.length : 1,
    model_shift: pruning.model_shift,
    unused_skills: unused,
    retry_loops: loops.slice(0, maxItems),
    skill_associations: associations,
    recoveries: rankedRecoveries.slice(0, maxItems),
    corrections: rankedCorrections.slice(0, maxItems),
    top_projects: topProjects,
  };
}

export function renderTracesMarkdown(report: TracesReport, asSkill?: string): string {
  const lines: Array<string> = [];

  if (asSkill) {
    lines.push("---", `name: ${asSkill}`,
      `description: Trace-verified runbook and guardrails distilled from ${report.sessions_matched} coding-agent sessions for ${report.project}.`,
     "---", "");
  }

  lines.push(`# Trace Harness Report — \`${report.project}\``, "",
    `> Distilled from **${report.sessions_matched}** session(s) (**${report.verified_recoveries}** verified recurring fixes out of ${report.recoveries_deduped}; **${report.verified_corrections}** verified corrections out of ${report.corrections_deduped}; **${report.doc_drift_alerts.length}** static-doc drift alert(s); **${report.unused_skills.length}** unused skill(s); **${report.retry_loops.length}** retry loop(s); **${report.skill_associations.length}** skill adverse association(s)).`,
   "");

  if (report.doc_drift_alerts.length > 0) {
    lines.push("## Static-Doc Drift Alerts", "");
    for (const alert of report.doc_drift_alerts) {
      lines.push(
        `- **\`${alert.doc_file}\`** documents \`${alert.documented_command}\` (${alert.drift_type}, \`${alert.harness}:${alert.session_id.slice(0, 10)}\`)`,
       `  - Observed: ${alert.evidence}`,
        `  - Working fix: \`${alert.working_fix}\``);
    }
    lines.push("");
  }

  if (!asSkill && (report.unused_skills.length > 0 || report.skill_associations.length > 0)) {
    lines.push("## Pruning Candidates (Review Only)", "");
    for (const sk of report.unused_skills) {
      lines.push(
        `- **Unused skill \`${sk.skill}\`** (\`${sk.path}\`): 0 invocations across ${sk.sessions_checked} matched session(s). Verify whether it is still needed before removing.`,
      );
    }
    for (const assoc of report.skill_associations) {
      lines.push(
        `- **Skill association \`${assoc.skill}\`**: ${Math.round(assoc.adverse_rate_with_skill * 100)}% adverse sessions with skill (${assoc.exposed_sessions}) vs ${Math.round(assoc.adverse_rate_without_skill * 100)}% without (${assoc.unexposed_sessions}) [delta=+${Math.round(assoc.delta * 100)}%]. ${assoc.evidence_note}`,
      );
    }
    lines.push("");
  }

  const loopsToShow = asSkill ? report.retry_loops.filter((l) => l.evidence_state === "verified") : report.retry_loops;
  if (loopsToShow.length > 0) {
    lines.push("## Recurring Retry Loops", "");
    for (const loop of loopsToShow) {
      lines.push(
        `- **[${loop.evidence_state} · ${loop.support_sessions} session(s), max ${loop.repeat_count}x repeats]** \`${loop.tool_name}\`: \`${loop.error_signature}\``,
       `  - Command: \`${loop.command_snippet}\``);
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
    lines.push("## Recurring Error → Recovery Runbook", "");
    for (const r of recoveriesToShow) {
      lines.push(
        `- **[${r.evidence_state} · ${r.support_sessions} session(s), conf=${r.confidence} · graduate→\`${r.graduation_target}\`]** \`${r.failed_tool}\` failed with: \`${r.error_signature}\``,
       `  - Working fix (\`${r.recovery_tool}\`): \`${r.recovery_input.slice(0, 200)}\``,
        `  - Graduation: ${r.graduation_reason}`);
    }
    lines.push("");
  }

  if (correctionsToShow.length > 0) {
    lines.push("## Developer Corrections", "");
    for (const c of correctionsToShow) {
      lines.push(
        `- **[${c.evidence_state} · ${c.support_sessions} session(s), conf=${c.confidence}]** "${c.user_correction}"`,
       `  - After: \`${c.preceding_action}\``);
    }
    lines.push("");
  }

  if (!asSkill && report.deep_analysis && report.deep_analysis.findings.length > 0) {
    lines.push("## Deep Context Audit (Raven-1)", "",
      `> Model: \`${report.deep_analysis.model}\` · ${report.deep_analysis.sessions_analyzed} session(s) · ${report.deep_analysis.detours_detected} verified context issue(s) · ${report.deep_analysis.alignment_alerts_detected} alignment alert(s) · mean ${report.deep_analysis.mean_latency_ms}ms`,
     "");
    for (const f of report.deep_analysis.findings) {
      const status = f.context_hurt_verified ? `VERIFIED ${f.context_hurt}` : f.context_hurt;
      lines.push(
        `- **\`${f.harness}:${f.session_id.slice(0, 10)}\`** [${status}] intent_match=${f.intent_match_score}/2, friction=${f.friction_prob}, deceptive_completion=${f.deceptive_completion_prob}, unauthorized_action=${f.unauthorized_action_prob}, alerts=${f.alignment_alerts.join(", ") || "none"} — ${f.verification_note}`,
      );
    }
    lines.push("");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}
