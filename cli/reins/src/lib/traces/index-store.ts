import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { Schema } from "effect";
import { exponentialDecayWeight } from "../interventions/adherence";
import { HARNESS_NAMES } from "../types";
import { asRecord, parseJsonRecord, TraceEpisodeSchema } from "../schemas";
import type { HarnessName, RankedCorrection, RankedRecovery, TraceEpisode } from "../types";
import { rankCorrections, rankRecoveries } from "./analyzer";
import { discoverTraceFiles, matchesTargetRepo, parseTraceFile } from "./parser";
import { deduplicateEpisodes } from "./pruning";

export const DEFAULT_CACHE_PATH = join(homedir(), ".reins", "trace-index.json");

interface TraceCacheFile {
  version: 10;
  updated_at: string;
  episodes: Record<string, TraceEpisode>;
}

function tokenize(text: string): Array<string> {
  return text
    .toLowerCase()
    .split(/[^a-z0-9_.-]+/)
    .filter((tok) => tok.length >= 2);
}

/**
 * Compact zero-dependency BM25 scoring over a small in-memory document list.
 */
function bm25Rank<T>(
  items: Array<T>,
  query: string,
  docText: (item: T) => string,
  boost?: (item: T) => number,
): Array<{ item: T; score: number }> {
  const qTokens = [...new Set(tokenize(query))];
  if (qTokens.length === 0 || items.length === 0) {return [];}

  const tokenizedDocs = items.map((item) => tokenize(docText(item)));
  const avgLen = tokenizedDocs.reduce((sum, toks) => sum + toks.length, 0) / Math.max(1, tokenizedDocs.length);
  const df = new Map<string, number>();

  for (const toks of tokenizedDocs) {
    const uniq = new Set(toks);
    for (const qt of qTokens) {
      if (uniq.has(qt)) {df.set(qt, (df.get(qt) ?? 0) + 1);}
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
    for (const t of toks) {tf.set(t, (tf.get(t) ?? 0) + 1);}

    let score = 0;
    for (const qt of qTokens) {
      const freq = tf.get(qt) ?? 0;
      if (freq === 0) {continue;}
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

export interface SyncTraceOptions {
  harness?: "auto" | HarnessName;
  sourceDir?: string;
  limit?: number;
  cachePath?: string;
  force?: boolean;
  persist?: boolean;
  perHarness?: boolean;
}

const isTraceEpisode = Schema.is(TraceEpisodeSchema);

export function loadTraceCache(cachePath = DEFAULT_CACHE_PATH): TraceCacheFile {
  if (!existsSync(cachePath)) {
    return { version: 10, updated_at: new Date().toISOString(), episodes: {} };
  }
  try {
    const parsed = parseJsonRecord(readFileSync(cachePath, "utf8"));
    const episodesRecord = asRecord(parsed?.episodes);
    if (parsed?.version === 10 && episodesRecord) {
      const episodes: Record<string, TraceEpisode> = {};
      for (const [key, value] of Object.entries(episodesRecord)) {
        if (isTraceEpisode(value)) {
          episodes[key] = value;
        }
      }
      return {
        version: 10,
        updated_at: typeof parsed.updated_at === "string" ? parsed.updated_at : new Date().toISOString(),
        episodes,
      };
    }
  } catch {
    // rebuild cache on corrupt file
  }
  return { version: 10, updated_at: new Date().toISOString(), episodes: {} };
}

export function saveTraceCache(cache: TraceCacheFile, cachePath = DEFAULT_CACHE_PATH): void {
  mkdirSync(dirname(cachePath), { recursive: true });
  cache.updated_at = new Date().toISOString();
  const tempPath = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tempPath, JSON.stringify(cache), { encoding: "utf8", mode: 0o600 });
    renameSync(tempPath, cachePath);
  } catch {
    try {
      unlinkSync(tempPath);
    } catch {
      // ignore temp cleanup failure
    }
  }
}

export function syncTraceIndex(options?: SyncTraceOptions): {
  episodes: Array<TraceEpisode>;
  scanned: number;
  newlyIndexed: number;
} {
  const cachePath = options?.cachePath ?? DEFAULT_CACHE_PATH;
  const persist = options?.persist !== false;
  const cache: TraceCacheFile =
    persist && !options?.force ? loadTraceCache(cachePath) : { version: 10, updated_at: "", episodes: {} };

  const harness = options?.harness ?? "auto";
  const sources = options?.perHarness && !options.sourceDir && harness === "auto" ? HARNESS_NAMES : [harness];
  const entries = sources.flatMap((source) => discoverTraceFiles({
    harness: source,
    sourceDir: options?.sourceDir,
    limit: options?.limit ?? 200,
  }));

  let newlyIndexed = 0;
  const activeEpisodes: Array<TraceEpisode> = [];

  for (const entry of entries) {
    const cached = cache.episodes[entry.path];
    if (
      cached &&
      Array.isArray(cached.deceptive_completions) &&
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

  return { episodes: deduplicateEpisodes(activeEpisodes), scanned: entries.length, newlyIndexed };
}

export function recallFromEpisodes(
  episodes: Array<TraceEpisode>,
  query: string,
  options?: {
    targetDir?: string;
    kind?: "all" | "fixes" | "corrections" | "precedents";
    limit?: number;
  },
): {
  error_fixes?: Array<RankedRecovery>;
  corrections?: Array<RankedCorrection>;
  precedents?: Array<{
    session_id: string;
    harness: HarnessName;
    project: string;
    goal: string;
    commands_run: Array<string>;
    files_touched: Array<string>;
    score: number;
  }>;
} {
  const kind = options?.kind ?? "all";
  const limit = options?.limit ?? 5;
  const targetDir = options?.targetDir;
  const filtered = targetDir ? episodes.filter((ep) => matchesTargetRepo(ep, targetDir)) : episodes;

  const now = Date.now();
  // Only boost dated evidence. Epoch placeholders and invalid dates retain their original BM25 score.
  function recency(timestamp: string) {
    const time = Date.parse(timestamp);
    if (!(time > 0 && time <= now)) {return 1;}
    return 1 + 0.2 * Math.max(0, exponentialDecayWeight(timestamp, now) - 0.15);
  }
  const out: ReturnType<typeof recallFromEpisodes> = {};

  if (kind === "all" || kind === "fixes") {
    const ranked = rankRecoveries(filtered.flatMap((ep) => ep.recoveries));
    const hits = bm25Rank(
      ranked,
      query,
      (r) => `${r.error_signature} ${r.failed_input} ${r.recovery_input} ${r.failed_tool} ${r.project}`,
      (r) => (r.evidence_state === "verified" ? 1.5 * recency(r.timestamp) : 1.0),
    );
    out.error_fixes = hits.slice(0, limit).map(({ item, score }) => ({ ...item, score }));
  }

  if (kind === "all" || kind === "corrections") {
    const ranked = rankCorrections(filtered.flatMap((ep) => ep.corrections));
    const hits = bm25Rank(
      ranked,
      query,
      (c) => `${c.user_correction} ${c.preceding_action} ${c.agent_followup} ${c.project}`,
      (c) => (c.evidence_state === "verified" ? 1.5 * recency(c.timestamp) : 1.0),
    );
    out.corrections = hits.slice(0, limit).map(({ item, score }) => ({ ...item, score }));
  }

  if (kind === "all" || kind === "precedents") {
    const hits = bm25Rank(
      filtered,
      query,
      (ep) => `${ep.goal} ${ep.commands_run.join(" ")} ${ep.files_touched.join(" ")} ${ep.project}`,
      (ep) => recency(ep.timestamp),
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
