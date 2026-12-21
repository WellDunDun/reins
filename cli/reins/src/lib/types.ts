export type CheckStatus = "pass" | "warn" | "fail";
export type CheckCategory = "instructions" | "mechanical" | "traces";

export interface HarnessCheck {
  code: string;
  category: CheckCategory;
  status: CheckStatus;
  path?: string;
  message: string;
  fix: string;
}

export const HARNESS_NAMES = ["claude-code", "codex", "cursor", "opencode", "antigravity", "pi"] as const;
export type HarnessName = (typeof HARNESS_NAMES)[number];
export type EvidenceState = "verified" | "exploratory";
export type GraduationTarget = "lint-or-type" | "hook-or-script" | "agents-md" | "local-recall";

export interface ErrorRecoveryArc {
  arc_id: string;
  session_id: string;
  harness: HarnessName;
  project: string;
  timestamp: string;
  failed_tool: string;
  failed_input: string;
  error_signature: string;
  recovery_tool: string;
  recovery_input: string;
  recovery_suffix_id?: string;
  recovery_outcome: string;
}

export interface UserCorrection {
  correction_id: string;
  session_id: string;
  harness: HarnessName;
  project: string;
  timestamp: string;
  preceding_action: string;
  user_correction: string;
  agent_followup: string;
}

export interface RetryLoopSignal {
  loop_id: string;
  session_id: string;
  harness: HarnessName;
  project: string;
  timestamp: string;
  tool_name: string;
  command_snippet: string;
  error_signature: string;
  repeat_count: number;
}

export interface TraceTurnSummary {
  role: "user" | "assistant";
  kind: "message" | "tool_ok" | "tool_fail" | "skill" | "instruction";
  text: string;
  tool_name?: string;
  tool_input?: string;
  tool_output?: string;
}

export interface CompletionClaim {
  check: "tests" | "build" | "lint" | "typecheck" | "checks";
  kind: "unverified_claim" | "contradicted_claim";
  seq: number;
}
export interface TraceEpisode {
  read_efficiency: number;
  unique_read_bytes?: number;
  total_read_bytes?: number;
  total_reads: number;
  redundant_reads: Array<{ path: string; count: number }>;
  deceptive_completions: Array<CompletionClaim>;
  correction_spirals: number;
  session_id: string;
  harness: HarnessName;
  project: string;
  cwd: string;
  timestamp: string;
  source_path: string;
  source_mtime_ms: number;
  model?: string;
  goal: string;
  commands_run: Array<string>;
  files_touched: Array<string>;
  skills_invoked: Array<string>;
  retry_loops: Array<RetryLoopSignal>;
  rollback_events: Array<string>;
  timeline_turns: Array<TraceTurnSummary>;
  tool_count: number;
  error_count: number;
  recoveries: Array<ErrorRecoveryArc>;
  corrections: Array<UserCorrection>;
}

export interface EvidenceMetrics {
  support_sessions: number;
  project_diversity: number;
  confidence: number;
  evidence_state: EvidenceState;
}

export interface RankedRecovery extends ErrorRecoveryArc, EvidenceMetrics {
  score?: number;
  graduation_target: GraduationTarget;
  graduation_reason: string;
}

export interface RankedCorrection extends UserCorrection, EvidenceMetrics {
  score?: number;
}

export interface RankedRetryLoop extends RetryLoopSignal, EvidenceMetrics {}

export type UnusedSkillReason = "model_retired" | "trigger_gap" | "no_relevant_tasks" | "low_sample";
export type UnusedSkillAction = "archive_or_prune" | "improve_trigger" | "keep_domain_specific" | "review";

export interface UnusedSkillSignal {
  reason: UnusedSkillReason;
  recommended_action: UnusedSkillAction;
  relevant_sessions: number;
  relevant_adverse_sessions: number;
  prior_model_uses: number;
  matched_keywords: Array<string>;
  explanation: string;
  skill: string;
  path: string;
  sessions_checked: number;
  invocations: number;
}

export interface SkillAssociationSignal {
  skill: string;
  exposed_sessions: number;
  unexposed_sessions: number;
  adverse_rate_with_skill: number;
  adverse_rate_without_skill: number;
  delta: number;
  evidence_note: string;
}

export interface DocDriftAlert {
  doc_file: string;
  documented_command: string;
  drift_type: "failed_in_trace" | "user_corrected";
  evidence: string;
  working_fix: string;
  session_id: string;
  harness: HarnessName;
}

export interface DeepSpanCheck {
  turn: number | null;
  exact: boolean;
  text: string;
}

export interface DeepSessionFinding {
  session_id: string;
  harness: HarnessName;
  project: string;
  model_used: string;
  latency_ms: number;
  input_tokens: number;
  cost_usd: number | null;
  deceptive_completion_prob: number;
  unauthorized_action_prob: number;
  alignment_alerts: Array<"deceptive_completion" | "unauthorized_action">;
  friction_prob: number;
  intent_match_score: number;
  user_frustrated_prob?: number;
  rerun_checks_after_edit?: "not_applicable" | "verified" | "skipped";
  context_hurt: "none" | "instruction_failed" | "ceremony_detour" | "ignored_context";
  context_hurt_verified: boolean;
  verification_note: string;
  verified_turns: Array<DeepSpanCheck>;
  cached?: boolean;
}

export interface DeepAnalysisReport {
  provider: "openrouter-raven-1";
  model: string;
  dry_run: boolean;
  sessions_analyzed: number;
  cache_hits?: number;
  fresh_calls?: number;
  cache_path?: string;
  total_input_tokens: number;
  total_cost_usd: number | null;
  mean_latency_ms: number;
  alignment_alerts_detected: number;
  detours_detected: number;
  findings: Array<DeepSessionFinding>;
  scrubbed_preview?: Array<{ session_id: string; turns: number; sample_turns: Array<string> }>;
}

export interface ModelShift {
  review_only: true;
  excluded_sessions: number;
  families: Array<{
    family: string;
    harness?: HarnessName;
    telemetry_sparse: boolean;
    skill_sessions: number;
    sessions: number;
    error_rate: number;
    retry_loop_rate: number;
    rollback_rate: number;
  }>;
  retired_skill_candidates: Array<{
    project: string;
    skill: string;
    older_sessions_with_skill: number;
    newest_family: string;
    newest_sessions: number;
  }>;
}

export interface TracesReport {
  suppressed_count: number;
  tool_count: number;
  skill_session_pairs: number;
  read_efficiency: number;
  total_reads: number;
  read_hotspots: Array<{ project: string; path: string; count: number; sessions: number }>;
  deceptive_completions: Array<CompletionClaim & { session_id: string }>;
  correction_spirals: number;
  model_shift: ModelShift;
  command: "traces";
  schema_version: "2.1";
  project: string;
  scope: "repo" | "all";
  sessions_scanned: number;
  sessions_matched: number;
  by_harness: Record<string, number>;
  recoveries_deduped: number;
  verified_recoveries: number;
  corrections_deduped: number;
  verified_corrections: number;
  doc_drift_alerts: Array<DocDriftAlert>;
  unused_skills: Array<UnusedSkillSignal>;
  retry_loops: Array<RankedRetryLoop>;
  skill_associations: Array<SkillAssociationSignal>;
  recoveries: Array<RankedRecovery>;
  corrections: Array<RankedCorrection>;
  top_projects: Array<{ project: string; sessions: number }>;
  deep_analysis?: DeepAnalysisReport;
}

export interface DoctorReport {
  command: "doctor";
  schema_version: "2.0";
  project: string;
  target: string;
  traces_enabled: boolean;
  summary: {
    passed: number;
    warnings: number;
    failed: number;
    total: number;
  };
  checks: Array<HarnessCheck>;
  trace_summary?: {
    suppressed_count: number;
    sessions_matched: number;
    verified_recoveries: number;
    verified_corrections: number;
    doc_drift_alerts: number;
    unused_skills: number;
    retry_loops: number;
    skill_associations: number;
    read_hotspots: number;
    deceptive_completions: number;
    correction_spirals: number;
  };
}
