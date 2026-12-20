export type PreservationSurface = "skill" | "description" | "body" | "agents_md" | "lint_config";
export type PreservationFailure =
  | "body_too_small"
  | "numbered_procedure_removed"
  | "quoted_phrase_removed"
  | "distinctive_intro_removed"
  | "frontmatter_corrupted";

export type PreservationResult = { ok: true } | { ok: false; failure: { code: PreservationFailure } };

function words(text: string): Array<string> {
  return text.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'_-]*/gu) ?? [];
}

function normalized(text: string): string {
  return text.trim().toLowerCase().replaceAll(/\s+/g, " ");
}

// Accept plain, quoted and indented block scalars. Fail closed on ambiguous
// metadata instead of trying to evaluate YAML tags, aliases or collections.
function scalar(text: string): string | undefined {
  const value = text.trim();
  if (/^[|>][-+]?[ \t]*\n/.test(value)) {return value.slice(value.indexOf("\n")).trim();}
  if (value.startsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(value);
      return typeof parsed === "string" ? parsed.trim() : undefined;
    } catch {
      return undefined;
    }
  }
  if (value.startsWith("'")) {return /^'(?:[^']|'')*'$/.test(value) ? value.slice(1, -1).replaceAll("''", "'").trim() : undefined;}
  const plain = value.replace(/\s+#.*$/, "").trim();
  return /^(?:null|true|false|~|[+-]?\d+(?:\.\d+)?)$|^[-?](?:\s|$)|^[!&*#|>@%[\]{}]|:(?:\s|$)|\n/i.test(plain) ? undefined : plain;
}

function skillParts(content: string) {
  const header = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(content);
  if (!header) {return undefined;}
  const fields = header[1].replaceAll("\r\n", "\n");
  const names = [...fields.matchAll(/^name:[ \t]+(.+)$/gm)];
  const descriptions = [...fields.matchAll(/^description:[ \t]+(.*(?:\n[ \t]+.*)*)/gm)];
  if (names.length !== 1 || descriptions.length !== 1) {return undefined;}
  const name = scalar(names[0][1]);
  const description = scalar(descriptions[0][1]);
  const metadata = fields.replace(descriptions[0][0], "description:");
  if (!name || !description || /^\s*(?:name|description):\s*$/m.test(fields)) {return undefined;}
  return { name, description, metadata, body: content.slice(header[0].length) };
}

function removedIntro(original: string, proposed: string): boolean {
  const intro = original.trim().split(/\n\s*\n/)[0];
  const tokens = words(intro);
  if (tokens.length < 5) {return false;}
  const important = new Set(tokens.filter((word) => word.length >= 4 && !/^(?:this|that|when|with|from|your|into|have|only)$/.test(word)));
  const retained = new Set(words(proposed));
  return important.size > 0 && [...important].filter((word) => retained.has(word)).length / important.size < 0.35;
}

const steps = (text: string) => text.match(/^\s*\d+[a-z]?[.)]\s+/gim)?.length ?? 0;

function checkText(surface: PreservationSurface, original: string, proposed: string): PreservationFailure | undefined {
  const before = steps(original);
  if (before >= 2 && steps(proposed) < Math.ceil(before / 2)) {return "numbered_procedure_removed";}
  if (proposed.includes("[CODE_BLOCK_OMITTED]") && !original.includes("[CODE_BLOCK_OMITTED]")) {
    return "quoted_phrase_removed";
  }
  const size = words(original).length;
  const remaining = words(proposed).length;
  if (!proposed.trim() || (size >= 40 && remaining < size * 0.55) || (size >= 5 && remaining < 2)) {
    return "body_too_small";
  }
  const clean = normalized(proposed);
  for (const match of original.matchAll(/"([^"\n]+)"|`([^`\n]+)`|“([^”\n]+)”/g)) {
    const phrase = normalized(match[1] ?? match[2] ?? match[3]);
    if (surface === "lint_config" && /^(?:warn|error|off)$/.test(phrase)) {continue;}
    if (phrase && !clean.includes(phrase)) {return "quoted_phrase_removed";}
  }
  if (surface !== "lint_config" && removedIntro(original, proposed)) {return "distinctive_intro_removed";}
  return undefined;
}

export function checkSurfacePreservation(input: {
  surface: PreservationSurface;
  originalContent: string;
  proposedContent: string;
}): PreservationResult {
  const { surface, originalContent, proposedContent } = input;
  let code: PreservationFailure | undefined;
  if (surface === "skill") {
    const original = skillParts(originalContent);
    const proposed = skillParts(proposedContent);
    if (!original || !proposed || original.name !== proposed.name || original.metadata !== proposed.metadata) {
      code = "frontmatter_corrupted";
    } else {
      code = checkText("description", original.description, proposed.description) ??
        checkText("body", original.body, proposed.body);
    }
  } else {
    code = checkText(surface, originalContent, proposedContent);
  }
  return code ? { ok: false, failure: { code } } : { ok: true };
}

export function computeNonDominatedFrontier<T>(
  candidates: ReadonlyArray<T>, dominates: (a: T, b: T) => boolean,
): Array<T> {
  return candidates.filter((candidate) => !candidates.some((other) => dominates(other, candidate)));
}

export interface CandidateScores {
  holdout_pass_rate: number;
  calibration_pass_rate: number;
  zero_regressions: boolean;
  efficiency_score: number;
}

export function selectParetoCandidate<T extends CandidateScores>(candidates: ReadonlyArray<T>): T | undefined {
  const scores = (candidate: T) => [Number(candidate.zero_regressions), candidate.holdout_pass_rate,
    candidate.calibration_pass_rate, candidate.efficiency_score];
  const frontier = computeNonDominatedFrontier(candidates, (a, b) => {
    const left = scores(a);
    const right = scores(b);
    return left.every((value, i) => value >= right[i]) && left.some((value, i) => value > right[i]);
  });
  // Stable priority among incomparable candidates. Never trade a regression for speed.
  return frontier.sort((a, b) => Number(b.zero_regressions) - Number(a.zero_regressions) ||
    b.holdout_pass_rate - a.holdout_pass_rate || b.calibration_pass_rate - a.calibration_pass_rate ||
    b.efficiency_score - a.efficiency_score)[0];
}

export function evaluateStoppingCriteria(
  currentPassRate: number, previousPassRates: ReadonlyArray<number>, iterationCount: number, maxIterations: number,
) {
  if (currentPassRate >= 0.95) {return { shouldStop: true, reason: "converged" };}
  if (iterationCount >= maxIterations) {return { shouldStop: true, reason: "max_iterations" };}
  const recent = [...previousPassRates.slice(-2), currentPassRate];
  if (recent.length === 3 && Math.max(...recent) - Math.min(...recent) < 0.01 - Number.EPSILON) {
    return { shouldStop: true, reason: "plateau" };
  }
  return { shouldStop: false, reason: "continue" };
}

export interface VerifierControl {
  kind: "known_good" | "known_failure" | "adversarial";
  accepted: boolean;
}

export function validateVerifierControls(controls: ReadonlyArray<VerifierControl>) {
  const blockers: Array<string> = [];
  for (const kind of ["known_good", "known_failure", "adversarial"]) {
    const group = controls.filter((control) => control.kind === kind);
    if (group.length === 0) {blockers.push(`missing_${kind}`);}
    else if (group.some((control) => control.accepted !== (kind === "known_good"))) {
      blockers.push(`invalid_${kind}`);
    }
  }
  return { ok: blockers.length === 0, blockers };
}
