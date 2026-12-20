import type { TraceEpisode } from "../types";
import type { InterventionRecord } from "./store";

const Z_95 = 1.959963984540054;
const MAX_EXACT_MARGIN = 2000;

function probability(value: number): number {
  return Math.max(0, Math.min(1, value));
}

export function wilsonInterval(successes: number, trials: number, z = Z_95) {
  if (trials === 0) {return { rate: 0, lower: 0, upper: 1 };}
  const rate = probability(successes / trials);
  const adjustment = z ** 2 / trials;
  const center = rate + adjustment / 2;
  const radius = z * Math.sqrt((rate * (1 - rate) + adjustment / 4) / trials);
  return {
    rate,
    lower: rate === 0 ? 0 : probability((center - radius) / (1 + adjustment)),
    upper: rate === 1 ? 1 : probability((center + radius) / (1 + adjustment)),
  };
}

// Newcombe's independent-samples method 10, oriented post minus baseline.
export function rateDifferenceInterval(
  baseViolations: number, baseOpps: number, postViolations: number, postOpps: number,
) {
  const base = wilsonInterval(baseViolations, baseOpps);
  const post = wilsonInterval(postViolations, postOpps);
  const delta = post.rate - base.rate;
  return {
    delta,
    lower: Math.max(-1, delta - Math.hypot(post.rate - post.lower, base.upper - base.rate)),
    upper: Math.min(1, delta + Math.hypot(post.upper - post.rate, base.rate - base.lower)),
  };
}

// Standard normal survival function, equivalently erfc(x / sqrt(2)) / 2.
// Near zero integrate the density by Taylor series. In the tails evaluate
// Laplace's continued fraction for the Mills ratio to avoid subtracting from 1.
function normalTail(x: number): number {
  if (x < 0) {return 1 - normalTail(-x);}
  if (x < 1.5) {
    let term = x;
    let integral = x;
    for (let k = 1; k <= 20; k++) {
      term *= -x * x / (2 * k);
      integral += term / (2 * k + 1);
    }
    return 0.5 - integral / Math.sqrt(2 * Math.PI);
  }
  let fraction = 0;
  for (let k = 160; k > 0; k--) {
    fraction = k / (x + fraction);
  }
  return Math.exp(-x * x / 2) / (Math.sqrt(2 * Math.PI) * (x + fraction));
}

export function twoProportionZTest(
  baseViolations: number, baseOpps: number, postViolations: number, postOpps: number,
) {
  const pooled = (baseViolations + postViolations) / (baseOpps + postOpps);
  if (!baseOpps || !postOpps || pooled === 0 || pooled === 1) {return { z: 0, p_value: 1 };}
  const delta = postViolations / postOpps - baseViolations / baseOpps;
  const inverseSize = 1 / baseOpps + 1 / postOpps;
  const corrected = Math.abs(delta) - inverseSize / 2;
  if (corrected <= 0) {return { z: 0, p_value: 1 };}
  const z = Math.sign(delta) * corrected / Math.sqrt(pooled * (1 - pooled) * inverseSize);
  return { z, p_value: 2 * normalTail(Math.abs(z)) };
}

interface SignificanceTest {
  p_value: number;
  test_used: "fisher_exact" | "two_proportion_z";
}

export function fisherExactTwoSided(a: number, b: number, c: number, d: number): SignificanceTest {
  const row = a + b;
  const column = a + c;
  const total = row + c + d;
  const low = Math.max(0, row - (b + d));
  const high = Math.min(row, column);
  // Support width equals the smallest margin, even for very sparse, large tables.
  if (high - low > MAX_EXACT_MARGIN) {
    const { p_value } = twoProportionZTest(a, row, c, c + d);
    return { p_value, test_used: "two_proportion_z" };
  }

  // Normalize at the hypergeometric mode. Cancel adjacent log-factorials
  // using log(n!) - log((n-1)!) = log(n), avoiding large log-gamma differences.
  const mode = Math.min(high, Math.max(low, Math.floor((row + 1) * (column + 1) / (total + 2))));
  const weights = new Float64Array(high - low + 1);
  function logRatio(x: number): number {
    return Math.log(((row - x + 1) * (column - x + 1)) / (x * (total - row - column + x)));
  }
  for (let x = mode; x > low; x--) {
    weights[x - low - 1] = weights[x - low] - logRatio(x);
  }
  for (let x = mode + 1; x <= high; x++) {
    weights[x - low] = weights[x - low - 1] + logRatio(x);
  }
  const threshold = weights[a - low] + Math.log1p(1e-12);
  let mass = 0;
  let twoSided = 0;
  for (const logWeight of weights) {
    const weight = Math.exp(logWeight);
    mass += weight;
    if (logWeight <= threshold) {twoSided += weight;}
  }
  return { p_value: twoSided / mass, test_used: "fisher_exact" };
}

export interface AdherenceStatisticsInput {
  baselineViolations: number;
  baselineOpportunities: number;
  postViolations: number;
  postOpportunities: number;
  alpha?: number;
  minRelativeReduction?: number;
  targetPower?: number;
}

export type StatisticalVerdict = "insufficient_baseline" | "underpowered" | "significant_improvement" |
  "significant_regression" | "not_significant";

// Invert a monotonic probability on the nonnegative normal scale.
function solveIncreasing(reached: (value: number) => boolean): number {
  let low = 0;
  let high = 1;
  while (high < 128 && !reached(high)) {high *= 2;}
  for (let i = 0; i < 55; i++) {
    const mid = (low + high) / 2;
    if (reached(mid)) {high = mid;} else {low = mid;}
  }
  return high;
}

// Approximate design power for the requested reduction via Cohen's h. Hold
// the observed baseline size fixed. Null denotes an unattainable target.
function powerAnalysis(rate: number, input: AdherenceStatisticsInput) {
  const { baselineOpportunities: base, postOpportunities: post,
    alpha = 0.05, minRelativeReduction = 0.25, targetPower = 0.8 } = input;
  const critical = alpha === 0.05 ? Z_95 : solveIncreasing((x) => 2 * normalTail(x) <= alpha);
  const power = (shift: number) => normalTail(critical - shift) + normalTail(critical + shift);
  const requiredShift = solveIncreasing((shift) => power(shift) >= targetPower);
  const angle = Math.asin(Math.sqrt(rate));
  const effect = 2 * (angle - Math.asin(Math.sqrt(rate * (1 - minRelativeReduction))));
  const precision = base && post ? 1 / Math.sqrt(1 / base + 1 / post) : 0;
  const achieved = precision && effect ? power(effect * precision) : 0;
  // Solve h / sqrt(1/base + 1/post) >= requiredShift for post and h.
  const inversePost = base ? (effect / requiredShift) ** 2 - 1 / base : 0;
  const required = inversePost > 0 ? Math.ceil(1 / inversePost) : null;
  const detectable = precision && 2 * angle * precision >= requiredShift
    ? rate - Math.sin(angle - requiredShift / (2 * precision)) ** 2 : null;
  return {
    achieved_power: achieved,
    required_post_opportunities: required,
    minimum_detectable_effect: detectable,
    underpowered: achieved < targetPower,
  };
}

export function evaluateAdherenceStatistics(input: AdherenceStatisticsInput) {
  const base = Math.max(0, Math.round(input.baselineOpportunities));
  const post = Math.max(0, Math.round(input.postOpportunities));
  const a = Math.max(0, Math.min(base, Math.round(input.baselineViolations)));
  const c = Math.max(0, Math.min(post, Math.round(input.postViolations)));
  const alpha = input.alpha ?? 0.05;
  const baseline = wilsonInterval(a, base);
  const difference = rateDifferenceInterval(a, base, c, post);
  const test = fisherExactTwoSided(a, base - a, c, post - c);
  const significant = test.p_value < alpha;
  const power = powerAnalysis(baseline.rate, {
    ...input,
    baselineViolations: a,
    baselineOpportunities: base,
    postViolations: c,
    postOpportunities: post,
  });
  let verdict: StatisticalVerdict = "not_significant";
  if (!base) {verdict = "insufficient_baseline";}
  else if (!post || (!significant && power.underpowered)) {verdict = "underpowered";}
  else if (significant && difference.delta < 0) {verdict = "significant_improvement";}
  else if (significant && difference.delta > 0) {verdict = "significant_regression";}
  return {
    baseline,
    post: wilsonInterval(c, post),
    rate_difference: difference,
    ...test,
    statistically_significant: significant,
    ...power,
    statistical_verdict: verdict,
  };
}

export type AdherenceStatistics = ReturnType<typeof evaluateAdherenceStatistics>;

export interface ConfoundingIntervention {
  id: string;
  overlap: "same_metric" | "same_repo";
  overlap_sessions: number;
}

export interface InterventionConfounding {
  confounded: boolean;
  confounded_by: ReadonlyArray<ConfoundingIntervention>;
  clean_session_ids: ReadonlyArray<string>;
  confounded_session_ids: ReadonlyArray<string>;
  attribution_note: string;
}

// Ledger records store lifecycle dates in history and identify rules by finding.
// Also accept explicit lifecycle and metric fields when supplied by a caller.
type AttributionRecord = InterventionRecord & {
  activated_at?: string;
  rolled_back_at?: string;
  retired_at?: string;
  kind?: string;
  rule_id?: string;
};

function activeWindow(record: AttributionRecord) {
  const activationIndex = record.history.findIndex((entry) => entry.status === "active");
  const activation = record.activated_at ?? (activationIndex >= 0 ? record.history[activationIndex]?.timestamp : undefined);
  if (!activation) {return undefined;}
  const closure = record.rolled_back_at ?? record.retired_at ??
    record.history.slice(activationIndex >= 0 ? activationIndex + 1 : 0)
      .find((entry) => entry.status === "rolled_back" || entry.status === "retired")?.timestamp;
  const start = Date.parse(activation);
  const end = closure ? Date.parse(closure) : Infinity;
  return start < end ? { start, end } : undefined;
}

function sameMetric(a: AttributionRecord, b: AttributionRecord): boolean {
  const kindA = a.kind ?? a.finding_kind;
  const kindB = b.kind ?? b.finding_kind;
  const ruleA = a.rule_id ?? a.finding_id;
  const ruleB = b.rule_id ?? b.finding_id;
  const sigA = a.signature.trim();
  const sigB = b.signature.trim();
  return Boolean((kindA && kindA === kindB) || (ruleA && ruleA === ruleB) || (sigA && sigA === sigB));
}

function harnessesOverlap(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  if (!a.length || !b.length) {return true;}
  return a.some((harness) => b.includes(harness));
}

function coversSession(
  record: AttributionRecord,
  target: AttributionRecord,
  sessionHarness: TraceEpisode["harness"] | undefined,
): boolean {
  if (!record.harnesses.length) {return true;}
  if (sessionHarness !== undefined) {return record.harnesses.includes(sessionHarness);}
  return harnessesOverlap(record.harnesses, target.harnesses);
}

// One ledger represents one repo. Only same-metric overlaps covering the same harness exclude sessions.
export function analyzeInterventionConfounding(
  target: AttributionRecord,
  allRecords: ReadonlyArray<AttributionRecord>,
  postSessionTimestamps: ReadonlyArray<Pick<TraceEpisode, "session_id" | "timestamp"> & { harness?: TraceEpisode["harness"] }>,
): InterventionConfounding {
  const window = activeWindow(target);
  const overlaps: Array<ConfoundingIntervention> = [];
  const competing: Array<{ start: number; end: number; record: AttributionRecord }> = [];
  const clean: Array<string> = [];
  const confounded: Array<string> = [];
  if (window) {
    const eligibleSessions: Array<{ id: string; time: number; harness?: TraceEpisode["harness"] }> = [];
    for (const session of postSessionTimestamps) {
      const time = Date.parse(session.timestamp);
      if (time >= window.start && time < window.end &&
        (!target.harnesses.length || !session.harness || target.harnesses.includes(session.harness))) {
        eligibleSessions.push({ id: session.session_id, time, harness: session.harness });
      }
    }
    for (const record of allRecords) {
      if (record.id === target.id) {continue;}
      const other = activeWindow(record);
      if (!other || other.end <= window.start || other.start >= window.end) {continue;}
      if (!harnessesOverlap(target.harnesses, record.harnesses)) {continue;}
      const matches = sameMetric(target, record);
      const overlapSessions = eligibleSessions.filter(
        (session) => session.time >= other.start && session.time < other.end && coversSession(record, target, session.harness),
      ).length;
      overlaps.push({
        id: record.id,
        overlap: matches ? "same_metric" : "same_repo",
        overlap_sessions: overlapSessions,
      });
      if (matches) {competing.push({ ...other, record });}
    }
    for (const session of eligibleSessions) {
      const blocked = competing.some(({ start, end, record }) =>
        session.time >= start && session.time < end && coversSession(record, target, session.harness));
      if (blocked) {confounded.push(session.id);} else {clean.push(session.id);}
    }
  }
  const hasConfoundedSessions = confounded.length > 0;
  let note = "No other intervention overlaps the active window.";
  if (!window) {note = "No active window for attribution.";}
  else if (hasConfoundedSessions) {
    note = `Same-metric interventions overlap. ${clean.length} clean sessions, ${confounded.length} confounded.`;
  } else if (competing.length) {
    note = "Same-metric window overlaps, but zero observed post-activation sessions fell in the overlap.";
  } else if (overlaps.length) {
    note = "Only different metrics overlap. All eligible sessions are clean.";
  }
  return {
    confounded: hasConfoundedSessions,
    confounded_by: overlaps,
    clean_session_ids: clean,
    confounded_session_ids: confounded,
    attribution_note: note,
  };
}
