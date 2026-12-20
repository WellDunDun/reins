import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { proveEnforcementRule } from "../enforcement/proof";
import type { ProofRuleKind } from "../enforcement/proof";
import { detectRetirementCandidates, measureInterventionOutcome, measureSignatureAdherence } from "../interventions/adherence";
import {
  activateIntervention, addSuppression, loadInterventions, loadSuppressions, proposeIntervention,
  recordInterventionMeasurement, recordInterventionProof, removeSuppression, retireIntervention,
  rollbackIntervention, saveInterventions, saveSuppressions,
} from "../interventions/store";
import type { InterventionRecord, SuppressionEntry } from "../interventions/store";
import { redactText } from "../traces/parser";
import { loadMatchedTraces } from "./traces";
import type { TracesOptions } from "./traces";

export const ACTIONS = ["list", "propose", "verify", "activate", "measure", "retire", "rollback", "suppress", "unsuppress"] as const;
export const FINDINGS = ["recovery", "retry-loop", "correction", "unused-skill", "skill-association", "prose-rule", "doc-drift"] as const;
const targets = ["lint-or-type", "hook-or-script", "skill-prune", "agents-md", "local-recall"] as const;

export interface InterventionOptions extends TracesOptions {
  action: typeof ACTIONS[number];
  ledgerPath?: string;
  id?: string;
  rule?: ProofRuleKind;
  trustConfig?: boolean;
  scope: InterventionRecord["scope"];
  target?: string;
  kind?: InterventionRecord["finding_kind"] | SuppressionEntry["kind"];
  signature?: string;
  title?: string;
  ref?: string;
  rollbackRef?: string;
  reason?: string;
  expiresAt?: string;
}

function required(value: string | undefined, flag: string) {
  if (!value?.trim()) {throw new Error(`Missing --${flag}`);}
  return value;
}

function proposal(options: InterventionOptions) {
  const { report, matched } = loadMatchedTraces({ ...options, perHarness: true });
  const recurring = [
    ...report.recoveries.map((r) => ({ kind: "recovery" as const, signature: r.error_signature, target: r.graduation_target, count: r.support_sessions })),
    ...report.retry_loops.map((r) => ({ kind: "retry-loop" as const, signature: r.error_signature, target: "hook-or-script" as const, count: r.support_sessions })),
    ...report.corrections.map((r) => ({ kind: "correction" as const, signature: r.user_correction, target: "agents-md" as const, count: r.support_sessions })),
  ].filter((row) => row.count >= 2 && (!options.kind || row.kind === options.kind))
    .sort((a, b) => b.count - a.count)[0];
  const finding = options.signature ? undefined : recurring;
  const rawSignature = options.signature ?? finding?.signature;
  if (!rawSignature?.trim()) {throw new Error("No recurring finding. Provide --signature and optionally --kind and --title.");}
  const signature = redactText(rawSignature);
  const findingKind = options.kind ?? finding?.kind ?? "recovery";
  if (findingKind === "read-hotspot") {throw new Error("read-hotspot is only available for suppression");}
  const target = targets.find((t) => t === (options.target ?? finding?.target ?? "lint-or-type"));
  if (!target) {throw new Error(`Expected --target ${targets.join(" | ")}`);}
  const harnesses = options.harness && options.harness !== "auto" ? [options.harness] : [];
  if (options.scope === "harness" && !harnesses.length) {throw new Error("Harness scope requires --harness");}
  const now = Date.now();
  const supporting: Array<string> = [];
  const stats = measureSignatureAdherence(matched, {
    findingKind, signature, untilMs: now + 1, onViolation: (ep) => supporting.push(ep.session_id),
  });
  const { opportunities, violations, violation_rate, sessions } = stats;
  const record = proposeIntervention({
    finding_id: createHash("sha256").update(signature.trim().toLowerCase()).digest("hex").slice(0, 24),
    finding_kind: findingKind, signature, title: options.title ?? `Address recurring ${findingKind}`,
    scope: options.scope, target, harnesses,
    supporting_sessions: supporting,
    baseline: { opportunities, violations, violation_rate, sessions, by_harness: stats.by_harness, measured_at: new Date(now).toISOString() },
  }, now);
  return { record, stats };
}

export function runInterventions(options: InterventionOptions) {
  const { action, kind, scope, reason, id } = options;
  const store = { targetDir: resolve(options.path), ledgerPath: options.ledgerPath, suppressionsPath: options.suppressionsPath };
  const meta = { command: "interventions", action };
  if (action === "suppress" || action === "unsuppress") {
    const entries = loadSuppressions(store);
    if (action === "unsuppress") {
      const next = removeSuppression(entries, required(id, "id"));
      if (next.length === entries.length) {throw new Error("Unknown suppression id");}
      saveSuppressions(next, store);
      return { ...meta, removed: id };
    }
    if (scope !== "repo" && scope !== "global") {throw new Error("Suppression scope must be repo or global");}
    if (!kind || kind === "recovery" || kind === "correction" || kind === "doc-drift") {
      throw new Error("Use --kind unused-skill, read-hotspot, skill-association, retry-loop or prose-rule");
    }
    const next = addSuppression(entries, {
      scope, kind, target: required(options.target ?? options.signature, "target"), reason: required(reason, "reason"),
      ...(options.expiresAt && { expires_at: options.expiresAt }),
    });
    saveSuppressions(next, store);
    return { ...meta, suppression: next.at(-1) };
  }

  const records = loadInterventions(store);
  if (action === "list") {return { ...meta, interventions: records, suppressions: loadSuppressions(store) };}
  if (action === "propose") {
    const { record, stats } = proposal(options);
    if (records.some((r) => r.id === record.id)) {throw new Error(`Intervention already exists: ${record.id}`);}
    saveInterventions([...records, record], store);
    return { ...meta, intervention: record, baseline: stats };
  }
  const recordId = required(id, "id");
  const record = records.find((r) => r.id === recordId);
  if (!record) {throw new Error("Unknown intervention id");}
  function save(next: InterventionRecord) {
    saveInterventions(records.map((r) => r.id === next.id ? next : r), store);
    return { ...meta, intervention: next };
  }
  switch (action) {
    case "verify": {
      if (!options.rule) {throw new Error("Missing --rule");}
      const proof = proveEnforcementRule({
        targetDir: store.targetDir,
        ruleKind: options.rule,
        trustConfig: options.trustConfig,
      });
      return { ...save(recordInterventionProof(record, proof)), proof };
    }
    case "activate":
      return save(activateIntervention(record, {
        enforcement_ref: required(options.ref, "ref"),
        ...(options.rollbackRef && { rollback_ref: options.rollbackRef }),
      }));
    case "retire": return save(retireIntervention(record, reason));
    case "rollback": return save(rollbackIntervention(record, reason));
    case "measure": {
      const active = record.history.find((entry) => entry.status === "active");
      if (!active || record.status !== "active") {throw new Error("Measurement requires an active intervention");}
      const { matched } = loadMatchedTraces({ ...options, perHarness: true });
      const scoped = matched.filter((ep) => !record.harnesses.length || record.harnesses.includes(ep.harness));
      const nowMs = Date.now();
      const query = { signature: record.signature, findingKind: record.finding_kind };
      const start = Date.parse(active.timestamp);
      const before = record.baseline ?? measureSignatureAdherence(scoped, { ...query, untilMs: start });
      const after = measureSignatureAdherence(scoped, { ...query, sinceMs: start, untilMs: nowMs + 1 });
      const outcome = measureInterventionOutcome(record, scoped, { nowMs });
      const retirement_candidates = detectRetirementCandidates(records, matched, nowMs).map((r) => r.id);
      return { ...save(recordInterventionMeasurement(record, outcome)), before, after, outcome, retirement_candidates };
    }
  }
}
