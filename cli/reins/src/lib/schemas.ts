import { Option, Schema } from "effect";
import { HARNESS_NAMES } from "./types";

const HarnessNameSchema = Schema.Literals(HARNESS_NAMES);

export const RavenSpanSourceSchema = Schema.Struct({
  start: Schema.optionalKey(Schema.Finite),
  end: Schema.optionalKey(Schema.Finite),
  path: Schema.optionalKey(Schema.Array(Schema.Unknown)),
});

export const RavenSpanSchema = Schema.Struct({
  start: Schema.optionalKey(Schema.Finite),
  end: Schema.optionalKey(Schema.Finite),
  text: Schema.optionalKey(Schema.String),
  score: Schema.optionalKey(Schema.Finite),
  sources: Schema.optionalKey(Schema.Array(RavenSpanSourceSchema)),
});

export const RavenAnswerSchema = Schema.Struct({
  type: Schema.optionalKey(Schema.String),
  noul: Schema.optionalKey(Schema.Finite),
  score: Schema.optionalKey(Schema.Finite),
  choice: Schema.optionalKey(Schema.String),
  evidence: Schema.optionalKey(Schema.Array(RavenSpanSchema)),
});

export const RavenUsageSchema = Schema.Struct({
  input_tokens: Schema.optionalKey(Schema.Finite),
  output_tokens: Schema.optionalKey(Schema.Finite),
  cost: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
});

export const RavenDecisionResponseSchema = Schema.Struct({
  answers: Schema.optionalKey(Schema.Record(Schema.String, RavenAnswerSchema)),
  truncated: Schema.optionalKey(Schema.Boolean),
  usage: Schema.optionalKey(RavenUsageSchema),
});

export type RavenDecisionResponse = typeof RavenDecisionResponseSchema.Type;
export type RavenSpan = typeof RavenSpanSchema.Type;

export const JsonRpcRequestSchema = Schema.Struct({
  jsonrpc: Schema.optionalKey(Schema.String),
  id: Schema.optionalKey(Schema.NullOr(Schema.Union([Schema.String, Schema.Finite]))),
  method: Schema.optionalKey(Schema.String),
  params: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});

export type JsonRpcRequest = typeof JsonRpcRequestSchema.Type;

export const CustomCheckEntrySchema = Schema.Struct({
  name: Schema.optionalKey(Schema.String),
  type: Schema.optionalKey(Schema.String),
  path: Schema.optionalKey(Schema.String),
  pattern: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
  fix: Schema.optionalKey(Schema.String),
});

export const CustomChecksFileSchema = Schema.Struct({
  checks: Schema.optionalKey(Schema.Array(CustomCheckEntrySchema)),
});

export const UnknownRecordSchema = Schema.Record(Schema.String, Schema.Unknown);

export type JsonObject = typeof UnknownRecordSchema.Type;
const decodeJsonRpcOption = Schema.decodeUnknownOption(JsonRpcRequestSchema);
const decodeCustomChecksOption = Schema.decodeUnknownOption(CustomChecksFileSchema);

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asRecord(value: unknown): JsonObject | undefined {
  return isJsonObject(value) ? value : undefined;
}

export function parseJsonRecord(text: string): JsonObject | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return asRecord(parsed);
  } catch {
    return undefined;
  }
}

export function parseJsonRpcRequest(text: string): JsonRpcRequest | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    const decoded = decodeJsonRpcOption(parsed);
    return Option.isSome(decoded) ? decoded.value : undefined;
  } catch {
    return undefined;
  }
}

export function parseCustomChecksFile(text: string): typeof CustomChecksFileSchema.Type | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    const decoded = decodeCustomChecksOption(parsed);
    return Option.isSome(decoded) ? decoded.value : undefined;
  } catch {
    return undefined;
  }
}

const ErrorRecoveryArcSchema = Schema.Struct({
  arc_id: Schema.String,
  session_id: Schema.String,
  harness: HarnessNameSchema,
  project: Schema.String,
  timestamp: Schema.String,
  failed_tool: Schema.String,
  failed_input: Schema.String,
  error_signature: Schema.String,
  recovery_tool: Schema.String,
  recovery_input: Schema.String,
  recovery_suffix_id: Schema.optionalKey(Schema.String),
  recovery_outcome: Schema.String,
});

const UserCorrectionSchema = Schema.Struct({
  correction_id: Schema.String,
  session_id: Schema.String,
  harness: HarnessNameSchema,
  project: Schema.String,
  timestamp: Schema.String,
  preceding_action: Schema.String,
  user_correction: Schema.String,
  agent_followup: Schema.String,
});

const RetryLoopSignalSchema = Schema.Struct({
  loop_id: Schema.String,
  session_id: Schema.String,
  harness: HarnessNameSchema,
  project: Schema.String,
  timestamp: Schema.String,
  tool_name: Schema.String,
  command_snippet: Schema.String,
  error_signature: Schema.String,
  repeat_count: Schema.Finite,
});

const TraceTurnSummarySchema = Schema.Struct({
  role: Schema.Literals(["user", "assistant"]),
  kind: Schema.Literals(["message", "tool_ok", "tool_fail", "skill", "instruction"]),
  text: Schema.String,
  tool_name: Schema.optionalKey(Schema.String),
  tool_input: Schema.optionalKey(Schema.String),
  tool_output: Schema.optionalKey(Schema.String),
});

const CompletionClaimSchema = Schema.Struct({
  check: Schema.Literals(["tests", "build", "lint", "typecheck", "checks"]),
  kind: Schema.Literals(["unverified_claim", "contradicted_claim"]),
  seq: Schema.Finite,
});

export const TraceEpisodeSchema = Schema.Struct({
  read_efficiency: Schema.Finite,
  unique_read_bytes: Schema.optionalKey(Schema.Finite),
  total_read_bytes: Schema.optionalKey(Schema.Finite),
  total_reads: Schema.Finite,
  redundant_reads: Schema.mutable(Schema.Array(Schema.Struct({ path: Schema.String, count: Schema.Finite }))),
  deceptive_completions: Schema.mutable(Schema.Array(CompletionClaimSchema)),
  correction_spirals: Schema.Finite,
  session_id: Schema.String,
  harness: HarnessNameSchema,
  project: Schema.String,
  cwd: Schema.String,
  timestamp: Schema.String,
  source_path: Schema.String,
  source_mtime_ms: Schema.Finite,
  model: Schema.optionalKey(Schema.String),
  goal: Schema.String,
  commands_run: Schema.mutable(Schema.Array(Schema.String)),
  files_touched: Schema.mutable(Schema.Array(Schema.String)),
  skills_invoked: Schema.mutable(Schema.Array(Schema.String)),
  retry_loops: Schema.mutable(Schema.Array(RetryLoopSignalSchema)),
  rollback_events: Schema.mutable(Schema.Array(Schema.String)),
  timeline_turns: Schema.mutable(Schema.Array(TraceTurnSummarySchema)),
  tool_count: Schema.Finite,
  error_count: Schema.Finite,
  recoveries: Schema.mutable(Schema.Array(ErrorRecoveryArcSchema)),
  corrections: Schema.mutable(Schema.Array(UserCorrectionSchema)),
});
