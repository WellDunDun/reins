// uv run --offline --with pyarrow python3 scripts/arena-export.py DIR | bun scripts/hpo-cv.ts
// Session-level metrics. Precompute label-independent predictions once per row.
// Select read params by r, then cutoff by F1. Steering maximizes macro F1.
// Strict improvement breaks ties in grid order (defaults first).
import { readFileSync } from "node:fs";
import { decodeSession, type Row } from "./arena-session";
import { isCorrection, spiralTurns } from "../src/lib/traces/parser";
import { isReadFailure, sessionSignals } from "../src/lib/traces/signals";

const reads = [12, 6, 24, 48].flatMap((minLineChars) =>
  [131072, 32768, 524288].map((contextChars) => ({ minLineChars, contextChars })),
);
const cutoffs = [0.85, 0.75, 0.8, 0.9, 0.95, 1];
const steering = [0, 8, 20].flatMap((minChars) =>
  [2, 1, 3].flatMap((minShared) =>
    [0.5, 0.25, 0.75].flatMap((overlap) =>
      [600, 300, 1200].flatMap((maxChars) =>
        [2, 1, 3].map((minRun) => ({ minChars, minShared, overlap, maxChars, minRun })),
      ),
    ),
  ),
);
const ids = new Set<string>();
function predict(row: Row) {
  if (!row.session_id || ids.has(row.session_id)) throw Error("Missing or duplicate session ID");
  ids.add(row.session_id);
  const { events, users, answers } = decodeSession(row.messages);
  const r = row.outcomes.filter((a) => a.signal === "read_efficiency");
  const s = row.outcomes
    .filter((a) => a.signal === "steerability")
    .sort((a, b) => a.node_id.localeCompare(b.node_id));
  return {
    id: row.session_id,
    fold: -1,
    target: r.length ? r.reduce((sum, a) => sum + a.score, 0) / r.length : undefined,
    failure: r.some((a) => a.label === "failure" || a.score < 0.85),
    efficiency: r.length
      ? reads.map((config) => sessionSignals(events, answers, users, "/", (x) => x, config).read_efficiency)
      : [],
    correction: s.some((a) => a.score < 0),
    spiral: s.some((a, i) => a.score === -3 || (a.score < 0 && s[i - 1]?.score < 0)),
    flags: s.length
      ? steering.map((config) => ({
          correction: users.slice(1).some((u) => isCorrection(u.text, config)),
          spiral: spiralTurns(users, config).size > 0,
        }))
      : [],
  };
}
type Sample = ReturnType<typeof predict>;
const data = readFileSync(0, "utf8")
  .trim()
  .split("\n")
  .map((line) => predict(JSON.parse(line)));
const seed = 20261220;
let state = seed;
// Shuffle within joint strata. Continue round-robin across strata to balance sizes.
const groups = new Map<string, Sample[]>();
for (const x of data.sort((a, b) => a.id.localeCompare(b.id))) {
  const key = JSON.stringify([
    x.target === undefined ? null : x.failure,
    x.flags.length ? [x.correction, x.spiral] : null,
  ]);
  if (!groups.has(key)) groups.set(key, []);
  groups.get(key)!.push(x);
}
let next = 0;
for (const group of groups.values()) {
  for (let i = group.length - 1; i > 0; i--) {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    const j = Math.floor((state / 2 ** 32) * (i + 1));
    [group[i], group[j]] = [group[j], group[i]];
  }
  for (const x of group) x.fold = next++ % 5;
}
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
function f1(xs: Sample[], truth: (x: Sample) => boolean, pred: (x: Sample) => boolean) {
  let tp = 0,
    denom = 0;
  for (const x of xs) {
    const a = truth(x),
      b = pred(x);
    tp += Number(a && b);
    denom += Number(a) + Number(b);
  }
  return denom ? (2 * tp) / denom : 0;
}
function pearson(xs: Sample[], pred: (x: Sample) => number) {
  const a = mean(xs.map((x) => x.target!)),
    b = mean(xs.map(pred));
  let xx = 0,
    yy = 0,
    xy = 0;
  for (const x of xs) {
    const u = x.target! - a,
      v = pred(x) - b;
    xx += u * u;
    yy += v * v;
    xy += u * v;
  }
  if (!xx || !yy) throw Error("Undefined Pearson correlation");
  return xy / Math.sqrt(xx * yy);
}
function best(grid: unknown[], score: (i: number) => number) {
  const scores = grid.map((_, i) => score(i));
  return scores.indexOf(Math.max(...scores));
}
const labeledReads = (xs: Sample[]) => xs.filter((x) => x.target !== undefined);
const labeledSteer = (xs: Sample[]) => xs.filter((x) => x.flags.length);
function steerScore(xs: Sample[], pick: (x: Sample) => number) {
  const metric = (key: "correction" | "spiral") =>
    f1(
      xs,
      (x) => x[key],
      (x) => x.flags[pick(x)][key],
    );
  const c = metric("correction"),
    s = metric("spiral");
  return [c, s, (c + s) / 2];
}
function train(xs: Sample[], freezeRead = false) {
  const r = labeledReads(xs),
    s = labeledSteer(xs);
  const read = freezeRead ? 0 : best(reads, (i) => pearson(r, (x) => x.efficiency[i]));
  const cutoff = best(cutoffs, (i) =>
    f1(
      r,
      (x) => x.failure,
      (x) => isReadFailure(x.efficiency[read], cutoffs[i]),
    ),
  );
  const steer = best(steering, (i) => steerScore(s, () => i)[2]);
  return { read, cutoff, steer };
}
type Choice = ReturnType<typeof train>;
const baseline = () => ({ read: 0, cutoff: 0, steer: 0 });
function report(xs: Sample[], pick: (x: Sample) => Choice) {
  const r = labeledReads(xs),
    s = labeledSteer(xs);
  const efficiency = (x: Sample) => x.efficiency[pick(x).read];
  return [
    pearson(r, efficiency),
    f1(
      r,
      (x) => x.failure,
      (x) => isReadFailure(efficiency(x), cutoffs[pick(x).cutoff]),
    ),
    ...steerScore(s, (x) => pick(x).steer),
  ];
}
function params(c: Choice) {
  return { ...reads[c.read], cutoff: cutoffs[c.cutoff], ...steering[c.steer] };
}
const winners = Array.from({ length: 5 }, (_, i) => train(data.filter((x) => x.fold !== i)));
const cutoffOnly = Array.from({ length: 5 }, (_, i) =>
  train(
    data.filter((x) => x.fold !== i),
    true,
  ),
);
const fixedRead = (x: Sample) => cutoffOnly[x.fold];
const held = (x: Sample) => winners[x.fold];
const folds = winners.map((winner, i) => {
  const xs = data.filter((x) => x.fold === i);
  return {
    cutoffOnly: [cutoffs[cutoffOnly[i].cutoff], report(xs, fixedRead)[1]],
    n: [labeledReads(xs).length, labeledSteer(xs).length],
    winner: params(winner),
    base: report(xs, baseline),
    cv: report(xs, held),
  };
});
const average = (k: "base" | "cv") => folds[0][k].map((_, i) => mean(folds.map((f) => f[k][i])));
console.log(
  JSON.stringify(
    {
      seed,
      metrics: ["r", "failure", "correction", "spiral", "macro"],
      folds,
      cutoffOnlyMean: mean(folds.map((f) => f.cutoffOnly[1])),
      cutoffOnlyPooled: report(data, fixedRead)[1],
      mean: { base: average("base"), cv: average("cv") },
      pooled: { base: report(data, baseline), cv: report(data, held) },
      refitForLocalAudit: params(train(data)),
    },
    (_, v) => (typeof v === "number" ? Number(v.toFixed(6)) : v),
  ),
);
