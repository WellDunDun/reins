import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { HarnessName, RankedCorrection, RankedRecovery, TraceEpisode } from "../types";
import { rankCorrections, rankRecoveries } from "./analyzer";
import { discoverTraceFiles, matchesTargetRepo, parseTraceFile } from "./parser";

export const DEFAULT_CACHE_PATH = join(homedir(), ".reins", "trace-index.json");

interface TraceCacheFile {
  version: 2;
  updated_at: string;
  episodes: Record<string, TraceEpisode>;
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9_.-]+/)
    .filter((tok) => tok.length >= 2);
}

/**
 * Compact zero-dependency BM25 scoring over a small in-memory document list.
 */
function bm25Rank<T>(
  items: T[],
  query: string,
  docText: (item: T) => string,
  boost?: (item: T) => number,
): Array<{ item: T; score: number }> {
  const qTokens = [...new Set(tokenize(query))];
  if (qTokens.length === 0 || items.length === 0) return [];

  const tokenizedDocs = items.map((item) => tokenize(docText(item)));
  const avgLen = tokenizedDocs.reduce((sum, toks) => sum + toks.length, 0) / Math.max(1, tokenizedDocs.length);
  const df = new Map<string, number>();

  for (const toks of tokenizedDocs) {
    const uniq = new Set(toks);
    for (const qt of qTokens) {
      if (uniq.has(qt)) df.set(qt, (df.get(qt) ?? 0) + 1);
    }
  }

  const k1 = 1.5;
  const b = 0.75;
  const N = items.length;
  const scored: Array<{ item: T; score: number }> = [];

  for (let i = 0; i < items.length; i++) {
    const toks = tokenizedDocs[i] ?? [];
    const docLen = Math.max(1, toks.length);
    const tf = new Map<string, number>();
    for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + 1);

    let score = 0;
    for (const qt of qTokens) {
      const freq = tf.get(qt) ?? 0;
      if (freq === 0) continue;
      const docFreq = df.get(qt) ?? 0;
      const idf = Math.log((N - docFreq + 0.5) / (docFreq + 0.5) + 1);
      score += idf * ((freq * (k1 + 1)) / (freq + k1 * (1 - b + (b * docLen) / Math.max(1, avgLen))));
    }

    if (score > 0) {
      const item = items[i];
      if (item !== undefined) {
        const multiplier = boost ? boost(item) : 1;
        scored.push({ item, score: Math.round(score * multiplier * 1000) / 1000 });
      }
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored;
}

export function loadTraceCache(cachePath = DEFAULT_CACHE_PATH): TraceCacheFile {
  if (!existsSync(cachePath)) {
    return { version: 2, updated_at: new Date().toISOString(), episodes: {} };
  }
  try {
    const parsed = JSON.parse(readFileSync(cachePath, "utf-8")) as Partial<TraceCacheFile>;
    if (parsed.version === 2 && parsed.episodes && typeof parsed.episodes === "object") {
      return {
        version: 2,
        updated_at: typeof parsed.updated_at === "string" ? parsed.updated_at : new Date().toISOString(),
        episodes: parsed.episodes,
      };
    }
  } catch {
    // rebuild cache on corrupt file
  }
  return { version: 2, updated_at: new Date().toISOString(), episodes: {} };
}

export function saveTraceCache(cache: TraceCacheFile, cachePath = DEFAULT_CACHE_PATH): void {
  mkdirSync(dirname(cachePath), { recursive: true });
  cache.updated_at = new Date().toISOString();
  writeFileSync(cachePath, JSON.stringify(cache), "utf-8");
}

export function syncTraceIndex(options?: {
  harness?: "auto" | HarnessName;
  sourceDir?: string;
  limit?: number;
  cachePath?: string;
  force?: boolean;
  persist?: boolean;
}): { episodes: TraceEpisode[]; scanned: number; newlyIndexed: number } {
  const cachePath = options?.cachePath ?? DEFAULT_CACHE_PATH;
  const persist = options?.persist !== false;
  const cache =
    persist && !options?.force ? loadTraceCache(cachePath) : { version: 2 as const, updated_at: "", episodes: {} };

  const entries = discoverTraceFiles({
    harness: options?.harness ?? "auto",
    sourceDir: options?.sourceDir,
    limit: options?.limit ?? 200,
  });

  let newlyIndexed = 0;
  const activeEpisodes: TraceEpisode[] = [];

  for (const entry of entries) {
    const cached = cache.episodes[entry.path];
    if (
      cached &&
      cached.source_mtime_ms > 0 &&
      Math.abs(cached.source_mtime_ms - entry.mtimeMs) < 1 &&
      !options?.force
    ) {
      activeEpisodes.push(cached);
      continue;
    }

    const parsed = parseTraceFile(entry, true);
    if (parsed) {
      if (parsed.source_mtime_ms > 0) {
        cache.episodes[entry.path] = parsed;
      }
      activeEpisodes.push(parsed);
      newlyIndexed++;
    }
  }

  if (persist && (newlyIndexed > 0 || !existsSync(cachePath))) {
    saveTraceCache(cache, cachePath);
  }

  return { episodes: activeEpisodes, scanned: entries.length, newlyIndexed };
}

export function recallFromEpisodes(
  episodes: TraceEpisode[],
  query: string,
  options?: {
    targetDir?: string;
    kind?: "all" | "fixes" | "corrections" | "precedents";
    limit?: number;
  },
): {
  error_fixes?: RankedRecovery[];
  corrections?: RankedCorrection[];
  precedents?: Array<{
    session_id: string;
    harness: HarnessName;
    project: string;
    goal: string;
    commands_run: string[];
    files_touched: string[];
    score: number;
  }>;
} {
  const kind = options?.kind ?? "all";
  const limit = options?.limit ?? 5;
  const filtered = options?.targetDir
    ? episodes.filter((ep) => matchesTargetRepo(ep, options.targetDir as string))
    : episodes;

  const out: ReturnType<typeof recallFromEpisodes> = {};

  if (kind === "all" || kind === "fixes") {
    const ranked = rankRecoveries(filtered.flatMap((ep) => ep.recoveries));
    const hits = bm25Rank(
      ranked,
      query,
      (r) => `${r.error_signature} ${r.failed_input} ${r.recovery_input} ${r.failed_tool} ${r.project}`,
      (r) => (r.evidence_state === "verified" ? 1.5 : 1.0),
    );
    out.error_fixes = hits.slice(0, limit).map(({ item, score }) => ({ ...item, score }));
  }

  if (kind === "all" || kind === "corrections") {
    const ranked = rankCorrections(filtered.flatMap((ep) => ep.corrections));
    const hits = bm25Rank(
      ranked,
      query,
      (c) => `${c.user_correction} ${c.preceding_action} ${c.agent_followup} ${c.project}`,
      (c) => (c.evidence_state === "verified" ? 1.5 : 1.0),
    );
    out.corrections = hits.slice(0, limit).map(({ item, score }) => ({ ...item, score }));
  }

  if (kind === "all" || kind === "precedents") {
    const hits = bm25Rank(
      filtered,
      query,
      (ep) => `${ep.goal} ${ep.commands_run.join(" ")} ${ep.files_touched.join(" ")} ${ep.project}`,
    );
    out.precedents = hits.slice(0, limit).map(({ item, score }) => ({
      session_id: item.session_id,
      harness: item.harness,
      project: item.project,
      goal: item.goal,
      commands_run: item.commands_run.slice(0, 5),
      files_touched: item.files_touched.slice(0, 5),
      score,
    }));
  }

  return out;
}
