import { existsSync, readdirSync, realpathSync } from 'node:fs';
import type { Dirent } from 'node:fs';
import { basename, dirname, join, relative, resolve } from "node:path";
import { isContainedInRoot } from "../checks/instructions";
import type {
  ModelShift,
  RankedRetryLoop,
  RetryLoopSignal,
  SkillAssociationSignal,
  TraceEpisode,
  UnusedSkillSignal,
} from "../types";
import { collapseCorrelatedItems, computeEvidenceMetrics } from "./analyzer";

export interface InstalledSkill {
  name: string;
  path: string;
}

const REPO_SKILL_ROOTS = [
  join(".claude", "skills"),
  join(".codex", "skills"),
  join(".cursor", "skills"),
  join(".opencode", "skills"),
  join(".pi", "skills"),
  join(".pi", "agent", "skills"),
  join(".gemini", "skills"),
  join(".agent", "skills"),
  join(".agents", "skills"),
  "skills",
  "skill",
];

/**
 * Discover repo-local installed skills (`SKILL.md` under standard skill directories).
 */
export function discoverInstalledRepoSkills(targetDir: string): Array<InstalledSkill> {
  const root = realpathSync(resolve(targetDir));
  const found = new Map<string, InstalledSkill>();

  for (const relBase of REPO_SKILL_ROOTS) {
    const baseDir = join(root, relBase);
    if (!existsSync(baseDir)) {continue;}
    let entries: Array<Dirent>;
    try {
      entries = readdirSync(baseDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) {continue;}
      const skillFile = join(baseDir, entry.name, "SKILL.md");
      if (!existsSync(skillFile)) {continue;}
      try {
        const real = realpathSync(skillFile);
        if (!isContainedInRoot(root, real)) {continue;}
        const name = basename(dirname(skillFile)).toLowerCase();
        if (!found.has(name)) {
          found.set(name, { name, path: relative(root, skillFile) });
        }
      } catch {
        // ignore broken symlink
      }
    }
  }

  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function normalizeLoopKey(loop: RetryLoopSignal): string {
  return `${loop.tool_name.toLowerCase()}|${loop.error_signature
    .toLowerCase()
    .replaceAll(/\b\d+\b/g, "<n>")
    .replaceAll(/\s+/g, " ")
    .slice(0, 100)}`;
}

export function rankRetryLoops(episodes: Array<TraceEpisode>): Array<RankedRetryLoop> {
  const allLoops = episodes.flatMap((ep) => ep.retry_loops ?? []);
  const deduped = collapseCorrelatedItems(allLoops, (l) => normalizeLoopKey(l));
  const groups = new Map<string, { sessions: Set<string>; projects: Set<string>; rep: RetryLoopSignal }>();

  for (const loop of deduped) {
    const key = normalizeLoopKey(loop);
    const existing = groups.get(key);
    if (!existing) {
      groups.set(key, {
        sessions: new Set([loop.session_id]),
        projects: new Set([loop.project]),
        rep: loop,
      });
    } else {
      existing.sessions.add(loop.session_id);
      existing.projects.add(loop.project);
      if (loop.repeat_count > existing.rep.repeat_count) {
        existing.rep = loop;
      }
    }
  }

  const ranked: Array<RankedRetryLoop> = [];
  for (const g of groups.values()) {
    const metrics = computeEvidenceMetrics(g.sessions.size, g.projects.size);
    ranked.push({ ...g.rep, ...metrics });
  }

  ranked.sort((a, b) => {
    if (a.evidence_state !== b.evidence_state) {return a.evidence_state === "verified" ? -1 : 1;}
    if (b.support_sessions !== a.support_sessions) {return b.support_sessions - a.support_sessions;}
    return b.repeat_count - a.repeat_count;
  });

  return ranked;
}

/**
 * Offline pruning checks (zero LLM cost, review-only):
 *   1. Unused installed skills: 0 invocations across >= minSessionsForUnused matched sessions.
 *   2. Retry loops: >=3 repeated failures in a single session (even without a clean recovery).
 *   3. Skill adverse associations: compares adverse session rate (retry loop or rollback)
 *      when a skill was invoked vs. unexposed sessions in the SAME repository
 *      (requires >=2 exposed sessions with >=2 adverse outcomes, >=2 unexposed sessions, and delta >= 0.25).
 */
/**
 * Deduplicate episodes by session_id (e.g. when the same Codex session exists in both
 * `~/.codex/sessions` and `~/.codex/archived_sessions` or as `.jsonl` + `.jsonl.zst`).
 * Keeps the richer/newer episode.
 */
export function deduplicateEpisodes(episodes: Array<TraceEpisode>): Array<TraceEpisode> {
  const byId = new Map<string, TraceEpisode>();
  for (const ep of episodes) {
    const key = `${ep.harness}|${ep.session_id}`;
    const existing = byId.get(key);
    if (!existing) {
      byId.set(key, ep);
      continue;
    }
    const epRichness = ep.tool_count + ep.skills_invoked.length * 2 + ep.recoveries.length * 3;
    const exRichness = existing.tool_count + existing.skills_invoked.length * 2 + existing.recoveries.length * 3;
    const winner =
      epRichness > exRichness || (epRichness === exRichness && ep.source_mtime_ms > existing.source_mtime_ms)
        ? ep
        : existing;
    const mergedSkills = [...new Set([...existing.skills_invoked, ...ep.skills_invoked])].sort();
    byId.set(
      key,
      mergedSkills.length === winner.skills_invoked.length ? winner : { ...winner, skills_invoked: mergedSkills },
    );
  }
  return [...byId.values()];
}

function isAdverse(ep: TraceEpisode): boolean {
  return (ep.retry_loops?.length ?? 0) > 0 || (ep.rollback_events?.length ?? 0) > 0;
}

const MANAGED_WORKTREE_RE =
  /\/(?:Documents\/GitHub|\.t3\/worktrees|\.codex\/worktrees|\.cursor\/worktrees|\.superset\/projects|conductor\/workspaces|\.claude\/worktrees|\.worktrees)\//;

function repoScopeKey(ep: TraceEpisode): string {
  const proj = ep.project.toLowerCase();
  const managed = MANAGED_WORKTREE_RE.test(ep.cwd);
  return JSON.stringify([proj, managed ? "" : ep.cwd.toLowerCase()]);
}

export function analyzeOfflinePruning(
  rawEpisodes: Array<TraceEpisode>,
  installedSkills: Array<InstalledSkill>,
  minSessionsForUnused = 5,
): {
  model_shift: ModelShift;
  unused_skills: Array<UnusedSkillSignal>;
  retry_loops: Array<RankedRetryLoop>;
  skill_associations: Array<SkillAssociationSignal>;
} {
  const episodes = deduplicateEpisodes(rawEpisodes);
  const retryLoops = rankRetryLoops(episodes);

  // Count skill invocations across matched sessions.
  const invocationCounts = new Map<string, number>();
  for (const ep of episodes) {
    const uniqueInSession = new Set((ep.skills_invoked ?? []).map((s) => s.toLowerCase()));
    for (const skill of uniqueInSession) {
      invocationCounts.set(skill, (invocationCounts.get(skill) ?? 0) + 1);
    }
  }

  const unusedSkills: Array<UnusedSkillSignal> = [];
  if (episodes.length >= minSessionsForUnused) {
    for (const installed of installedSkills) {
      const count = invocationCounts.get(installed.name.toLowerCase()) ?? 0;
      if (count === 0) {
        unusedSkills.push({
          skill: installed.name,
          path: installed.path,
          sessions_checked: episodes.length,
          invocations: 0,
        });
      }
    }
  }

  // Compare adverse session rates strictly within the same repository so skills from
  // one active repo are never benchmarked against unrelated repos.


  const episodesByProject = new Map<string, Array<TraceEpisode>>();
  for (const ep of episodes) {
    const projKey = repoScopeKey(ep);
    const list = episodesByProject.get(projKey);
    if (list) {list.push(ep);}
    else {episodesByProject.set(projKey, [ep]);}
  }

  const skillAssociations: Array<SkillAssociationSignal> = [];
  const seenSkillProj = new Set<string>();

  for (const [projKey, projEpisodes] of episodesByProject.entries()) {
    const projSkills = new Set<string>();
    for (const ep of projEpisodes) {
      for (const s of ep.skills_invoked ?? []) {projSkills.add(s.toLowerCase());}
    }

    for (const skill of projSkills) {
      const key = `${projKey}|${skill}`;
      if (seenSkillProj.has(key)) {continue;}
      seenSkillProj.add(key);

      const exposed = projEpisodes.filter((ep) => (ep.skills_invoked ?? []).some((s) => s.toLowerCase() === skill));
      const unexposed = projEpisodes.filter((ep) => !(ep.skills_invoked ?? []).some((s) => s.toLowerCase() === skill));
      if (exposed.length < 2 || unexposed.length < 2) {continue;}

      const adverseWith = exposed.filter(isAdverse).length;
      if (adverseWith < 2) {continue;} // Prevent 1/2 single-session flukes

      const adverseWithout = unexposed.filter(isAdverse).length;
      const rateWith = adverseWith / exposed.length;
      const rateWithout = adverseWithout / unexposed.length;
      const delta = Math.round((rateWith - rateWithout) * 1000) / 1000;

      if (delta >= 0.25) {
        skillAssociations.push({
          skill,
          exposed_sessions: exposed.length,
          unexposed_sessions: unexposed.length,
          adverse_rate_with_skill: Math.round(rateWith * 1000) / 1000,
          adverse_rate_without_skill: Math.round(rateWithout * 1000) / 1000,
          delta,
          evidence_note: `Review only (correlation, not proof, repo=${projKey}): ${adverseWith}/${exposed.length} sessions invoking '${skill}' had retry loops or rollbacks vs ${adverseWithout}/${unexposed.length} without.`,
        });
      }
    }
  }

  skillAssociations.sort((a, b) => b.delta - a.delta);

  return {
    model_shift: modelShift(episodes),
    unused_skills: unusedSkills,
    retry_loops: retryLoops,
    skill_associations: skillAssociations,
  };
}

// Only order versions within a model line. Switching from Opus to Haiku is not an upgrade.
function modelFamily(raw = "") {
  const name = raw.toLowerCase().trim();
  const gpt = name.match(/^gpt-(\d+)(?:\.(\d+))?(?:-|$)/);
  if (gpt) {return { line: "gpt", family: gpt[0].replace(/-$/, "") };}
  const claude = name.match(/^claude-(opus|haiku|sonnet|fable)-(\d+)(?:[-.](\d{1,2})(?=-|$))?(?:-|$)/);
  if (claude) {return { line: claude[1], family: `claude-${claude[1]}-${claude[2]}${claude[3] ? `.${claude[3]}` : ""}` };}
  return null;
}

function modelShift(episodes: Array<TraceEpisode>): ModelShift {
  const totals = new Map<string, Array<TraceEpisode>>();
  const cohorts = new Map<string, Map<string, Array<TraceEpisode>>>();
  let excluded = 0;
  for (const ep of episodes) {
    const model = modelFamily(ep.model);
    if (!model) {
      excluded++;
      continue;
    }
    const { line, family } = model;
    if (!totals.has(family)) {totals.set(family, []);}
    totals.get(family)?.push(ep);
    if (!ep.project || ep.project === "unknown") {continue;}
    // Canonical project names bridge managed worktrees. Avoid combining
    // unrelated local directories with the same basename outside those layouts.
    const managed = MANAGED_WORKTREE_RE.test(ep.cwd);
    const key = JSON.stringify([ep.project, managed ? "" : ep.cwd, line]);
    const group = cohorts.get(key) ?? new Map<string, Array<TraceEpisode>>();
    cohorts.set(key, group);
    if (!group.has(family)) {group.set(family, []);}
    group.get(family)?.push(ep);
  }
  const families = [...totals]
    .sort(([a], [b]) => a.localeCompare(b, "en", { numeric: true }))
    .map(([family, rows]) => {
      const rate = (predicate: (ep: TraceEpisode) => boolean) =>
        Math.round((10_000 * rows.filter(predicate).length) / rows.length) / 10_000;
      return {
        family,
        telemetry_sparse: !rows.some((e) => e.skills_invoked.length),
        skill_sessions: rows.filter((e) => e.skills_invoked.length).length,
        sessions: rows.length,
        error_rate: rate((e) => e.error_count > 0),
        retry_loop_rate: rate((e) => e.retry_loops.length > 0),
        rollback_rate: rate((e) => e.rollback_events.length > 0),
      };
    });
  const candidates = retiredSkills(cohorts, families);
  return { review_only: true, excluded_sessions: excluded, families, retired_skill_candidates: candidates };
}

function retiredSkills(cohorts: Map<string, Map<string, Array<TraceEpisode>>>, families: ModelShift["families"]) {
  const candidates: ModelShift["retired_skill_candidates"] = [];
  for (const group of cohorts.values()) {
    const ordered = families.filter((f) => group.has(f.family));
    const newest = ordered.pop();
    if (!newest || !ordered.length) {continue;}
    const current = group.get(newest.family) ?? [];
    if (current.length < 5) {continue;}
    const used = new Set(current.flatMap((e) => e.skills_invoked.map((s) => s.toLowerCase())));
    if (!used.size) {continue;}
    const counts = new Map<string, number>();
    for (const ep of ordered.flatMap(({ family }) => group.get(family) ?? [])) {
      for (const skill of new Set(ep.skills_invoked.map((s) => s.toLowerCase())))
        {if (!used.has(skill)) {counts.set(skill, (counts.get(skill) ?? 0) + 1);}}
    }
    for (const [skill, older_sessions_with_skill] of counts)
      {if (older_sessions_with_skill >= 2) {
        candidates.push({
          project: current[0].project,
          skill,
          older_sessions_with_skill,
          newest_family: newest.family,
          newest_sessions: current.length,
        });
      }
    }
  }
  candidates.sort(
    (a, b) =>
      b.older_sessions_with_skill - a.older_sessions_with_skill ||
      a.project.localeCompare(b.project) ||
      a.skill.localeCompare(b.skill),
  );
  return candidates;
}
