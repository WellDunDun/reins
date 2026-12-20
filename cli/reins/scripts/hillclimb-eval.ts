#!/usr/bin/env bun
/**
 * Repeatable offline hill-climb benchmark over real local Claude Code + Codex traces.
 * 100% local, read-only, zero network calls, never modifies or prints secrets.
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { aggregateSignals, rankCorrections, rankRecoveries } from "../src/lib/traces/analyzer";
import { discoverTraceFiles, matchesTargetRepo } from "../src/lib/traces/parser";
import { analyzeOfflinePruning, deduplicateEpisodes, discoverInstalledRepoSkills } from "../src/lib/traces/pruning";
import { buildDeepState } from "../src/lib/traces/scrub";
import type { TraceEpisode } from "../src/lib/types";

const LIMIT = Number.parseInt(process.argv[2] ?? "1000", 10);
// Optional steering overrides for local candidate audits.
const config = JSON.parse(process.argv[3] ?? "{}");
const HOME = homedir();
const USERNAME = HOME.split("/").filter(Boolean).pop() ?? "";

const LEAK_CHECKS: Array<{ name: string; re: RegExp }> = [
  { name: "email", re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/ },
  { name: "ipv4", re: /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/ },
  { name: "phone", re: /(?<![\w/.-])(?:\+?\d{1,3}[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}(?![\w/.-])/ },
  {
    name: "secret_token",
    re: /\b(?:sk-[A-Za-z0-9_-]{20,}|github_pat_[A-Za-z0-9_]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/,
  },
  { name: "home_path", re: new RegExp(`/Users/${USERNAME}/`, "i") },
  {
    name: "private_url",
    re: /https?:\/\/(?!(?:github\.com\/\[REDACTED_REPO\]|(?:npmjs\.org|www\.npmjs\.com|registry\.npmjs\.org|pypi\.org|docs\.python\.org|nodejs\.org|bun\.sh|openrouter\.ai)(?:\/|\s|["')\]}>]|$)))[^\s)"'<>]+/i,
  },
  {
    name: "db_or_ws_uri",
    re: /(?:postgres|postgresql|mysql|mongodb(?:\+srv)?|redis|rediss|amqps?|wss?):\/\/[^\s)"'<>]+/i,
  },
  { name: "raw_bearer", re: /Bearer\s+(?!\[REDACTED)[A-Za-z0-9._-]{12,}/i },
  { name: "fenced_code", re: /```/ },
  { name: "raw_diff", re: /^diff --git /m },
];

function isSuspectRollbackFp(cmd: string): boolean {
  const trimmed = cmd.trim();
  // Unstaging only
  if (/\bgit\s+restore\s+--staged\b/i.test(trimmed) && !/\bgit\s+restore\s+(?!.*--staged)/i.test(trimmed)) return true;
  // Syncing to remote tracking branch
  if (/\bgit\s+reset\s+--hard\s+(?:origin\/|upstream\/|WellDunDun\/)/i.test(trimmed)) return true;
  // Multi-line python/heredoc script that didn't start a git rollback command
  if (
    /^(?:cd\s+[^;&\n]+;\s*)?(?:cp|python3?|node|bun)\b/i.test(trimmed) &&
    !/(?:^|[;&\n]\s*)git\s+(?:revert|checkout\s+--|restore(?!\s+--staged)|reset\s+--hard)\b/i.test(trimmed)
  ) {
    return true;
  }
  return false;
}

const t0 = performance.now();
const files = discoverTraceFiles({ harness: "auto", limit: LIMIT });
const rawEpisodes: TraceEpisode[] = [];
const byHarness: Record<string, number> = {};
let zstCount = 0;
let parseNull = 0;

for (const f of files) {
  byHarness[f.harness] = (byHarness[f.harness] ?? 0) + 1;
  if (f.path.endsWith(".zst")) zstCount++;
}
// Stripe by discovery order to balance recent long traces and archived sessions.
// Restore original order before deduplication and ranking.
const width = Math.min(8, Math.max(1, Math.ceil(files.length / 100)));
const chunks = await Promise.all(
  Array.from(
    { length: width },
    (_, i) =>
      new Promise<(TraceEpisode | null)[]>((resolve, reject) => {
        const worker = new Worker(new URL("./parse-worker.ts", import.meta.url).href);
        worker.onmessage = ({ data }) => {
          worker.terminate();
          resolve(data);
        };
        worker.onerror = (err) => {
          worker.terminate();
          reject(err);
        };
        worker.postMessage({ files: files.filter((_, j) => j % width === i), config });
      }),
  ),
);
for (let i = 0; i < files.length; i++) {
  const ep = chunks[i % width][Math.floor(i / width)];
  if (!ep) {
    parseNull++;
    continue;
  }
  rawEpisodes.push(ep);
}
const episodes = deduplicateEpisodes(rawEpisodes);
const signals = aggregateSignals(episodes);
const duplicatesCollapsed = rawEpisodes.length - episodes.length;
const elapsedMs = Math.round(performance.now() - t0);

const recoveries = rankRecoveries(episodes.flatMap((e) => e.recoveries));
const corrections = rankCorrections(episodes.flatMap((e) => e.corrections));
const pruningAll = analyzeOfflinePruning(episodes, []);

const codexEps = episodes.filter((e) => e.harness === "codex");
const claudeEps = episodes.filter((e) => e.harness === "claude-code");

// Rollback audit
const allRollbacks = episodes.flatMap((e) =>
  e.rollback_events.map((cmd) => ({ harness: e.harness, project: e.project, cmd, fp: isSuspectRollbackFp(cmd) })),
);
const rollbackFps = allRollbacks.filter((r) => r.fp);

// Skill association audit (per-repo check on real repos)
const realRepos = [
  join(HOME, "Documents/GitHub/agent-friends"),
  join(HOME, "Documents/GitHub/reins"),
  join(HOME, "Documents/GitHub/daniel-portfolio"),
].filter(existsSync);

const perRepoPruning = realRepos.map((repoPath) => {
  const matched = episodes.filter((e) => matchesTargetRepo(e, repoPath));
  const installed = discoverInstalledRepoSkills(repoPath);
  const res = analyzeOfflinePruning(matched, installed);
  return {
    repo: repoPath.split("/").pop(),
    model_shift: res.model_shift,
    verified_recoveries: rankRecoveries(matched.flatMap((e) => e.recoveries)).filter(
      (r) => r.evidence_state === "verified",
    ).length,
    verified_retry_loops: res.retry_loops.filter((l) => l.evidence_state === "verified").length,
    correction_spirals: aggregateSignals(matched).correction_spirals,
    spiral_sessions: matched.filter((e) => e.correction_spirals).length,
    deceptive_completions: matched.flatMap((e) => e.deceptive_completions).length,
    hotspots: aggregateSignals(matched)
      .read_hotspots.slice(0, 5)
      .map(({ path, count, sessions }) => ({
        file: /^(?:AGENTS.md|SKILL.md|package.json|README.md|CLAUDE.md)$/.test(path.split("/").pop() ?? "")
          ? path.split("/").pop()
          : "[file]",
        count,
        sessions,
      })),
    sessions_matched: matched.length,
    installed_skills: installed.length,
    unused_skills: res.unused_skills.length,
    retry_loops: res.retry_loops.length,
    skill_associations: res.skill_associations.length,
    assoc_details: res.skill_associations.map((a) => ({
      skill: a.skill,
      exposed: a.exposed_sessions,
      unexposed: a.unexposed_sessions,
      delta: a.delta,
    })),
  };
});

// Scrubber leak audit across up to 1000 episodes with non-empty turns
const scrubSample = episodes.filter((e) => e.timeline_turns.length > 0).slice(0, 1000);
const leakCounts: Record<string, number> = {};
const leakSamples: Array<{ kind: string; snippet: string }> = [];
let totalScrubbedTurns = 0;

for (const ep of scrubSample) {
  const state = buildDeepState(ep, 40);
  for (const msg of state) {
    totalScrubbedTurns++;
    for (const check of LEAK_CHECKS) {
      const m = msg.content.match(check.re);
      if (m) {
        leakCounts[check.name] = (leakCounts[check.name] ?? 0) + 1;
        if (leakSamples.length < 10) {
          // Redact the actual matched secret/email in console output while showing the pattern context
          const safeContext = "[redacted]";
          leakSamples.push({ kind: check.name, snippet: safeContext });
        }
      }
    }
  }
}

const totalLeaks = Object.values(leakCounts).reduce((a, b) => a + b, 0);

console.log(
  JSON.stringify(
    {
      limit: LIMIT,
      elapsed_ms: elapsedMs,
      total_elapsed_ms: Math.round(performance.now() - t0),
      coverage: {
        files_discovered: files.length,
        zst_files: zstCount,
        by_harness: byHarness,
        episodes_parsed: episodes.length,
        duplicates_collapsed: duplicatesCollapsed,
        parse_null: parseNull,
        episodes_with_errors_codex: codexEps.filter((e) => e.error_count > 0).length,
        episodes_with_errors_claude: claudeEps.filter((e) => e.error_count > 0).length,
        episodes_with_skills_codex: codexEps.filter((e) => e.skills_invoked.length > 0).length,
        episodes_with_skills_claude: claudeEps.filter((e) => e.skills_invoked.length > 0).length,
        episodes_with_loops_codex: codexEps.filter((e) => e.retry_loops.length > 0).length,
        episodes_with_loops_claude: claudeEps.filter((e) => e.retry_loops.length > 0).length,
        episodes_with_zero_turns: episodes.filter((e) => e.timeline_turns.length === 0).length,
      },
      signals: {
        spiral_sessions: episodes.filter((e) => e.correction_spirals).length,
        correction_spirals: signals.correction_spirals,
        read_efficiency:
          episodes.reduce((a, e) => a + (e.unique_read_bytes ?? 0), 0) /
          Math.max(
            1,
            episodes.reduce((a, e) => a + (e.total_read_bytes ?? 0), 0),
          ),
        recovery_audit: recoveries
          .filter((r) => r.evidence_state === "verified")
          .map((r) => [
            r.failed_tool,
            r.recovery_tool,
            ...[r.error_signature, r.failed_input, r.recovery_input].map((s) =>
              s
                .match(
                  /\b(?:scrollTo|scrollBy|scroll|TextEncoder|btoa|encodeURIComponent|unquote|Base64|timestamp|apply_patch|Update File|failed|error|build|test|install|read|write|click|javascript_exec|verification|expected lines|modified|command|not found|permission|denied)\b/gi,
                )
                ?.slice(0, 12),
            ),
          ]),
        total_reads: episodes.reduce((a, e) => a + e.total_reads, 0),
        redundant_reads: episodes.flatMap((e) => e.redundant_reads).reduce((s, r) => s + r.count, 0),
        read_hotspots: signals.read_hotspots.length,
        hotspot_samples: signals.read_hotspots.slice(0, 10).map(({ path, sessions, count }) => ({
          file: /^(?:AGENTS.md|SKILL.md|package.json|README.md|CLAUDE.md)$/.test(path.split("/").pop() ?? "")
            ? path.split("/").pop()
            : "[file]",
          sessions,
          count,
          extension: path.match(/\.(?:md|ts|tsx|json|js|py|swift)$/)?.[0],
        })),
        deceptive_completions: signals.deceptive_completions.length,
        claim_audit: episodes.flatMap((e, id) =>
          e.deceptive_completions.map((c) => ({
            id,
            harness: e.harness,
            ...c,
            tools: e.tool_count,
            errors: e.error_count,
          })),
        ),
        recoveries_deduped: recoveries.length,
        recoveries_verified: recoveries.filter((r) => r.evidence_state === "verified").length,
        corrections_deduped: corrections.length,
        corrections_verified: corrections.filter((c) => c.evidence_state === "verified").length,
        retry_loops_ranked: pruningAll.retry_loops.length,
        retry_loops_verified: pruningAll.retry_loops.filter((l) => l.evidence_state === "verified").length,
        rollbacks_total: allRollbacks.length,
        rollbacks_suspect_fp: rollbackFps.length,
        rollback_precision_est:
          allRollbacks.length > 0
            ? Math.round(((allRollbacks.length - rollbackFps.length) / allRollbacks.length) * 1000) / 10
            : 100,
        skill_assoc_all_scope: pruningAll.skill_associations.length,
        skill_assoc_single_adverse_fp: pruningAll.skill_associations.filter(
          (a) => Math.round(a.adverse_rate_with_skill * a.exposed_sessions) < 2,
        ).length,
      },
      model_shift: pruningAll.model_shift,
      per_repo_pruning: perRepoPruning,
      scrubber_audit: {
        sessions_audited: scrubSample.length,
        turns_audited: totalScrubbedTurns,
        total_leaks: totalLeaks,
        leaks_by_kind: leakCounts,
        leak_samples: leakSamples,
      },
    },
    null,
    2,
  ),
);
