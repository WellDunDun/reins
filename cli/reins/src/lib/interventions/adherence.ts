import { deduplicateEpisodes } from "../traces/pruning";
import type { TraceEpisode } from "../types";
import { analyzeInterventionConfounding, evaluateAdherenceStatistics } from "./stats";
import type { InterventionMeasurement, InterventionRecord } from "./store";

export type { InterventionMeasurement } from "./store";

const DAY_MS = 86_400_000;
export const DEFAULT_RECALL_HALF_LIFE_DAYS = 21;

export function exponentialDecayWeight(
  timestampIso: string | undefined,
  nowMs = Date.now(),
  halfLifeDays = DEFAULT_RECALL_HALF_LIFE_DAYS,
): number {
  const age = timestampIso ? nowMs - Date.parse(timestampIso) : 0;
  if (!Number.isFinite(age) || age <= 0 || !Number.isFinite(halfLifeDays) || halfLifeDays <= 0) {return 1;}
  return Math.max(0.15 + Number.EPSILON, 2 ** (-age / DAY_MS / halfLifeDays));
}

interface Counts {
  opportunities: number;
  violations: number;
  violation_rate: number;
  sessions: number;
}

export interface AdherenceStats extends Counts {
  by_harness: Record<string, Counts>;
  by_model: Record<string, Counts>;
}

interface SignatureOptions {
  signature: string;
  findingKind: InterventionRecord["finding_kind"];
  skillName?: string;
  onObservation?: (episode: TraceEpisode) => void;
  onViolation?: (episode: TraceEpisode) => void;
  sinceMs?: number;
  untilMs?: number;
}

function normalize(value: string): string {
  return value.trim().toLowerCase().replaceAll(/\s+/g, " ");
}

function observationFor(options: SignatureOptions) {
  const signature = normalize(options.signature);
  if (!signature) {throw new Error("An adherence signature is required");}
  const skill = normalize(options.skillName ?? signature.replace(/^skill:/, ""));
  const matches = (value: string) => normalize(value).includes(signature);

  return (ep: TraceEpisode): { opportunities: number; violations: number } | undefined => {
    switch (options.findingKind) {
      case "recovery":
      case "retry-loop": {
        const events = options.findingKind === "recovery" ? ep.recoveries : ep.retry_loops;
        const opportunities = Math.max(ep.tool_count, ep.commands_run.length, events.length);
        if (!opportunities) {return undefined;}
        const violations = events.filter((event) => normalize(event.error_signature) === signature).length;
        return { opportunities, violations };
      }
      case "skill-association":
      case "unused-skill": {
        const exposed = ep.skills_invoked.some((name) => normalize(name) === skill);
        if (!exposed && options.findingKind === "skill-association") {return undefined;}
        const adverse = ep.retry_loops.length > 0 || ep.rollback_events.length > 0;
        return { opportunities: 1, violations: Number(exposed && adverse) };
      }
      case "correction":
      case "prose-rule":
      case "doc-drift": {
        if (!(ep.commands_run.length || ep.files_touched.length || ep.corrections.length || ep.recoveries.length || ep.retry_loops.length)) {
          return undefined;
        }
        const corrected = ep.corrections.some((event) => matches(event.user_correction) || matches(event.preceding_action));
        const drift = options.findingKind !== "correction" && (
          ep.recoveries.some((event) => matches(event.failed_input) || matches(event.error_signature)) ||
          ep.retry_loops.some((event) => matches(event.command_snippet) || matches(event.error_signature))
        );
        return { opportunities: 1, violations: Number(corrected || drift) };
      }
    }
  };
}

function emptyCounts(): Counts {
  return { opportunities: 0, violations: 0, violation_rate: 0, sessions: 0 };
}

function group(groups: Map<string, Counts>, key: string): Counts {
  const counts = groups.get(key) ?? emptyCounts();
  groups.set(key, counts);
  return counts;
}

// Use half-open time windows so the activation instant belongs only to the post period.
export function measureSignatureAdherence(
  episodes: ReadonlyArray<TraceEpisode>,
  options: SignatureOptions,
): AdherenceStats {
  const total = emptyCounts();
  const harnesses = new Map<string, Counts>();
  const models = new Map<string, Counts>();
  const observe = observationFor(options);
  for (const ep of deduplicateEpisodes([...episodes])) {
    if (options.sinceMs !== undefined || options.untilMs !== undefined) {
      const time = Date.parse(ep.timestamp);
      if (!Number.isFinite(time) || time < (options.sinceMs ?? -Infinity) || time >= (options.untilMs ?? Infinity)) {
        continue;
      }
    }
    const observation = observe(ep);
    if (!observation) {continue;}
    options.onObservation?.(ep);
    if (observation.violations) {options.onViolation?.(ep);}
    for (const bucket of [total, group(harnesses, ep.harness), group(models, ep.model || "unknown")]) {
      bucket.sessions++;
      bucket.opportunities += observation.opportunities;
      bucket.violations += observation.violations;
      bucket.violation_rate = bucket.violations / bucket.opportunities;
    }
  }
  return { ...total, by_harness: Object.fromEntries(harnesses), by_model: Object.fromEntries(models) };
}

function activationTime(record: InterventionRecord): number {
  // Measurements append more active entries. The first one marks deployment.
  const activated = record.history.find((entry) => entry.status === "active");
  return activated ? Date.parse(activated.timestamp) : Number.NaN;
}

function inScope(record: InterventionRecord, ep: TraceEpisode): boolean {
  return record.harnesses.length === 0 || record.harnesses.includes(ep.harness);
}

interface MeasurementOptions {
  minPostSessions?: number;
  nowMs?: number;
  allInterventions?: ReadonlyArray<InterventionRecord>;
}

function compareRates(before: Counts, after: Counts) {
  return evaluateAdherenceStatistics({
    baselineOpportunities: before.opportunities, baselineViolations: before.violations,
    postOpportunities: after.opportunities, postViolations: after.violations,
  });
}

function measureWindows(
  intervention: InterventionRecord,
  episodes: ReadonlyArray<TraceEpisode>,
  options: MeasurementOptions,
) {
  const now = options.nowMs ?? Date.now();
  const start = activationTime(intervention);
  const active = Number.isFinite(start) && start <= now;
  const scoped = active ? episodes.filter((ep) => inScope(intervention, ep)) : [];
  const query = { signature: intervention.signature, findingKind: intervention.finding_kind };
  const before = intervention.baseline ?? measureSignatureAdherence(scoped, { ...query, untilMs: start });
  const post: Array<TraceEpisode> = [];
  const after = measureSignatureAdherence(scoped, {
    ...query, sinceMs: start, untilMs: now + 1, onObservation: (ep) => post.push(ep),
  });
  const delta = active ? after.violation_rate - before.violation_rate : 0;
  let verdict: InterventionMeasurement["verdict"] = "insufficient_evidence";
  if (before.opportunities > 0 &&
    after.sessions >= (options.minPostSessions ?? 5) && after.opportunities >= 3) {
    verdict = delta < 0 ? "helped" : delta > 0 ? "regressed" : "neutral";
  }
  const statistics = compareRates(before, after);
  // Session IDs are unique within a harness. Qualify them if two harnesses
  // reuse an ID so a clean session cannot pull in a confounded namesake.
  const sessions = new Set(post.map((ep) => ep.session_id)).size === post.length ? post :
    post.map((ep) => ({ ...ep, session_id: ep.harness + ":" + ep.session_id }));
  const confounding = analyzeInterventionConfounding(intervention, options.allInterventions ?? [], sessions);
  const outcome: InterventionMeasurement = {
    opportunities: after.opportunities,
    violations: after.violations,
    sessions: after.sessions,
    violation_rate: after.violation_rate,
    delta_rate: delta,
    verdict,
    measured_at: new Date(now).toISOString(),
    p_value: statistics.p_value,
    test_used: statistics.test_used,
    statistically_significant: statistics.statistically_significant,
    statistical_verdict: statistics.statistical_verdict,
    underpowered: statistics.underpowered,
    confounded: confounding.confounded,
    confounded_by: confounding.confounded_by
      .filter((row) => row.overlap === "same_metric" && row.overlap_sessions > 0).map((row) => row.id),
    clean_sessions: confounding.clean_session_ids.length,
  };
  const details = { before, after, outcome, statistics, confounding };
  if (confounding.confounded && confounding.clean_session_ids.length > 0) {
    const clean = new Set(confounding.clean_session_ids);
    const cleanAfter = measureSignatureAdherence(sessions.filter((ep) => clean.has(ep.session_id)), query);
    return { ...details, clean_window_statistics: compareRates(before, cleanAfter) };
  }
  return details;
}

export function measureInterventionOutcome(
  intervention: InterventionRecord, episodes: ReadonlyArray<TraceEpisode>, options: MeasurementOptions & { details: true },
): ReturnType<typeof measureWindows>;
export function measureInterventionOutcome(
  intervention: InterventionRecord, episodes: ReadonlyArray<TraceEpisode>, options?: MeasurementOptions,
): InterventionMeasurement;
export function measureInterventionOutcome(
  intervention: InterventionRecord, episodes: ReadonlyArray<TraceEpisode>, options: MeasurementOptions & { details?: boolean } = {},
) {
  const result = measureWindows(intervention, episodes, options);
  return options.details ? result : result.outcome;
}

export function detectRetirementCandidates(
  interventions: ReadonlyArray<InterventionRecord>,
  episodes: ReadonlyArray<TraceEpisode>,
  nowMs = Date.now(),
): Array<InterventionRecord> {
  const recent = deduplicateEpisodes([...episodes])
    .filter((ep) => Date.parse(ep.timestamp) <= nowMs)
    .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
  return interventions.filter((record) => {
    if (record.status !== "active") {return false;}
    const start = activationTime(record);
    const observe = observationFor({ signature: record.signature, findingKind: record.finding_kind });
    let sessions = 0;
    let latest = 0;
    for (const ep of recent) {
      const time = Date.parse(ep.timestamp);
      if (!(time >= start)) {break;}
      if (!inScope(record, ep)) {continue;}
      const observation = observe(ep);
      if (!observation) {continue;}
      if (observation.violations) {break;}
      if (sessions === 0) {
        latest = time;
        if (nowMs - latest > 30 * DAY_MS) {break;}
      }
      sessions++;
      if (sessions >= 10 && latest - time >= 30 * DAY_MS) {return true;}
    }
    return false;
  });
}
