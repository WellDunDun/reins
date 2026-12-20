import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Schema } from "effect";
import { redactText } from "../traces/parser";
import { HARNESS_NAMES } from "../types";

const text = Schema.String.check(Schema.isPattern(/\S/));
const timestamp = Schema.String.check(Schema.makeFilter((value) => Number.isFinite(Date.parse(value))));
const count = Schema.Finite.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0));
const version = count.check(Schema.isGreaterThanOrEqualTo(1));
const status = Schema.Literals(["proposed", "verified", "active", "retired", "rolled_back"]);
const counts = {
  opportunities: count,
  violations: count,
  violation_rate: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  sessions: count,
};
const baselineFields = {
  ...counts,
  measured_at: timestamp,
};
const measurement = Schema.Struct({
  ...baselineFields,
  delta_rate: Schema.Finite.check(Schema.isBetween({ minimum: -1, maximum: 1 })),
  verdict: Schema.Literals(["helped", "regressed", "neutral", "insufficient_evidence"]),
  p_value: Schema.optionalKey(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
  test_used: Schema.optionalKey(Schema.Literals(["fisher_exact", "two_proportion_z"])),
  statistically_significant: Schema.optionalKey(Schema.Boolean),
  statistical_verdict: Schema.optionalKey(Schema.Literals([
    "insufficient_baseline", "underpowered", "significant_improvement", "significant_regression", "not_significant",
  ])),
  underpowered: Schema.optionalKey(Schema.Boolean),
  confounded: Schema.optionalKey(Schema.Boolean),
  confounded_by: Schema.optionalKey(Schema.mutable(Schema.Array(text))),
  clean_sessions: Schema.optionalKey(count),
});
const proof = Schema.Struct({
  proven: Schema.Boolean,
  enforcer: text,
  rule_kind: text,
  verified_at: timestamp,
  diagnostic_excerpt: Schema.optionalKey(Schema.String),
});

export const InterventionRecordSchema = Schema.Struct({
  id: text,
  version,
  finding_id: text,
  finding_kind: Schema.Literals([
    "recovery", "retry-loop", "correction", "unused-skill", "skill-association", "prose-rule", "doc-drift",
  ]),
  title: text,
  status,
  scope: Schema.Literals(["repo", "harness", "machine", "global"]),
  target: Schema.Literals(["lint-or-type", "hook-or-script", "skill-prune", "agents-md", "local-recall"]),
  harnesses: Schema.mutable(Schema.Array(Schema.Literals(HARNESS_NAMES))),
  signature: text,
  supporting_sessions: Schema.mutable(Schema.Array(text)),
  enforcement_ref: Schema.optionalKey(text),
  rollback_ref: Schema.optionalKey(text),
  proof: Schema.optionalKey(proof),
  baseline: Schema.optionalKey(Schema.Struct({
    ...baselineFields,
    by_harness: Schema.optionalKey(Schema.Record(Schema.String, Schema.Struct(counts))),
  })),
  latest_measurement: Schema.optionalKey(measurement),
  created_at: timestamp,
  updated_at: timestamp,
  history: Schema.mutable(Schema.Array(Schema.Struct({
    version,
    status,
    timestamp,
    note: text,
    enforcement_ref: Schema.optionalKey(text),
  }))),
}).check(Schema.makeFilter((record) =>
  record.history.length === record.version &&
  record.history.every((entry, index) => entry.version === index + 1) &&
  record.history.at(-1)?.status === record.status &&
  record.history.at(-1)?.timestamp === record.updated_at,
));

export const SuppressionEntrySchema = Schema.Struct({
  id: text,
  kind: Schema.Literals(["unused-skill", "read-hotspot", "skill-association", "retry-loop", "prose-rule"]),
  target: text,
  reason: text,
  scope: Schema.Literals(["repo", "global"]),
  created_at: timestamp,
  expires_at: Schema.optionalKey(timestamp),
});

export type InterventionRecord = typeof InterventionRecordSchema.Type;
export type InterventionStatus = InterventionRecord["status"];
export type InterventionMeasurement = typeof measurement.Type;
export type InterventionProof = typeof proof.Type;
export type InterventionBaseline = NonNullable<InterventionRecord["baseline"]>;
export type SuppressionEntry = typeof SuppressionEntrySchema.Type;

export interface StoreOptions {
  targetDir?: string;
  ledgerPath?: string;
  suppressionsPath?: string;
}

const strict = { onExcessProperty: "error" } as const;
const decodeRecord = Schema.decodeUnknownSync(InterventionRecordSchema, strict);
const decodeSuppression = Schema.decodeUnknownSync(SuppressionEntrySchema, strict);
function uniqueIds(rows: ReadonlyArray<{ id: string }>): boolean {
  return new Set(rows.map((row) => row.id)).size === rows.length;
}

const decodeLedger = Schema.decodeUnknownSync(Schema.Struct({
  version: Schema.Literal(1),
  interventions: Schema.mutable(Schema.Array(InterventionRecordSchema)).check(Schema.makeFilter(uniqueIds)),
}), strict);
const decodeSuppressions = Schema.decodeUnknownSync(Schema.Struct({
  version: Schema.Literal(1),
  suppressions: Schema.mutable(Schema.Array(SuppressionEntrySchema)).check(Schema.makeFilter(uniqueIds)),
}), strict);

function ledgerPath(options: StoreOptions): string {
  return options.ledgerPath ?? join(options.targetDir ?? process.cwd(), ".reins", "interventions.json");
}

function suppressionsPath(options: StoreOptions): string {
  return options.suppressionsPath ?? join(options.targetDir ?? process.cwd(), ".reins", "suppressions.json");
}

function writeAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

// Only a missing file means an empty ledger. Propagate corruption and unknown versions to callers.
export function loadInterventions(options: StoreOptions = {}): Array<InterventionRecord> {
  const path = ledgerPath(options);
  return existsSync(path) ? decodeLedger(JSON.parse(readFileSync(path, "utf8"))).interventions : [];
}

export function saveInterventions(interventions: ReadonlyArray<InterventionRecord>, options: StoreOptions = {}): void {
  writeAtomic(ledgerPath(options), decodeLedger({ version: 1, interventions }));
}

export function loadSuppressions(options: StoreOptions = {}): Array<SuppressionEntry> {
  const path = suppressionsPath(options);
  return existsSync(path) ? decodeSuppressions(JSON.parse(readFileSync(path, "utf8"))).suppressions : [];
}

export function saveSuppressions(suppressions: ReadonlyArray<SuppressionEntry>, options: StoreOptions = {}): void {
  writeAtomic(suppressionsPath(options), decodeSuppressions({ version: 1, suppressions }));
}

function stableId(parts: ReadonlyArray<string>): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 24);
}

export type InterventionProposal = Pick<InterventionRecord,
  "finding_id" | "finding_kind" | "title" | "scope" | "target" | "harnesses" | "signature" |
  "supporting_sessions" | "enforcement_ref" | "rollback_ref" | "baseline"
>;

export function proposeIntervention(input: InterventionProposal, nowMs = Date.now()): InterventionRecord {
  const at = new Date(nowMs).toISOString();
  const harnesses = [...new Set(input.harnesses)].sort();
  const id = "int_" + stableId([input.finding_kind, input.finding_id, input.scope, input.target, ...harnesses]);
  return decodeRecord({
    ...input,
    id,
    harnesses,
    title: redactText(input.title),
    signature: redactText(input.signature).trim().replaceAll(/\s+/g, " ").toLowerCase(),
    status: "proposed",
    version: 1,
    created_at: at,
    updated_at: at,
    history: [{ version: 1, status: "proposed", timestamp: at, note: "Proposed" }],
  });
}

type Change = Pick<InterventionRecord, "proof" | "baseline" | "latest_measurement" | "enforcement_ref" | "rollback_ref">;

function revise(
  record: InterventionRecord,
  next: InterventionStatus,
  note: string,
  nowMs: number,
  change: Change = {},
): InterventionRecord {
  if (record.status === "rolled_back" || record.status === "retired") {
    throw new Error("Cannot revise a closed intervention");
  }
  const at = new Date(nowMs).toISOString();
  const ref = change.enforcement_ref ?? record.enforcement_ref;
  const entry = {
    version: record.version + 1,
    status: next,
    timestamp: at,
    note: redactText(note),
    ...(ref && { enforcement_ref: ref }),
  };
  return decodeRecord({
    ...record,
    ...change,
    version: entry.version,
    status: next,
    updated_at: at,
    history: [...record.history, entry],
  });
}

export function recordInterventionProof(
  record: InterventionRecord,
  result: InterventionProof,
  nowMs = Date.now(),
): InterventionRecord {
  const next = record.status === "active" ? "active" : result.proven ? "verified" : "proposed";
  return revise(record, next, result.proven ? "Proof verified" : "Proof failed", nowMs, {
    proof: {
      proven: result.proven,
      enforcer: result.enforcer,
      rule_kind: result.rule_kind,
      verified_at: result.verified_at,
      ...(result.diagnostic_excerpt !== undefined && { diagnostic_excerpt: redactText(result.diagnostic_excerpt) }),
    },
  });
}

export function activateIntervention(
  record: InterventionRecord,
  options: Pick<InterventionRecord, "enforcement_ref" | "rollback_ref" | "baseline"> = {},
  nowMs = Date.now(),
): InterventionRecord {
  if (record.status === "active") {throw new Error("Intervention already active");}
  return revise(record, "active", "Activated", nowMs, options);
}

export function recordInterventionMeasurement(
  record: InterventionRecord,
  result: InterventionMeasurement,
): InterventionRecord {
  if (record.status !== "active") {throw new Error("Measurement requires an active intervention");}
  return revise(record, "active", "Measured " + result.verdict, Date.parse(result.measured_at), { latest_measurement: result });
}

export function retireIntervention(record: InterventionRecord, note = "Retired", nowMs = Date.now()): InterventionRecord {
  return revise(record, "retired", note, nowMs);
}

export function rollbackIntervention(record: InterventionRecord, note = "Rolled back", nowMs = Date.now()): InterventionRecord {
  if (record.status !== "active") {throw new Error("Rollback requires an active intervention");}
  return revise(record, "rolled_back", note, nowMs);
}

export function addSuppression(
  entries: ReadonlyArray<SuppressionEntry>,
  input: Omit<SuppressionEntry, "id" | "created_at">,
  nowMs = Date.now(),
): Array<SuppressionEntry> {
  const entry = decodeSuppression({
    ...input,
    reason: redactText(input.reason),
    id: "sup_" + stableId([input.scope, input.kind, input.target]),
    created_at: new Date(nowMs).toISOString(),
  });
  return [...removeSuppression(entries, entry.id), entry];
}

export function removeSuppression(entries: ReadonlyArray<SuppressionEntry>, id: string): Array<SuppressionEntry> {
  return entries.filter((entry) => entry.id !== id);
}

export function isSuppressed(
  entries: ReadonlyArray<SuppressionEntry>,
  kind: SuppressionEntry["kind"],
  target: string,
  nowMs = Date.now(),
): boolean {
  return entries.some((entry) => entry.kind === kind && entry.target === target &&
    (!entry.expires_at || Date.parse(entry.expires_at) > nowMs));
}
