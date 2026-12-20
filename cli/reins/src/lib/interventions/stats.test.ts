import { describe, expect, test } from "bun:test";
import {
  analyzeInterventionConfounding,
  evaluateAdherenceStatistics,
  fisherExactTwoSided,
  rateDifferenceInterval,
  twoProportionZTest,
  wilsonInterval,
} from "./stats";
import {
  activateIntervention,
  proposeIntervention,
  recordInterventionMeasurement,
  retireIntervention,
  rollbackIntervention,
} from "./store";
import type { InterventionProposal } from "./store";

describe("95% score intervals", () => {
  test("Wilson covers empty, boundary and balanced samples", () => {
    expect(wilsonInterval(0, 0)).toEqual({ rate: 0, lower: 0, upper: 1 });
    const zero = wilsonInterval(0, 10);
    expect(zero).toMatchObject({ rate: 0, lower: 0 });
    expect(zero.upper).toBeCloseTo(0.277532799862889, 13);
    const full = wilsonInterval(10, 10);
    expect(full).toMatchObject({ rate: 1, upper: 1 });
    expect(full.lower).toBeCloseTo(1 - zero.upper, 13);
    const half = wilsonInterval(5, 10);
    expect(half.rate).toBe(0.5);
    expect(half.lower).toBeCloseTo(0.236593090512564, 13);
    expect(half.upper).toBeCloseTo(0.763406909487436, 13);
    expect(wilsonInterval(5, 10, 1).upper).toBeLessThan(half.upper);
  });

  test("Newcombe subtracts baseline from post and reverses endpoints with the samples", () => {
    const change = rateDifferenceInterval(20, 100, 10, 100);
    expect(change.delta).toBe(-0.1);
    expect(change.lower).toBeCloseTo(-0.19947387007807, 13);
    expect(change.upper).toBeCloseTo(-0.000149025118558, 13);
    const reverse = rateDifferenceInterval(10, 100, 20, 100);
    expect(reverse.lower).toBeCloseTo(-change.upper, 13);
    expect(reverse.upper).toBeCloseTo(-change.lower, 13);
    expect(rateDifferenceInterval(0, 0, 0, 0)).toEqual({ delta: 0, lower: -1, upper: 1 });
  });
});

describe("two-sided significance", () => {
  test("Lady Tasting Tea includes the equally unlikely table in the opposite tail", () => {
    expect(fisherExactTwoSided(4, 0, 0, 4).p_value).toBeCloseTo(2 / 70, 14);
    expect(fisherExactTwoSided(3, 1, 1, 3).p_value).toBeCloseTo(34 / 70, 14);
  });

  test("probability ordering on asymmetric tables is invariant to row and column swaps", () => {
    for (const table of [[1, 9, 11, 3], [11, 3, 1, 9], [9, 1, 3, 11], [1, 11, 9, 3]] as const) {
      const [a, b, c, d] = table;
      const result = fisherExactTwoSided(a, b, c, d);
      expect(result.test_used).toBe("fisher_exact");
      expect(result.p_value).toBeCloseTo(0.0027594561852200836, 14);
    }
    expect(fisherExactTwoSided(6, 2, 1, 4).p_value).toBeCloseTo(0.10256410256410256, 14);
    expect(fisherExactTwoSided(0, 0, 0, 0)).toEqual({ test_used: "fisher_exact", p_value: 1 });
  });

  test("sparse 15k samples retain exact tails and the threshold includes margin 2000", () => {
    const sparse = fisherExactTwoSided(1, 14_999, 9, 14_991);
    expect(sparse.test_used).toBe("fisher_exact");
    expect(sparse.p_value).toBeCloseTo(0.021463870606220774, 13);
    expect(fisherExactTwoSided(1000, 14_000, 1000, 14_000)).toEqual({
      test_used: "fisher_exact", p_value: 1,
    });
    expect(fisherExactTwoSided(1000, 14_000, 1001, 13_999).test_used).toBe("two_proportion_z");
    expect(fisherExactTwoSided(0, 15_000, 2000, 13_000).p_value).toBe(0);
  });

  test("dense 15k samples fall back to the signed continuity-corrected z test", () => {
    const result = fisherExactTwoSided(4500, 10_500, 4350, 10_650);
    expect(result.test_used).toBe("two_proportion_z");
    expect(result.p_value).toBeCloseTo(0.05924909352696983, 12);
    const corrected = twoProportionZTest(4500, 15_000, 4350, 15_000);
    expect(corrected.z).toBeCloseTo(-1.8863404364049121, 12);
    expect(corrected.p_value).toBe(result.p_value);
    expect(twoProportionZTest(25, 100, 18, 100).p_value).toBeCloseTo(0.3017353893050644, 12);
    expect(twoProportionZTest(5, 100, 30, 100).p_value).toBeCloseTo(7.957499027053462e-6, 15);
    expect(twoProportionZTest(0, 0, 0, 0)).toEqual({ z: 0, p_value: 1 });
    expect(twoProportionZTest(10, 10, 10, 10)).toEqual({ z: 0, p_value: 1 });
    expect(twoProportionZTest(1, 10, 2, 10)).toEqual({ z: 0, p_value: 1 });
    const extreme = twoProportionZTest(0, 15_000, 15_000, 15_000);
    expect(Number.isFinite(extreme.z)).toBe(true);
    expect(extreme.p_value).toBe(0);
  });
});

describe("adherence statistics", () => {
  const sample = {
    baselineViolations: 200, baselineOpportunities: 1000, postViolations: 200, postOpportunities: 1000,
  };

  test("missing baseline takes priority and empty post data cannot establish a change", () => {
    expect(evaluateAdherenceStatistics({
      baselineViolations: 0, baselineOpportunities: 0, postViolations: 0, postOpportunities: 0,
    })).toMatchObject({ statistical_verdict: "insufficient_baseline", p_value: 1, achieved_power: 0 });
    expect(evaluateAdherenceStatistics({ ...sample, postViolations: 0, postOpportunities: 0 }))
      .toMatchObject({ statistical_verdict: "underpowered", achieved_power: 0, statistically_significant: false });
    expect(evaluateAdherenceStatistics({ ...sample, baselineViolations: 0, postViolations: 0 }))
      .toMatchObject({ underpowered: true, required_post_opportunities: null, minimum_detectable_effect: null });
  });

  test("power for the target effect distinguishes weak evidence from a powered null result", () => {
    const enough = evaluateAdherenceStatistics(sample);
    expect(enough).toMatchObject({ statistical_verdict: "not_significant", underpowered: false,
      statistically_significant: false, required_post_opportunities: 823 });
    expect(enough.achieved_power).toBeCloseTo(0.838749334446, 10);
    expect(enough.minimum_detectable_effect).toBeCloseTo(0.0476336235, 9);
    const short = evaluateAdherenceStatistics({ ...sample, postOpportunities: 822, postViolations: 164 });
    expect(short.statistical_verdict).toBe("underpowered");
    expect(short.achieved_power).toBeLessThan(0.8);
    expect(evaluateAdherenceStatistics({ ...sample, postOpportunities: 823, postViolations: 164 })
      .achieved_power).toBeGreaterThanOrEqual(0.8);
    expect(evaluateAdherenceStatistics({ ...sample, targetPower: 0.9 }).underpowered).toBe(true);
    expect(evaluateAdherenceStatistics({ ...sample, minRelativeReduction: 0.5 })
      .achieved_power).toBeGreaterThan(enough.achieved_power);
    expect(evaluateAdherenceStatistics({ ...sample, baselineViolations: 2, baselineOpportunities: 10 })
      .required_post_opportunities).toBeNull();
  });

  test("significant changes take precedence over low design power and honor custom alpha", () => {
    const tea = { baselineViolations: 4, baselineOpportunities: 4, postViolations: 0, postOpportunities: 4 };
    expect(evaluateAdherenceStatistics(tea)).toMatchObject({
      statistically_significant: true, underpowered: true, statistical_verdict: "significant_improvement",
      test_used: "fisher_exact", baseline: { rate: 1 }, post: { rate: 0 }, rate_difference: { delta: -1 },
    });
    expect(evaluateAdherenceStatistics({ ...tea, alpha: 0.01 }).statistical_verdict).toBe("underpowered");
    expect(evaluateAdherenceStatistics({ ...tea, baselineViolations: 0, postViolations: 4 })
      .statistical_verdict).toBe("significant_regression");
    const large = evaluateAdherenceStatistics({
      baselineViolations: 3000, baselineOpportunities: 15_000, postViolations: 4500, postOpportunities: 15_000,
    });
    expect(large).toMatchObject({ test_used: "two_proportion_z", statistical_verdict: "significant_regression" });
    for (const value of Object.values(large)) {
      if (typeof value === "number") {expect(Number.isFinite(value)).toBe(true);}
    }
  });
});

const at = (day: number) => Date.UTC(2026, 0, day);
const session = (day: number) => ({ session_id: "s" + day, timestamp: new Date(at(day)).toISOString() });
const proposal: InterventionProposal = {
  finding_id: "runner", finding_kind: "recovery", title: "Use the installed runner", scope: "repo",
  target: "hook-or-script", harnesses: [], signature: "missing runner", supporting_sessions: [],
};

function active(id: string, day: number, changes: Partial<InterventionProposal> = {}) {
  return activateIntervention(proposeIntervention({
    ...proposal, finding_id: id, signature: id, ...changes,
  }, at(1)), {}, at(day));
}

describe("clean attribution windows", () => {
  const target = active("runner", 3);
  const other = active("different", 4, { finding_kind: "correction" });

  test("excludes self, proposals and touching windows, and respects target retirement", () => {
    const closed = retireIntervention(target, "Done", at(6));
    const previous = rollbackIntervention(active("previous", 1), "Undo", at(3));
    const proposed = proposeIntervention({ ...proposal, finding_id: "future" }, at(2));
    const result = analyzeInterventionConfounding(closed, [closed, previous, proposed, active("later", 6)],
      [session(2), session(3), session(5), session(6)]);
    expect(result).toMatchObject({
      confounded: false, confounded_by: [], clean_session_ids: ["s3", "s5"], confounded_session_ids: [],
    });
    expect(analyzeInterventionConfounding(proposed, [target], [session(4)]).clean_session_ids).toEqual([]);
  });

  test("different metrics are reported without losing clean sessions", () => {
    expect(analyzeInterventionConfounding(target, [other], [session(4)])).toMatchObject({
      confounded: false, confounded_by: [{ id: other.id, overlap: "same_repo" }],
      clean_session_ids: ["s4"], confounded_session_ids: [],
    });
  });

  test("same kind, finding, or signature independently confound a session", () => {
    for (const competitor of [
      active("runner-check", 4),
      active("runner", 4, { finding_kind: "correction", signature: "other" }),
      active("docs", 4, { finding_kind: "doc-drift", signature: " RUNNER " }),
    ]) {
      const result = analyzeInterventionConfounding(target, [target, competitor], [session(3), session(4)]);
      expect(result).toMatchObject({
        confounded: true, confounded_by: [{ id: competitor.id, overlap: "same_metric" }],
        clean_session_ids: ["s3"], confounded_session_ids: ["s4"],
      });
    }
  });

  test("multiple competitors block a session once and rollback leaves a clean tail", () => {
    const measured = recordInterventionMeasurement(active("first", 2), {
      measured_at: session(5).timestamp, sessions: 1, opportunities: 1, violations: 1, violation_rate: 1,
      delta_rate: 0, verdict: "insufficient_evidence",
    });
    const first = retireIntervention(measured, "Done", at(6));
    const second = rollbackIntervention(active("second", 5), "Undo", at(7));
    const result = analyzeInterventionConfounding(target, [first, second, other],
      [3, 5, 6, 7, 8].map(session));
    expect(result.confounded_by).toHaveLength(3);
    expect(result.confounded_session_ids).toEqual(["s3", "s5", "s6"]);
    expect(result.clean_session_ids).toEqual(["s7", "s8"]);
    expect(result.attribution_note).toContain("2 clean");
  });

  test("clamps malformed counts and ignores empty signatures or zero-session window overlaps", () => {
    const clamped = evaluateAdherenceStatistics({
      baselineViolations: 12, baselineOpportunities: 10, postViolations: -2, postOpportunities: 10,
    });
    expect(clamped.baseline.rate).toBe(1);
    expect(clamped.post.rate).toBe(0);
    expect(Number.isFinite(clamped.p_value)).toBe(true);

    const blankA = { ...active("blank-a", 3, { finding_kind: "recovery" }), signature: "" };
    const blankB = { ...active("blank-b", 4, { finding_kind: "correction" }), signature: "" };
    expect(analyzeInterventionConfounding(blankA, [blankA, blankB], [session(4)]).confounded).toBe(false);

    const briefOverlap = rollbackIntervention(active("brief", 3), "Quick undo", at(4));
    const noSessionOverlap = analyzeInterventionConfounding(target, [target, briefOverlap], [session(5)]);
    expect(noSessionOverlap).toMatchObject({
      confounded: false,
      confounded_by: [{ id: briefOverlap.id, overlap: "same_metric", overlap_sessions: 0 }],
      clean_session_ids: ["s5"],
      confounded_session_ids: [],
    });
  });

  test("respects harness scopes when attributing overlapping interventions", () => {
    const codexTarget = active("codex-rule", 3, { harnesses: ["codex"] });
    const claudeCompetitor = active("claude-rule", 4, { harnesses: ["claude-code"] });
    const disjoint = analyzeInterventionConfounding(
      codexTarget,
      [codexTarget, claudeCompetitor],
      [{ ...session(4), harness: "codex" }],
    );
    expect(disjoint).toMatchObject({
      confounded: false,
      confounded_by: [],
      clean_session_ids: ["s4"],
      confounded_session_ids: [],
    });

    const mixed = analyzeInterventionConfounding(
      target,
      [target, claudeCompetitor],
      [
        { ...session(4), session_id: "s-codex", harness: "codex" },
        { ...session(5), session_id: "s-claude", harness: "claude-code" },
      ],
    );
    expect(mixed).toMatchObject({
      confounded: true,
      confounded_by: [{ id: claudeCompetitor.id, overlap: "same_metric", overlap_sessions: 1 }],
      clean_session_ids: ["s-codex"],
      confounded_session_ids: ["s-claude"],
    });
  });
});
