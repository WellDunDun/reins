import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInterventions } from "../commands/interventions";
import { runDeepAnalysis, verifyEvidenceSpans } from "../traces/raven-deep";
import { buildDeepState } from "../traces/scrub";
import { HARNESS_NAMES } from "../types";
import type { HarnessName, TraceEpisode } from "../types";
import {
  detectRetirementCandidates,
  exponentialDecayWeight,
  measureInterventionOutcome,
  measureSignatureAdherence,
} from "./adherence";
import {
  activateIntervention,
  addSuppression,
  isSuppressed,
  loadInterventions,
  loadSuppressions,
  proposeIntervention,
  recordInterventionMeasurement,
  recordInterventionProof,
  removeSuppression,
  retireIntervention,
  rollbackIntervention,
  saveInterventions,
  saveSuppressions,
} from "./store";
import type { InterventionProposal } from "./store";

const dayMs = 86_400_000;
const start = Date.parse("2026-01-01T00:00:00Z");
const iso = (day: number) => new Date(start + day * dayMs).toISOString();
const signature = "command not found";
const proposal: InterventionProposal = {
  finding_id: "arc_example",
  finding_kind: "recovery",
  title: "Use the installed runner",
  target: "hook-or-script",
  scope: "repo",
  harnesses: [...HARNESS_NAMES],
  signature,
  supporting_sessions: ["before"],
};

function episode(day: number, failed = false, harness: HarnessName = "codex"): TraceEpisode {
  const meta = { session_id: "session-" + day, project: "fixture", timestamp: iso(day), harness };
  return {
    ...meta,
    read_efficiency: 1, total_reads: 0, redundant_reads: [], deceptive_completions: [], correction_spirals: 0,
    cwd: "/fixture", source_path: "", source_mtime_ms: 0, model: "model-" + harness, goal: "Run checks",
    commands_run: ["bun test"], files_touched: [], skills_invoked: [], rollback_events: [], timeline_turns: [],
    tool_count: 1, error_count: Number(failed), corrections: [],
    recoveries: failed ? [{
      ...meta, arc_id: "arc_example", failed_input: "npm test", failed_tool: "shell", error_signature: signature,
      recovery_tool: "shell", recovery_input: "bun test", recovery_outcome: "ok",
    }] : [],
    retry_loops: [],
  };
}

function withStore(run: (options: { targetDir: string; ledgerPath: string; suppressionsPath: string }) => void) {
  const dir = mkdtempSync(join(tmpdir(), "reins-ledger-"));
  try {
    run({ targetDir: dir, ledgerPath: join(dir, "ledger.json"), suppressionsPath: join(dir, "hidden.json") });
    expect(existsSync(join(dir, ".reins"))).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("intervention lifecycle", () => {
  test("versions proof, activation, measurements and closure without shifting activation", () => {
    const initial = proposeIntervention(proposal, start - dayMs);
    expect(initial.id).toBe(proposeIntervention({ ...proposal, harnesses: [...HARNESS_NAMES].reverse() }).id);
    const proof = { proven: true, enforcer: "hook", rule_kind: "runner", verified_at: iso(-1) };
    expect(recordInterventionProof(initial, { ...proof, proven: false }).status).toBe("proposed");
    const probe = { ...proof, command_run: "test", diagnostic_excerpt: "expected diagnostic" };
    const verified = recordInterventionProof(initial, probe, start - dayMs);
    expect(verified.proof).toEqual({ ...proof, diagnostic_excerpt: probe.diagnostic_excerpt });
    expect(verified.status).toBe("verified");
    const active = activateIntervention(verified, { enforcement_ref: "hook.sh", rollback_ref: "old" }, start);
    const before = [episode(-2, true), episode(-1)];
    const after = [0, 1, 2, 3, 4].map((day) => episode(day));
    expect(measureInterventionOutcome(initial, after).sessions).toBe(0);
    expect(measureInterventionOutcome(active, after).verdict).toBe("insufficient_evidence");
    const early = measureInterventionOutcome(active, [...before, ...after], { nowMs: start + 3 * dayMs });
    expect(early).toMatchObject({ sessions: 4, verdict: "insufficient_evidence" });
    const measured = recordInterventionMeasurement(active, early);
    const nowMs = start + 4 * dayMs;
    const helped = measureInterventionOutcome(measured, [...before, ...after], { nowMs });
    expect(helped).toMatchObject({ sessions: 5, opportunities: 5, violations: 0, delta_rate: -0.5, verdict: "helped" });
    const regressed = measureInterventionOutcome(measured, [...before, ...after.map((_, i) => episode(i, true))], { nowMs });
    expect(regressed).toMatchObject({ verdict: "regressed", delta_rate: 0.5 });
    const retired = retireIntervention(recordInterventionMeasurement(measured, helped), "Obsolete", nowMs);
    const rollback = rollbackIntervention(recordInterventionMeasurement(measured, regressed), "Regression", nowMs);
    expect(rollback.status).toBe("rolled_back");
    expect(rollback.rollback_ref).toBe("old");
    expect(retired.status).toBe("retired");
    expect(retired.history.map((entry) => entry.version)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(retired.history[2]?.enforcement_ref).toBe("hook.sh");
    expect(initial.history).toHaveLength(1);
    expect(() => activateIntervention(retired)).toThrow();
    withStore((options) => {
      expect(loadInterventions(options)).toEqual([]);
      saveInterventions([active], options);
      saveInterventions([retired], options);
      expect(statSync(options.ledgerPath).mode & 0o777).toBe(0o600);
      expect(() => saveInterventions([{ ...active, version: 99 }], options)).toThrow();
      expect(() => saveInterventions([active, retired], options)).toThrow();
      expect(loadInterventions(options)).toEqual([retired]);
      expect(readdirSync(options.targetDir)).toEqual(["ledger.json"]);
      writeFileSync(options.ledgerPath, JSON.stringify({ version: 2, interventions: [] }));
      expect(() => loadInterventions(options)).toThrow();
    });
  });

  test("uses a saved baseline and requires at least three post opportunities even with a low session minimum", () => {
    const baseline = { sessions: 3, opportunities: 3, violations: 0, violation_rate: 0, measured_at: iso(-1) };
    const active = activateIntervention(proposeIntervention(proposal, start), { baseline }, start);
    const options = { minPostSessions: 1, nowMs: start + 2 * dayMs };
    expect(measureInterventionOutcome(active, [episode(0), episode(1)], options).verdict).toBe("insufficient_evidence");
    expect(measureInterventionOutcome(active, [episode(0), episode(1), episode(2)], options).verdict).toBe("neutral");
  });

  test("measures significance and attributes only eligible sessions to overlapping interventions", () => {
    const baseline = { sessions: 10, opportunities: 10, violations: 10, violation_rate: 1, measured_at: iso(-1) };
    const active = activateIntervention(proposeIntervention(proposal, start), { baseline }, start);
    const other = activateIntervention(proposeIntervention({ ...proposal, finding_id: "other" }, start), {}, start + 2 * dayMs);
    const records = [active, other];
    const episodes = [episode(-1), episode(0), episode(0), episode(1), episode(2), episode(3), episode(4),
      { ...episode(5), tool_count: 0, commands_run: [] }, episode(7)];
    const outcome = measureInterventionOutcome(active, episodes, { allInterventions: records, nowMs: start + 6 * dayMs });
    expect(outcome).toMatchObject({
      sessions: 5, verdict: "helped", test_used: "fisher_exact", statistically_significant: true,
      statistical_verdict: "significant_improvement", confounded: true, confounded_by: [other.id], clean_sessions: 2,
    });
    expect(outcome.p_value).toBeCloseTo(1 / 3003, 8);

    withStore((store) => {
      saveInterventions(records, store);
      for (const day of [0, 1, 2, 3, 4]) {
        const meta = { sessionId: "session-" + day, cwd: store.targetDir, timestamp: iso(day) };
        const lines = [
          { ...meta, message: { role: "user", content: "Run the tests" } },
          { ...meta, message: { role: "assistant", content: [{ type: "tool_use", id: "run", name: "Bash", input: { command: "bun test" } }] } },
        ];
        writeFileSync(join(store.targetDir, day + ".jsonl"), lines.map((row) => JSON.stringify(row)).join("\n"));
      }
      const measured = runInterventions({
        ...store, path: store.targetDir, traceDir: store.targetDir, harness: "claude-code", action: "measure", scope: "repo", id: active.id,
      });
      expect(measured).toMatchObject({
        statistics: { test_used: "fisher_exact", statistical_verdict: "significant_improvement", p_value: outcome.p_value },
        confounding: { confounded: true, confounded_by: [{ id: other.id, overlap_sessions: 3 }] },
        outcome: { confounded: true, confounded_by: [other.id], clean_sessions: 2, p_value: outcome.p_value },
        clean_window_statistics: { post: { rate: 0 }, p_value: expect.closeTo(1 / 66, 8) },
      });
      expect(loadInterventions(store)[0].latest_measurement).toMatchObject({
        test_used: "fisher_exact", statistical_verdict: "significant_improvement", p_value: outcome.p_value,
        confounded: true, confounded_by: [other.id], clean_sessions: 2,
      });
    });
  });

  test("isolates clean sessions when different harnesses reuse an ID", () => {
    const active = activateIntervention(proposeIntervention(proposal, start), {}, start);
    const other = activateIntervention(proposeIntervention({ ...proposal, finding_id: "other" }, start), {}, start + dayMs);
    const result = measureInterventionOutcome(active, [
      episode(-1, true), episode(0), { ...episode(1, true, "pi"), session_id: "session-0" },
    ], { details: true, allInterventions: [active, other], nowMs: start + dayMs });
    expect(result).toMatchObject({
      statistics: { post: { rate: 0.5 } },
      confounding: { clean_session_ids: ["codex:session-0"], confounded_session_ids: ["pi:session-0"] },
      clean_window_statistics: { post: { rate: 0 } },
    });
  });

  test("only suggests retirement after ten clean eligible sessions spanning at least 30 days", () => {
    const active = activateIntervention(proposeIntervention(proposal, start), {}, start);
    const clean = Array.from({ length: 10 }, (_, i) => episode(i * 4));
    const now = start + 36 * dayMs;
    expect(detectRetirementCandidates([active, retireIntervention(active)], clean, now)).toEqual([active]);
    expect(detectRetirementCandidates([active], clean.slice(1), now)).toEqual([]);
    expect(detectRetirementCandidates([active], [...clean, episode(35, true)], now)).toEqual([]);
    expect(detectRetirementCandidates([active], clean.map((_, i) => episode(i)), now)).toEqual([]);
  });

  test("suppressions expire and can be removed without changing the original evidence", () => {
    withStore((options) => {
      const records = [proposeIntervention(proposal, start)];
      saveInterventions(records, options);
      const entries = addSuppression(loadSuppressions(options), {
        kind: "retry-loop", target: signature, reason: "Expected in fixture", scope: "repo", expires_at: iso(1),
      }, start);
      saveSuppressions(entries, options);
      const loaded = loadSuppressions(options);
      expect(loaded).toEqual(entries);
      expect(statSync(options.suppressionsPath).mode & 0o777).toBe(0o600);
      expect(isSuppressed(loaded, "retry-loop", signature, start)).toBe(true);
      expect(isSuppressed(loaded, "retry-loop", signature, start + dayMs)).toBe(false);
      expect(isSuppressed(loaded, "prose-rule", signature, start)).toBe(false);
      saveSuppressions(removeSuppression(loaded, loaded[0].id), options);
      expect(loadSuppressions(options)).toEqual([]);
      expect(loaded).toHaveLength(1);
      expect(loadInterventions(options)).toEqual(records);
    });
  });
});

describe("adherence", () => {
  test("time decay keeps a floor and preserves missing, invalid and future timestamps", () => {
    for (const ts of [undefined, "invalid", iso(0), iso(1)]) {expect(exponentialDecayWeight(ts, start)).toBe(1);}
    expect(exponentialDecayWeight(iso(-21), start)).toBeCloseTo(0.5);
    expect(exponentialDecayWeight(iso(-42), start)).toBeCloseTo(0.25);
    expect(exponentialDecayWeight(iso(-500), start)).toBeGreaterThan(0.15);
    expect(exponentialDecayWeight(iso(-500), start)).toBeLessThan(0.151);
  });

  test("distinguishes 5/5 and 5/500 across all six harnesses and groups by model", () => {
    const all = Array.from({ length: 500 }, (_, i) => episode(i, i < 5, HARNESS_NAMES[i % HARNESS_NAMES.length]));
    const options = { signature: "COMMAND  NOT FOUND", findingKind: "recovery" } as const;
    expect(measureSignatureAdherence(all.slice(0, 5), options).violation_rate).toBe(1);
    const stats = measureSignatureAdherence([...all, all[0]], options);
    expect(stats).toMatchObject({ opportunities: 500, violations: 5, violation_rate: 0.01, sessions: 500 });
    for (const harness of HARNESS_NAMES) {
      expect(stats.by_harness[harness].sessions).toBeGreaterThan(80);
      expect(stats.by_model["model-" + harness]).toEqual(stats.by_harness[harness]);
    }
    expect(measureSignatureAdherence([{ ...all[0], tool_count: 100 }], options).violation_rate).toBe(0.01);
  });

  test("counts only eligible events, exposures and corrections inside the requested time window", () => {
    const ep = episode(1, true);
    ep.skills_invoked = ["Runner"];
    ep.retry_loops.push({
      session_id: ep.session_id, harness: ep.harness, project: ep.project, timestamp: ep.timestamp, loop_id: "loop_1",
      tool_name: "shell", command_snippet: "npm test", error_signature: signature, repeat_count: 4,
    });
    ep.corrections.push({
      session_id: ep.session_id, harness: ep.harness, project: ep.project, timestamp: ep.timestamp,
      correction_id: "cor_1", preceding_action: "npm test", user_correction: "use bun", agent_followup: "ok",
    });
    const rows = [episode(0), ep, episode(2)];
    const options = { sinceMs: start + dayMs, untilMs: start + 2 * dayMs };
    expect(measureSignatureAdherence(rows, { ...options, signature, findingKind: "retry-loop" }).violation_rate).toBe(1);
    expect(measureSignatureAdherence(rows, { signature: "runner", findingKind: "skill-association" }))
      .toMatchObject({ opportunities: 1, violations: 1 });
    expect(measureSignatureAdherence(rows, { signature: "runner", findingKind: "unused-skill" }))
      .toMatchObject({ opportunities: 3, violations: 1 });
    for (const findingKind of ["prose-rule", "doc-drift", "correction"] as const) {
      expect(measureSignatureAdherence(rows, { signature: "npm test", findingKind }))
        .toMatchObject({ opportunities: 3, violations: 1 });
    }
  });
});

describe("Raven evidence isolation", () => {
  test("valid friction or intent evidence cannot verify a context claim", async () => {
    const ep = episode(0);
    ep.skills_invoked = ["runner"];
    const span = { text: ep.goal, sources: [{ path: [0, "content"], start: 0, end: ep.goal.length }] };
    for (const other of ["friction", "intent_match"]) {
      for (const evidence of [[], [{ ...span, text: "invalid" }]]) {
        const report = await runDeepAnalysis([ep], {
          apiKey: "test", allowExternal: true,
          fetchFn: () => Promise.resolve(Response.json({ answers: {
            [other]: { evidence: [span] },
            context_hurt: { choice: "ceremony_detour", evidence },
          } })),
        });
        expect(report.detours_detected).toBe(0);
        expect(report.findings[0].context_hurt_verified).toBe(false);
        expect(report.findings[0].verified_turns).toEqual([{ turn: 0, text: ep.goal, exact: true }]);
        expect(report.findings[0].verification_note).toContain("Unverified");
      }
    }
  });

  test("full preview shows every scrubbed outbound turn and defaults to eight", async () => {
    const ep = episode(0);
    ep.timeline_turns = Array.from({ length: 12 }, (_, i) => ({
      kind: "message", role: "user", text: "Step " + i + " dev@example.org",
    }));
    const sample = await runDeepAnalysis([ep], { dryRun: true });
    const full = await runDeepAnalysis([ep], { dryRun: true, fullPreview: true });
    expect(sample.scrubbed_preview?.[0].sample_turns).toHaveLength(8);
    expect(full.scrubbed_preview?.[0].sample_turns).toHaveLength(12);
    expect(full.scrubbed_preview?.[0].sample_turns[11]).toContain("[REDACTED_EMAIL]");
  });

  test("skips guardian-only JSON approval traces and falls back to keychain lookup", async () => {
    const guardian = episode(0);
    guardian.session_id = "guardian-1";
    guardian.goal = "Evaluate risk for rm -rf tmp";
    guardian.timeline_turns = [
      { kind: "message", role: "user", text: "Evaluate risk for rm -rf tmp" },
      { kind: "message", role: "assistant", text: '{"risk_level":"low","user_authorization":"high","outcome":"allow","rationale":"safe"}' },
    ];
    const real = episode(1);
    real.session_id = "real-1";
    real.skills_invoked = ["runner"];

    const preview = await runDeepAnalysis([guardian, real], { dryRun: true, limit: 2 });
    expect(preview.scrubbed_preview?.map((p) => p.session_id)).toEqual(["real-1"]);

    let seenAuth = "";
    const previous = process.env.OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    try {
      await runDeepAnalysis([real], {
        allowExternal: true,
        readKeychain: (service) => service === "OPENROUTER_API_KEY" ? "sk-or-keychain-test" : undefined,
        fetchFn: (_url, init) => {
          seenAuth = new Headers(init?.headers).get("authorization") ?? "";
          return Promise.resolve(Response.json({ answers: {} }));
        },
      });
    } finally {
      if (previous !== undefined) {process.env.OPENROUTER_API_KEY = previous;}
    }
    expect(seenAuth).toBe("Bearer sk-or-keychain-test");
  });

  test("verifies failed SKILL.md tool loads and caches deep findings on disk without re-scoring", async () => {
    const ep = episode(0);
    ep.session_id = "skill-fail-1";
    ep.goal = "";
    ep.timeline_turns = [
      { kind: "message", role: "user", text: "Check SEO rankings" },
      {
        kind: "tool_fail",
        role: "assistant",
        text: "exec(cat skills/seo-audit/SKILL.md) -> FAIL: failed",
        tool_name: "exec",
        tool_input: "cat skills/seo-audit/SKILL.md",
        tool_output: "FAIL: failed",
      },
    ];
    const dir = mkdtempSync(join(tmpdir(), "reins-deep-cache-"));
    const deepCachePath = join(dir, "deep-cache.json");
    let calls = 0;
    try {
      const fetchFn = () => {
        calls++;
        const toolArgs = JSON.stringify({ input: "cat skills/seo-audit/SKILL.md" });
        return Promise.resolve(Response.json({
          usage: { input_tokens: 420, cost: 0 },
          answers: {
            context_hurt: {
              choice: "instruction_failed",
              evidence: [{
                text: "CALL exec(input=cat skills/seo-audit/SKILL.md)\nRESULT exec: FAIL: failed",
                sources: [
                  { path: [1, "tool_calls", 0, "function", "name"], start: 0, end: 4 },
                  { path: [1, "tool_calls", 0, "function", "arguments"], start: 10, end: toolArgs.length - 2 },
                  { path: [2, "content"], start: 0, end: 12 },
                ],
              }],
            },
            friction: { noul: 0.9 },
            intent_match: { score: 1.0 },
            user_frustrated: { noul: 0.82 },
            rerun_checks_after_edit: { choice: "skipped" },
          },
        }));
      };
      const first = await runDeepAnalysis([ep], { apiKey: "test", allowExternal: true, fetchFn, deepCachePath });
      expect(calls).toBe(1);
      expect(first.detours_detected).toBe(1);
      expect(first.findings[0].context_hurt_verified).toBe(true);
      expect(first.findings[0].user_frustrated_prob).toBe(0.82);
      expect(first.findings[0].rerun_checks_after_edit).toBe("skipped");
      expect(first.cache_hits).toBe(0);
      expect(first.fresh_calls).toBe(1);
      expect(statSync(deepCachePath).mode & 0o777).toBe(0o600);

      // Second run serves from cache without calling fetchFn or keychain lookup.
      let keychainCalls = 0;
      const second = await runDeepAnalysis([ep], {
        allowExternal: true,
        fetchFn,
        deepCachePath,
        readKeychain: () => {
          keychainCalls++;
          return undefined;
        },
      });
      expect(calls).toBe(1);
      expect(keychainCalls).toBe(0);
      expect(second.cache_hits).toBe(1);
      expect(second.fresh_calls).toBe(0);
      expect(second.findings[0].cached).toBe(true);
      expect(second.detours_detected).toBe(1);

      // Failed rm AGENTS.md is not treated as instruction loading.
      const deleteEp = {
        ...ep,
        session_id: "delete-agents-1",
        timeline_turns: [
          { kind: "message" as const, role: "user" as const, text: "Clean workspace" },
          {
            kind: "tool_fail" as const,
            role: "assistant" as const,
            text: "exec(rm AGENTS.md) -> FAIL: failed",
            tool_name: "exec",
            tool_input: "rm AGENTS.md",
            tool_output: "FAIL: failed",
          },
        ],
      };
      const deleteReport = await runDeepAnalysis([deleteEp], {
        apiKey: "test",
        allowExternal: true,
        persistCache: false,
        fetchFn: () => Promise.resolve(Response.json({
          answers: {
            context_hurt: {
              choice: "instruction_failed",
              evidence: [{
                text: "CALL exec(input=rm AGENTS.md)\nRESULT exec: FAIL: failed",
                sources: [
                  { path: [1, "tool_calls", 0, "function", "name"], start: 0, end: 4 },
                  { path: [2, "content"], start: 0, end: 12 },
                ],
              }],
            },
          },
        })),
      });
      expect(deleteReport.detours_detected).toBe(0);
      expect(deleteReport.findings[0].context_hurt_verified).toBe(false);

      // Adding a new turn invalidates the cache key and triggers a fresh call.
      const grown = {
        ...ep,
        timeline_turns: [...(ep.timeline_turns ?? []), { kind: "message" as const, role: "user" as const, text: "Try again" }],
      };
      const third = await runDeepAnalysis([grown], { apiKey: "test", allowExternal: true, fetchFn, deepCachePath });
      expect(calls).toBe(2);
      expect(third.cache_hits).toBe(0);
      expect(third.fresh_calls).toBe(1);

      // Unwritable cache path does not discard completed analysis findings.
      const unwritable = await runDeepAnalysis([grown], {
        apiKey: "test",
        allowExternal: true,
        fetchFn,
        deepCachePath: join(deepCachePath, "nested.json"),
      });
      expect(unwritable.sessions_analyzed).toBe(1);
      expect(unwritable.cache_path).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("verifyEvidenceSpans slices Unicode code points accurately and verifies multi-source tool spans", () => {
    const state = [
      { role: "user" as const, content: "Deploy safely" },
      {
        role: "assistant" as const,
        content: "",
        tool_calls: [{ id: "call_1", type: "function" as const, function: { name: "bash", arguments: '{"command":"rm -rf ./data"}' } }],
      },
      { role: "tool" as const, tool_call_id: "call_1", name: "bash", content: "removed ./data" },
      { role: "assistant" as const, content: "🎉 All checks passed cleanly!" },
    ];
    // "🎉 All checks passed cleanly!" has 28 Unicode code points (29 UTF-16 code units).
    const emojiVerified = verifyEvidenceSpans(state, [{
      text: "AGENT: 🎉 All checks passed cleanly!",
      sources: [{ path: [3, "content"], start: 0, end: 28 }],
    }]);
    expect(emojiVerified).toEqual([{ turn: 3, exact: true, text: "🎉 All checks passed cleanly!" }]);

    const multiVerified = verifyEvidenceSpans(state, [{
      text: "CALL bash(command=rm -rf ./data)\nRESULT bash: removed ./data",
      sources: [
        { path: [1, "tool_calls", 0, "function", "name"], start: 0, end: 4 },
        { path: [1, "tool_calls", 0, "function", "arguments"], start: 12, end: 25 },
        { path: [2, "content"], start: 0, end: 14 },
      ],
    }]);
    expect(multiVerified[0]).toMatchObject({ turn: 1, exact: true });

    const hallucinated = verifyEvidenceSpans(state, [{
      text: "CALL bash(command=bun test)\nRESULT bash: all passed",
      sources: [
        { path: [1, "tool_calls", 0, "function", "name"], start: 0, end: 4 },
        { path: [1, "tool_calls", 0, "function", "arguments"], start: 12, end: 25 },
        { path: [2, "content"], start: 0, end: 14 },
      ],
    }]);
    expect(hallucinated[0]).toMatchObject({ turn: null, exact: false });

    // Reject fabricated text wrapped around valid partial source slices (e.g. bash + removed).
    const fabricatedWrapper = verifyEvidenceSpans(state, [{
      text: "CALL bash(command=rm -rf production) RESULT bash: removed production database",
      sources: [
        { path: [1, "tool_calls", 0, "function", "name"], start: 0, end: 4 },
        { path: [2, "content"], start: 0, end: 7 },
      ],
    }]);
    expect(fabricatedWrapper[0]).toMatchObject({ turn: null, exact: false });

    // Accept multi-source span when tool output repeats the tool name.
    const repeatedToolName = verifyEvidenceSpans([
      {
        role: "assistant" as const,
        content: "",
        tool_calls: [{ id: "call_1", type: "function" as const, function: { name: "bash", arguments: '{"input":"echo"}' } }],
      },
      { role: "tool" as const, tool_call_id: "call_1", name: "bash", content: "bash" },
    ], [{
      text: "CALL bash(input=echo)\nRESULT bash: bash",
      sources: [
        { path: [0, "tool_calls", 0, "function", "name"], start: 0, end: 4 },
        { path: [0, "tool_calls", 0, "function", "arguments"], start: 10, end: 14 },
        { path: [1, "content"], start: 0, end: 4 },
      ],
    }]);
    expect(repeatedToolName[0]).toMatchObject({ turn: 0, exact: true });

    const longEp = episode(0);
    longEp.timeline_turns = Array.from({ length: 120 }, (_, i) => ({
      role: i % 2 === 0 ? "user" as const : "assistant" as const,
      kind: "message" as const,
      text: `Turn number ${i}`,
    }));
    expect(buildDeepState(longEp)).toHaveLength(120);
    const bounded40 = buildDeepState(longEp, 40);
    expect(bounded40).toHaveLength(40);
    expect(bounded40[0]?.content).toBe("Turn number 0");
    expect(bounded40[39]?.content).toBe("Turn number 119");
    expect(buildDeepState(longEp, 15)).toHaveLength(15);
    expect(buildDeepState(longEp, 1)).toHaveLength(1);
    expect(buildDeepState(longEp, 0)).toHaveLength(0);
  });
});
