import { resolve } from "node:path";
import { loadTraceCache, recallFromEpisodes, syncTraceIndex } from "../traces/index-store";
import type { HarnessName } from "../types";

export interface RecallOptions {
  query: string;
  path?: string;
  all?: boolean;
  kind?: "all" | "fixes" | "corrections" | "precedents";
  limit?: number;
  traceDir?: string;
  cachePath?: string;
  harness?: "auto" | HarnessName;
  sync?: boolean;
  scanLimit?: number;
}

export interface RecallReport {
  command: "recall";
  schema_version: "2.0";
  query: string;
  scope: string;
  indexed_sessions: number;
  error_fixes?: ReturnType<typeof recallFromEpisodes>["error_fixes"];
  corrections?: ReturnType<typeof recallFromEpisodes>["corrections"];
  precedents?: ReturnType<typeof recallFromEpisodes>["precedents"];
}

export function buildRecallReport(options: RecallOptions): RecallReport {
  let episodes = Object.values(loadTraceCache(options.cachePath).episodes);

  if (options.sync || options.traceDir || episodes.length === 0) {
    const synced = syncTraceIndex({
      harness: options.harness ?? "auto",
      sourceDir: options.traceDir,
      limit: options.scanLimit ?? 200,
      cachePath: options.cachePath,
      persist: !options.traceDir,
    });
    episodes = synced.episodes;
  }

  if (options.harness && options.harness !== "auto") {
    episodes = episodes.filter((ep) => ep.harness === options.harness);
  }

  const targetDir = !options.all && options.path ? resolve(options.path) : undefined;
  const results = recallFromEpisodes(episodes, options.query, {
    targetDir,
    kind: options.kind ?? "all",
    limit: options.limit ?? 5,
  });

  return {
    command: "recall",
    schema_version: "2.0",
    query: options.query,
    scope: targetDir ? targetDir : "all",
    indexed_sessions: episodes.length,
    ...results,
  };
}

export function runRecall(options: RecallOptions): void {
  console.log(JSON.stringify(buildRecallReport(options), null, 2));
}
