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

export type HarnessName = "claude-code" | "codex";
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

export interface TraceEpisode {
  session_id: string;
  harness: HarnessName;
  project: string;
  cwd: string;
  timestamp: string;
  source_path: string;
  source_mtime_ms: number;
  goal: string;
  commands_run: string[];
  files_touched: string[];
  tool_count: number;
  error_count: number;
  recoveries: ErrorRecoveryArc[];
  corrections: UserCorrection[];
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

export interface DocDriftAlert {
  doc_file: string;
  documented_command: string;
  drift_type: "failed_in_trace" | "user_corrected";
  evidence: string;
  working_fix: string;
  session_id: string;
  harness: HarnessName;
}

export interface TracesReport {
  command: "traces";
  schema_version: "2.0";
  project: string;
  scope: "repo" | "all";
  sessions_scanned: number;
  sessions_matched: number;
  by_harness: Record<string, number>;
  recoveries_deduped: number;
  verified_recoveries: number;
  corrections_deduped: number;
  verified_corrections: number;
  doc_drift_alerts: DocDriftAlert[];
  recoveries: RankedRecovery[];
  corrections: RankedCorrection[];
  top_projects: Array<{ project: string; sessions: number }>;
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
  checks: HarnessCheck[];
  trace_summary?: {
    sessions_matched: number;
    verified_recoveries: number;
    verified_corrections: number;
    doc_drift_alerts: number;
  };
}
