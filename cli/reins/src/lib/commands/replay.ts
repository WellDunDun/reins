import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { diffReplayResults, extractReplayCases, loadReplayCases, runReplaySuite, saveReplayCases } from "../replay/cases";
import { loadMatchedTraces } from "./traces";
import type { TracesOptions } from "./traces";

export interface ReplayOptions extends TracesOptions {
  action: "extract" | "run";
  casesDir?: string;
  baselineConfig?: string;
  candidateConfig?: string;
}

export function runReplay(options: ReplayOptions) {
  const { action, candidateConfig, baselineConfig } = options;
  const targetDir = resolve(options.path);
  const dir = resolve(options.casesDir ?? join(targetDir, ".reins", "cases"));
  if (Boolean(candidateConfig) !== Boolean(baselineConfig)) {
    throw new Error("Pass --baseline-config and --candidate-config together");
  }
  const { matched, report } = loadMatchedTraces({ ...options, perHarness: true });
  const saved = action === "run" && existsSync(join(dir, "cases.json"));
  const cases = saved ? loadReplayCases(dir) : extractReplayCases(matched, { targetDir: options.all ? undefined : targetDir });
  const meta = { command: "replay", action, by_harness: report.by_harness, cases_dir: dir };
  if (action === "extract") {
    saveReplayCases(cases, dir);
    const kinds: Record<string, number> = {};
    for (const entry of cases) {kinds[entry.kind] = (kinds[entry.kind] ?? 0) + 1;}
    return { ...meta, total: cases.length, kinds, source_harnesses: [...new Set(cases.flatMap((c) => c.source_harnesses))].sort() };
  }
  const run = (config?: string) => runReplaySuite(cases, {
    targetDir, allProjects: options.all, episodes: matched, cachePath: options.cachePath, linterConfigOverride: config,
  });
  if (!candidateConfig) {return { ...meta, ...run() };}
  const baseline = run(baselineConfig);
  const candidate = run(candidateConfig);
  return { ...meta, baseline, candidate, diff: diffReplayResults(baseline, candidate) };
}
