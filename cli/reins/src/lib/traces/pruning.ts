import { spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync, readdirSync, readSync, realpathSync, statSync } from 'node:fs';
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
import { isHarnessNoise, redactText } from "./parser";

export interface InstalledSkill {
  addedAtMs?: number;
  keywords: Array<string>;
  name: string;
  path: string;
}

const ONE_TIME_SKILL_RE =
  /(?:^|[-_.])(?:setup|quickstart|bootstrap|init|onboarding|migrate|migration)(?:[-_.]|$)/i;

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

const STOPWORDS = new Set((
  "the and for are you your this that with from into onto over under only not but can all any has have had its our their " +
  "was were been being " +
  "they them him her she his hers ours yours theirs self myself yourself itself ourselves themselves " +
  "don doesn didn isn aren wasn weren hasn haven hadn won wouldn couldn shouldn mustn ain " +
  "everything something anything nothing everyone someone anyone everyone nobody " +
  "when where what which how why who whom whose will would could should must may might before after then than also even still back " +
  "here there both most many much very well just like want wants wanted good best real true false null none some same such able " +
  "off out down away near far yet too via per etc yes please thanks thank sure okay " +
  "use used uses using skill skills agent agents code codebase file files run runs running work works working make makes made making help user users " +
  "name names description instructions instruction example examples command commands step steps tool tools task tasks " +
  "always never often sometimes each every more about through these those other new old need needs project projects repo repository " +
  "read reads write writes writing check checks checking add adds adding create creates created creating update updates updated updating change changes changed " +
  "path paths first last next prev previous latest recent follow follows based build builds built building find finds finding search " +
  "page pages main text data one two three non item items set sets get gets current time times existing exist exists " +
  "does done exact exactly without call calls called guide guides right left full turn turns reference references " +
  "install installed installing effect effects app apps origin disk line lines list show edit edits value values type types " +
  "state status config configuration session sessions default defaults output input error errors fix fixes fixed fixing test tests testing " +
  "remove delete keep take takes give gives let lets see try put way ways part parts case cases mode info note " +
  "rule rules doc docs spec plan issue issues branch commit push pull diff log logs start stop open close load loading save " +
  "copy move pass fail failed passing thread threads window screen view views button click form field fields label title " +
  "header footer body content block section group index key keys pair map array object string number boolean " +
  "function functions method methods class classes module modules package packages dependency dependencies import export return async await sync local remote global public private " +
  "static common shared core base root src dist dir folder format style styles option options flag flags arg args argument arguments " +
  "param params property properties asset assets access integration runner generate generated link links deep url json cli helper helpers " +
  "component components version versions development practice practices authoring resolve resolving " +
  "result results response request message messages event events action actions handler source target " +
  "active valid invalid empty clean simple basic quick fast slow high low large small long short today now already " +
  "instead rather across around between during within since until while though although because whether unless " +
  "however therefore otherwise actually really usually ensure avoid prefer include includes including support supports " +
  "provide provides require requires required allow allows enable disable handle handles apply applies match matches " +
  "report reports verify validate detect trigger triggers invoke invoked prompt prompts context model models " +
  "workflow workflows setup overview summary details usage web native github " +
  "improve improves improved improving implement implements implemented implementing missing purpose auto"
).split(" "));

function domainWords(text: string): Array<string> {
  return (text.toLowerCase().match(/[a-z][a-z0-9]{2,}/g) ?? []).filter((word) => !STOPWORDS.has(word));
}

function skillKeywords(name: string, path: string): Array<string> {
  const slug = new Set(domainWords(name));
  let text = "";
  try {
    const fd = openSync(path, "r");
    try {
      const buffer = Buffer.alloc(8 * 1024);
      const bytesRead = readSync(fd, buffer);
      text = redactText(buffer.toString("utf8", 0, bytesRead));
    } finally {
      closeSync(fd);
    }
  } catch {
    return [...slug];
  }
  const frontmatter = text.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  const metadata = frontmatter?.[1].match(/^(?:name|description|triggers?|tags?):.*(?:\r?\n[ \t]+.*)*/gim) ?? [];
  const metaWords = domainWords(metadata.join(" "));
  const words = new Set(metaWords);
  // Only fall back to title headings / opening summary when frontmatter lacks descriptive keywords
  if (words.size < 3) {
    const body = text.slice(frontmatter?.[0].length ?? 0);
    const headings = body.match(/^#{1,2}\s+.+/gm)?.slice(0, 4) ?? [];
    const leadLines = body
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#") && !line.startsWith("```"))
      .slice(0, 3);
    for (const word of domainWords([...headings, ...leadLines].join(" ").slice(0, 500))) {
      words.add(word);
    }
  }
  return [...slug, ...[...words].filter((word) => !slug.has(word)).slice(0, 12)];
}

function readShallowBoundaries(root: string): Set<string> {
  const boundaries = new Set<string>();
  const pathRes = spawnSync("git", ["-C", root, "rev-parse", "--git-path", "shallow"], {
    encoding: "utf8",
    shell: false,
    timeout: 2000,
  });
  if (pathRes.status !== 0 || !pathRes.stdout) {return boundaries;}
  const shallowPath = resolve(root, pathRes.stdout.trim());
  if (!existsSync(shallowPath)) {return boundaries;}
  try {
    const fd = openSync(shallowPath, "r");
    try {
      const buf = Buffer.alloc(64 * 1024);
      const bytes = readSync(fd, buf);
      for (const line of buf.toString("utf8", 0, bytes).split(/\r?\n/)) {
        const sha = line.trim();
        if (sha) {boundaries.add(sha);}
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    // ignore unreadable shallow file
  }
  return boundaries;
}

function discoverSkillAddedDates(root: string, existingRoots: ReadonlyArray<string>): Map<string, number> {
  const addedAt = new Map<string, number>();
  if (existingRoots.length === 0) {return addedAt;}
  const shallowBoundaries = readShallowBoundaries(root);
  const res = spawnSync(
    "git",
    ["-C", root, "log", "--diff-filter=A", "--relative", "--format=COMMIT %ct %H", "--name-only", "--", ...existingRoots],
    { encoding: "utf8", shell: false, timeout: 3000 },
  );
  if (res.status !== 0 || !res.stdout) {return addedAt;}
  let currentMs: number | undefined;
  for (const rawLine of res.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {continue;}
    if (line.startsWith("COMMIT ")) {
      const [, secStr, sha] = line.split(" ");
      const sec = Number.parseInt(secStr ?? "", 10);
      currentMs =
        sha && !shallowBoundaries.has(sha) && Number.isFinite(sec) && sec > 0
          ? sec * 1000
          : undefined;
      continue;
    }
    if (currentMs !== undefined) {
      const normalized = line.replaceAll("\\", "/");
      // git log runs newest-first; the first A entry is when the current copy of the file was added.
      if (!addedAt.has(normalized)) {
        addedAt.set(normalized, currentMs);
      }
    }
  }
  return addedAt;
}

/**
 * Discover repo-local installed skills (`SKILL.md` under standard skill directories).
 */
export function discoverInstalledRepoSkills(targetDir: string): Array<InstalledSkill> {
  const root = realpathSync(resolve(targetDir));
  const found = new Map<string, InstalledSkill>();
  const existingRoots = REPO_SKILL_ROOTS.filter((relBase) => existsSync(join(root, relBase)));
  const addedDates = discoverSkillAddedDates(root, existingRoots);

  for (const relBase of existingRoots) {
    const baseDir = join(root, relBase);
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
        if (!isContainedInRoot(root, real) || !statSync(real).isFile()) {continue;}
        const name = basename(dirname(skillFile)).toLowerCase();
        if (!found.has(name)) {
          const relPath = relative(root, skillFile);
          const normRel = relPath.replaceAll("\\", "/");
          const normReal = relative(root, real).replaceAll("\\", "/");
          const addedAtMs = addedDates.get(normRel) ?? addedDates.get(normReal);
          found.set(name, {
            name,
            path: relPath,
            keywords: skillKeywords(name, real),
            ...(addedAtMs !== undefined ? { addedAtMs } : null),
          });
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

type RetiredSkill = ModelShift["retired_skill_candidates"][number];

interface SessionIntent {
  text: string;
  terms: Set<string>;
}

function escapeRegExp(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

function sessionIntent(ep: TraceEpisode): SessionIntent {
  // Match strictly against validated user intent (non-instruction goal, user messages, user corrections)
  // so injected system instructions, skill directories, and generic tool stdout never trigger false gaps.
  const userMessages = ep.timeline_turns
    .filter((turn) => turn.role === "user" && turn.kind === "message")
    .map((turn) => turn.text);
  const trimmedGoal = ep.goal.trim();
  const safeGoal =
    trimmedGoal &&
    !isHarnessNoise(trimmedGoal) &&
    !/^diff --git /i.test(trimmedGoal) &&
    !(trimmedGoal.startsWith("{") && trimmedGoal.endsWith("}"))
      ? trimmedGoal
      : "";
  const text = [
    safeGoal,
    ...userMessages,
    ...ep.corrections.map((c) => c.user_correction),
  ].join(" ").toLowerCase();
  const terms = new Set(text.match(/[a-z0-9]+/g));
  for (const compound of text.match(/[a-z0-9]+(?:[-_.][a-z0-9]+)+/g) ?? []) {terms.add(compound);}
  return { text, terms };
}

function buildIntentIndex(episodes: Array<TraceEpisode>): {
  intents: Map<TraceEpisode, SessionIntent>;
  docFreq: Map<string, number>;
} {
  const intents = new Map<TraceEpisode, SessionIntent>();
  const docFreq = new Map<string, number>();
  for (const ep of episodes) {
    const intent = sessionIntent(ep);
    intents.set(ep, intent);
    for (const term of intent.terms) {
      docFreq.set(term, (docFreq.get(term) ?? 0) + 1);
    }
  }
  return { intents, docFreq };
}

function diagnoseUnusedSkill(
  installed: InstalledSkill,
  episodes: Array<TraceEpisode>,
  intents: Map<TraceEpisode, SessionIntent>,
  docFreq: Map<string, number>,
  retired?: RetiredSkill,
): UnusedSkillSignal {
  const { name, path, keywords } = installed;
  const lowerName = name.toLowerCase();
  const compound = /[-_.]/.test(lowerName) ? lowerName : "";
  const slugParts = lowerName.split(/[-_.]+/).filter((part) => part.length >= 2);
  const slugPhraseRe =
    slugParts.length >= 2
      ? new RegExp(`\\b${slugParts.map((part) => escapeRegExp(part)).join(String.raw`[\s_-]+`)}\\b`)
      : null;
  const distinctiveSingleName =
    slugParts.length === 1 && lowerName.length >= 5 && !STOPWORDS.has(lowerName) ? lowerName : "";

  // Drop background repo vocabulary that appears in >35% of intent-bearing sessions
  // (excluding empty-intent sessions so subagent/instruction-only traces don't inflate the denominator).
  const intentSessionCount = episodes.filter((ep) => (intents.get(ep)?.terms.size ?? 0) > 0).length;
  const maxDocFreq = intentSessionCount >= 6 ? Math.floor(intentSessionCount * 0.35) : intentSessionCount;
  const specificKeywords = keywords.filter((word) => (docFreq.get(word) ?? 0) <= maxDocFreq);
  const slugKeywords = new Set(domainWords(lowerName));
  const specificSlugKeywords = new Set(specificKeywords.filter((word) => slugKeywords.has(word)));
  const singleNameAllowed =
    distinctiveSingleName.length > 0 &&
    (intentSessionCount < 6 || (docFreq.get(distinctiveSingleName) ?? 0) <= Math.floor(intentSessionCount * 0.5));

  const hits = new Map<string, number>();
  let relevant = 0;
  let adverse = 0;
  for (const ep of episodes) {
    const intent = intents.get(ep) ?? sessionIntent(ep);
    intents.set(ep, intent);
    const { text, terms } = intent;
    const directHit =
      (compound.length > 0 && terms.has(compound)) ||
      (slugPhraseRe !== null && slugPhraseRe.test(text)) ||
      (singleNameAllowed && terms.has(distinctiveSingleName));
    const matches = specificKeywords.filter((word) => terms.has(word));
    // Require at least one distinctive slug term (unless the skill has no slug keywords)
    // so generic description overlap cannot trigger false gaps for an unrelated topic.
    const hasSlugAnchor =
      slugKeywords.size === 0 || matches.some((word) => specificSlugKeywords.has(word));
    if (!directHit && (matches.length < 2 || !hasSlugAnchor)) {continue;}
    relevant++;
    if (isAdverse(ep) || ep.error_count > 0 || ep.corrections.length > 0) {adverse++;}
    if (directHit) {hits.set(lowerName, (hits.get(lowerName) ?? 0) + 1);}
    for (const word of matches) {hits.set(word, (hits.get(word) ?? 0) + 1);}
  }
  const matched = [...hits].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([word]) => word);
  const evidence = {
    skill: name, path, sessions_checked: episodes.length, invocations: 0,
    relevant_sessions: relevant, relevant_adverse_sessions: adverse,
    prior_model_uses: retired?.older_sessions_with_skill ?? 0, matched_keywords: matched,
  };
  const isOneTimeSkill = ONE_TIME_SKILL_RE.test(lowerName);
  if (retired) {
    const hasIntentCorpus = intentSessionCount > 0;
    if (!hasIntentCorpus) {
      return {
        ...evidence, reason: "low_sample", recommended_action: "review",
        explanation: `Used in ${evidence.prior_model_uses} older-model sessions and 0 of ${episodes.length} ${retired.newest_family} sessions, but newer sessions had no readable user intent to verify domain relevance.`,
      };
    }
    if (relevant === 0) {
      const domainPreview = (specificKeywords.length > 0 ? specificKeywords : keywords).slice(0, 5);
      return {
        ...evidence, reason: "no_relevant_tasks", recommended_action: "keep_domain_specific",
        explanation: `Used in ${evidence.prior_model_uses} older-model sessions, but 0 of ${episodes.length} ${retired.newest_family} sessions matched the skill's domain [${domainPreview.join(", ") || name}].`,
      };
    }
    if (isOneTimeSkill && adverse < 2) {
      return {
        ...evidence, reason: "no_relevant_tasks", recommended_action: "keep_domain_specific",
        explanation: `One-time setup/migration skill — matched [${matched.join(", ") || name}] across ${relevant} session(s) with ${adverse} adverse; expected to stay idle once setup is complete.`,
      };
    }
    return {
      ...evidence, reason: "model_retired", recommended_action: "archive_or_prune",
      explanation: `Used in ${evidence.prior_model_uses} older-model sessions and 0 of ${episodes.length} sessions on ${retired.newest_family} despite ${relevant} relevant session(s).`,
    };
  }
  if (relevant >= 2) {
    if (isOneTimeSkill && adverse < 2) {
      return {
        ...evidence, reason: "no_relevant_tasks", recommended_action: "keep_domain_specific",
        explanation: `One-time setup/migration skill — matched [${matched.join(", ") || name}] across ${relevant} session(s) with ${adverse} adverse; expected to stay idle once setup is complete.`,
      };
    }
    return {
      ...evidence, reason: "trigger_gap", recommended_action: "improve_trigger",
      explanation: `${relevant} sessions matched [${matched.join(", ") || name}] (${adverse} with friction), but the skill never triggered.`,
    };
  }
  if ((specificKeywords.length >= 2 || compound.length > 0 || singleNameAllowed) && relevant === 0) {
    const domainPreview = (specificKeywords.length > 0 ? specificKeywords : keywords).slice(0, 5);
    return {
      ...evidence, reason: "no_relevant_tasks", recommended_action: "keep_domain_specific",
      explanation: isOneTimeSkill
        ? `One-time setup/migration skill — 0 of ${episodes.length} sessions required [${domainPreview.join(", ") || name}].`
        : `0 of ${episodes.length} sessions matched the skill's domain [${domainPreview.join(", ") || name}].`,
    };
  }
  return {
    ...evidence, reason: "low_sample", recommended_action: "review",
    explanation: `${relevant} of ${episodes.length} sessions matched the domain, leaving too little evidence to recommend pruning.`,
  };
}

function filterEpisodesSinceSkillAdded(
  episodes: Array<TraceEpisode>,
  addedAtMs?: number,
): Array<TraceEpisode> {
  if (addedAtMs === undefined || !Number.isFinite(addedAtMs) || addedAtMs <= 0) {
    return episodes;
  }
  return episodes.filter((ep) => {
    const ts = Date.parse(ep.timestamp);
    return !Number.isFinite(ts) || ts >= addedAtMs;
  });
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

  const { shift, retirements } = modelShift(episodes);
  const unusedSkills: Array<UnusedSkillSignal> = [];
  if (installedSkills.length && episodes.length >= minSessionsForUnused) {
    const invoked = new Set(episodes.flatMap((ep) => ep.skills_invoked.map((s) => s.toLowerCase())));
    const { intents, docFreq } = buildIntentIndex(episodes);
    for (const installed of installedSkills) {
      const name = installed.name.toLowerCase();
      // A retired skill has historical invocations by definition. Evaluate its zero-use
      // window only within the same repository and newest model family.
      const retired = retirements.find(({ candidate }) =>
        candidate.skill === name && candidate.newest_sessions >= minSessionsForUnused,
      );
      if (retired) {
        // Do not emit an unqualified repo-wide unused-skill signal if another current harness
        // still invokes this skill on the newest model family (it remains in model_shift.retired_skill_candidates).
        const retiredHarness = retired.current[0]?.harness;
        const invokedOnOtherCurrentHarness = episodes.some(
          (ep) =>
            ep.harness !== retiredHarness &&
            modelFamily(ep.model)?.family === retired.candidate.newest_family &&
            ep.skills_invoked.some((s) => s.toLowerCase() === name),
        );
        if (!invokedOnOtherCurrentHarness) {
          const retiredEligible = filterEpisodesSinceSkillAdded(retired.current, installed.addedAtMs);
          if (retiredEligible.length >= minSessionsForUnused) {
            const retiredIndex = buildIntentIndex(retiredEligible);
            unusedSkills.push(
              diagnoseUnusedSkill(installed, retiredEligible, retiredIndex.intents, retiredIndex.docFreq, retired.candidate),
            );
          }
        }
      } else if (!invoked.has(name)) {
        const eligible = filterEpisodesSinceSkillAdded(episodes, installed.addedAtMs);
        if (eligible.length < minSessionsForUnused) {continue;}
        const index = eligible.length === episodes.length ? { intents, docFreq } : buildIntentIndex(eligible);
        unusedSkills.push(diagnoseUnusedSkill(installed, eligible, index.intents, index.docFreq));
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
    model_shift: shift,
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
  const gemini = name.match(/^gemini-(\d+)(?:\.(\d+))?(?:-|$)/);
  if (gemini) {return { line: "gemini", family: gemini[0].replace(/-$/, "") };}
  return null;
}

function modelShift(episodes: Array<TraceEpisode>) {
  const totals = new Map<string, { family: string; harness: TraceEpisode["harness"]; rows: Array<TraceEpisode> }>();
  const cohorts = new Map<string, Map<string, Array<TraceEpisode>>>();
  let excluded = 0;
  for (const ep of episodes) {
    const model = modelFamily(ep.model);
    if (!model) {
      excluded++;
      continue;
    }
    const { line, family } = model;
    const totalKey = `${family}\0${ep.harness}`;
    const bucket = totals.get(totalKey);
    if (bucket) {bucket.rows.push(ep);}
    else {totals.set(totalKey, { family, harness: ep.harness, rows: [ep] });}
    if (!ep.project || ep.project === "unknown") {continue;}
    // Canonical project names bridge managed worktrees. Avoid combining
    // unrelated local directories with the same basename outside those layouts.
    // Scope cohorts by harness too so cross-harness differences aren't misread as model shift.
    const managed = MANAGED_WORKTREE_RE.test(ep.cwd);
    const key = JSON.stringify([ep.project, managed ? "" : ep.cwd, ep.harness, line]);
    const group = cohorts.get(key) ?? new Map<string, Array<TraceEpisode>>();
    cohorts.set(key, group);
    if (!group.has(family)) {group.set(family, []);}
    group.get(family)?.push(ep);
  }
  const families = [...totals.values()]
    .sort((a, b) => a.family.localeCompare(b.family, "en", { numeric: true }) || a.harness.localeCompare(b.harness))
    .map(({ family, harness, rows }) => {
      const rate = (predicate: (ep: TraceEpisode) => boolean) =>
        Math.round((10_000 * rows.filter(predicate).length) / rows.length) / 10_000;
      return {
        family,
        harness,
        telemetry_sparse: !rows.some((e) => e.skills_invoked.length),
        skill_sessions: rows.filter((e) => e.skills_invoked.length).length,
        sessions: rows.length,
        error_rate: rate((e) => e.error_count > 0),
        retry_loop_rate: rate((e) => e.retry_loops.length > 0),
        rollback_rate: rate((e) => e.rollback_events.length > 0),
      };
    });
  const retirements = retiredSkills(cohorts, families);
  const shift: ModelShift = {
    review_only: true, excluded_sessions: excluded, families,
    retired_skill_candidates: retirements.map(({ candidate }) => candidate),
  };
  return { shift, retirements };
}

function retiredSkills(cohorts: Map<string, Map<string, Array<TraceEpisode>>>, families: ModelShift["families"]) {
  const familyNames = [...new Set(families.map((f) => f.family))];
  const retirements: Array<{ candidate: RetiredSkill; current: Array<TraceEpisode> }> = [];
  for (const group of cohorts.values()) {
    const ordered = familyNames.filter((name) => group.has(name));
    const newest = ordered.pop();
    if (!newest || !ordered.length) {continue;}
    const current = group.get(newest) ?? [];
    if (current.length < 5) {continue;}
    const used = new Set(current.flatMap((e) => e.skills_invoked.map((s) => s.toLowerCase())));
    if (!used.size) {continue;}
    const counts = new Map<string, number>();
    for (const ep of ordered.flatMap((name) => group.get(name) ?? [])) {
      for (const skill of new Set(ep.skills_invoked.map((s) => s.toLowerCase())))
        {if (!used.has(skill)) {counts.set(skill, (counts.get(skill) ?? 0) + 1);}}
    }
    for (const [skill, older_sessions_with_skill] of counts) {
      if (older_sessions_with_skill >= 2) {
        const candidate = {
          project: current[0].project,
          skill,
          older_sessions_with_skill,
          newest_family: newest,
          newest_sessions: current.length,
        };
        retirements.push({ candidate, current });
      }
    }
  }
  retirements.sort(
    ({ candidate: a }, { candidate: b }) =>
      b.older_sessions_with_skill - a.older_sessions_with_skill ||
      a.project.localeCompare(b.project) ||
      a.skill.localeCompare(b.skill),
  );
  return retirements;
}
