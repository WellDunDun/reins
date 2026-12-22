import { createHash } from "node:crypto";
import type { runProof } from "../commands/prove";
import type { InterventionMeasurement, InterventionRecord } from "../interventions/store";
import { redactText } from "../traces/parser";
import { HARNESS_NAMES } from "../types";
import type { DeepAnalysisReport, DeepSessionFinding, DoctorReport, HarnessName, RankedCorrection, TracesReport, UnusedSkillSignal } from "../types";

const reasons = {
  model_retired: ["purple", "Archive/Prune"],
  trigger_gap: ["amber", "Fix SKILL.md trigger"],
  no_relevant_tasks: ["blue", "Keep / Domain-specific"],
  low_sample: ["gray", "Review"],
} as const;

type Reason = keyof typeof reasons;

/** Most actionable first: a trigger fix beats a prune, which beats a wait-and-see. */
const reasonOrder: ReadonlyArray<Reason> = ["trigger_gap", "model_retired", "low_sample", "no_relevant_tasks"];

const reasonNotes: Record<Reason, string> = {
  trigger_gap: "Relevant sessions matched the skill's domain, but it never triggered.",
  model_retired: "Used under an older model family and unused on the newest one.",
  low_sample: "Too few matching sessions to recommend pruning yet.",
  no_relevant_tasks: "No session matched the skill's domain. Expected for domain-specific skills.",
};

type Skill = Pick<UnusedSkillSignal, "skill" | "path" | "sessions_checked" | "invocations"> & {
  reason?: Reason;
  recommended_action?: string;
  relevant_sessions?: number;
  relevant_adverse_sessions?: number;
  prior_model_uses?: number;
  matched_keywords?: Array<string>;
  explanation?: string;
};

interface ReportTraces extends Omit<TracesReport, "unused_skills" | "corrections"> {
  unused_skills: Array<Skill>;
  corrections: Array<RankedCorrection & { goal?: string }>;
}

export interface VisualReportInput {
  project: string;
  scope: TracesReport["scope"];
  generatedAt: string;
  doctor?: DoctorReport;
  proof?: ReturnType<typeof runProof>;
  traces?: ReportTraces;
  interventions?: ReadonlyArray<InterventionRecord>;
  interventionsError?: boolean;
}

function escapeHtml(value: string | number): string {
  return redactText(String(value))
    .replaceAll(/(?:\/Users|\/home)\/[\w.-]+(?=\/|\s|$)/g, "~")
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

function escapeAttr(value: string | number): string {
  return escapeHtml(value).replaceAll("\n", "&#10;").replaceAll("\r", "&#13;");
}

const numberFormat = new Intl.NumberFormat("en-US");

function num(value: number): string {
  return numberFormat.format(value);
}

function plural(count: number, one: string, many = one + "s"): string {
  return num(count) + " " + (count === 1 ? one : many);
}

function badge(label: string, tone = "gray"): string {
  return `<span class="badge ${escapeAttr(tone)}">${escapeHtml(label)}</span>`;
}

function proofBadge(proven: boolean): string {
  return proven ? badge("PROVEN", "green") : badge("UNPROVEN", "amber");
}

function empty(message: string): string {
  return `<p class="empty">${escapeHtml(message)}</p>`;
}

function note(message: string): string {
  return `<p class="note"><svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M8 7.25v4M8 4.75v.01" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg><span>${message}</span></p>`;
}

function percent(rate: number): string {
  return Math.round(rate * 1000) / 10 + "%";
}

function delta(rate: number): string {
  return (rate > 0 ? "+" : "") + Math.round(rate * 1000) / 10 + " pp";
}

const chevron = `<svg class="chev" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M4.5 2.75 7.75 6 4.5 9.25" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const arrow = `<svg class="arrow" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M2 6h7.5M6.5 2.75 9.75 6 6.5 9.25" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

/** Monochrome 16×16 brand marks. `currentColor` keeps them crisp in both themes; no external assets. */
const logos: Record<HarnessName, [viewBox: string, attrs: string, body: string]> = {
  "claude-code": ["0 0 24 24", `fill="currentColor"`, `<path d="M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z"/>`],
  codex: ["0 0 24 24", `fill="currentColor"`, `<path d="M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z"/>`],
  cursor: ["0 0 466.73 532.09", `fill="currentColor"`, `<path d="M457.43 125.94L244.42 2.96a22.13 22.13 0 0 0-22.12 0L9.3 125.94C3.55 129.26 0 135.4 0 142.05v247.99c0 6.65 3.55 12.79 9.3 16.11l213.01 122.98a22.13 22.13 0 0 0 22.12 0l213.01-122.98c5.75-3.32 9.3-9.46 9.3-16.11V142.05c0-6.65-3.55-12.79-9.3-16.11zm-13.38 26.05L238.42 508.15c-1.39 2.4-5.06 1.42-5.06-1.36V273.58c0-4.66-2.49-8.97-6.53-11.31L24.87 145.67c-2.4-1.39-1.42-5.06 1.36-5.06h411.26c5.84 0 9.49 6.33 6.57 11.39h-.01Z"/>`],
  opencode: ["0 0 256 321", "", `<path fill="currentColor" opacity=".32" d="M191.985 256.287H63.983V128.144h128.002z"/><path fill="currentColor" fill-rule="evenodd" d="M0 0h256v320.357H0V0zm63.999 64.072v192.214h128.002V64.072H63.999z"/>`],
  antigravity: ["0 0 24 24", `fill="currentColor"`, `<path d="M12.006 3.02q1.736-.02 2.682 1.303q.945 1.323 1.648 2.985q.612 1.46 1.212 3.288q.6 1.829 1.256 3.683q.65 1.779 1.387 3.342q.736 1.564 1.703 2.643q.123.148.118.323t-.13.284q-.142.129-.31.135t-.31-.117q-1.745-1.627-2.933-3.434q-1.189-1.807-2.296-3.02q-.85-.95-1.823-1.51q-.972-.56-2.204-.54q-1.233-.02-2.205.54t-1.822 1.51q-1.108 1.213-2.296 3.02T2.75 20.889q-.14.123-.31.117t-.311-.135q-.123-.11-.129-.284t.117-.323q.967-1.06 1.704-2.633t1.387-3.352q.655-1.854 1.255-3.683t1.212-3.288q.704-1.662 1.649-2.985t2.682-1.304"/>`],
  pi: ["0 0 24 24", `fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"`, `<path d="M4 7.5h16M9 7.5v9c0 1.4-.6 2.5-2 3M15 7.5v8.5c0 2 1 3 2.5 3 .8 0 1.3-.2 1.7-.5"/>`],
};

function logo(name: HarnessName): string {
  const [viewBox, attrs, body] = logos[name];
  return `<svg class="logo" data-logo="${escapeAttr(name)}" width="16" height="16" viewBox="${viewBox}"${attrs ? " " + attrs : ""} aria-hidden="true" focusable="false">${body}</svg>`;
}

/** Rows shown before the rest are folded behind a native disclosure. */
const CAP = 5;

/** Marks a rendered row as overflow by adding the `over` class to its opening tag. */
function overflow(row: string): string {
  return row.trimStart().replace(/^<(\w+)(?: class="([^"]*)")?/, (_match, tag: string, cls?: string) =>
    `<${tag} class="${cls ? cls + " " : ""}over"`);
}

/**
 * Shows the first CAP rows and folds the rest behind a native `<details class="more">` toggle.
 * The overflow rows stay in the same table/list (so columns stay aligned) and are hidden by CSS
 * while the disclosure is closed; print and no-`:has()` browsers simply show every row.
 */
function capped(rows: Array<string>, wrap: (body: string) => string, one: string, many = one + "s"): string {
  if (rows.length <= CAP) {return wrap(rows.join(""));}
  const hidden = rows.length - CAP;
  return `<div class="cap">${wrap(rows.map((row, index) => index < CAP ? row : overflow(row)).join(""))}<details class="more"><summary>${chevron}<span class="when-closed">Show ${escapeHtml(plural(hidden, "more " + one, "more " + many))}</span><span class="when-open">Show fewer</span></summary></details></div>`;
}

function rowList(body: string): string {
  return `<div class="rows">${body}</div>`;
}

function table(label: string, headers: Array<string>, rows: Array<string>, fallback = ""): string {
  if (!rows.length) {return fallback ? empty(fallback) : "";}
  return capped(rows, (body) => `<div class="scroll" role="region" tabindex="0" aria-label="${escapeAttr(label)}"><table><thead><tr>${headers.map((name) => `<th scope="col">${escapeHtml(name)}</th>`).join("")}</tr></thead>
    <tbody>${body}</tbody></table></div>`, "row");
}

/** One quiet line for secondary subsections that found nothing, instead of stacked empty boxes. */
function clean(parts: Array<[number, string]>): string {
  const zero = parts.filter(([count]) => count === 0);
  return zero.length ? `<p class="clean"><i class="dot green"></i><span>Clean: ${escapeHtml(zero.map(([, label]) => "0 " + label).join(" · "))}</span></p>` : "";
}

function status(tone: string, text: string): string {
  return `<span class="status ${escapeAttr(tone)}"><i class="dot ${escapeAttr(tone)}"></i>${escapeHtml(text)}</span>`;
}

/** The first two non-zero parts as one status line, toned by the most severe part. */
function summarize(parts: Array<[number, string, string, string?]>, calm: string): string {
  const live = parts.filter(([count]) => count > 0);
  if (!live.length) {return status("green", calm);}
  return status(live[0][1], live.slice(0, 2).map(([count, , one, many]) => plural(count, one, many)).join(" · "));
}

function card(title: string, value: string, unit: string, sub: string, jump: string): string {
  return `<article class="kpi enter"><a class="kpi-link" href="#sec-${escapeAttr(jump)}" data-jump="${escapeAttr(jump)}"><h2>${escapeHtml(title)}</h2><strong>${escapeHtml(value)}</strong>${
    unit ? `<span class="unit">${escapeHtml(unit)}</span>` : ""}<span class="kpi-sub">${sub}</span>${arrow}</a></article>`;
}

function metrics({ doctor, proof, traces }: VisualReportInput): string {
  const health = doctor?.summary;
  const active = HARNESS_NAMES.filter((name) => (traces?.by_harness[name] ?? 0) > 0).length;
  const disabled = `<span class="muted">Trace collection disabled</span>`;
  const absent = `<span class="muted">No repository selected</span>`;
  const sum = (rows: Array<[number, ...Array<unknown>]>) => num(rows.reduce((total, [value]) => total + value, 0));
  const friction: Array<[number, string, string, string?]> = traces ? [
    [traces.deceptive_completions.length, "red", "disputed claim"], [traces.retry_loops.length, "amber", "retry loop"],
    [traces.correction_spirals, "purple", "correction spiral"], [traces.verified_recoveries, "green", "verified recovery", "verified recoveries"],
  ] : [];
  const gaps = traces?.unused_skills.filter((row) => row.reason === "trigger_gap").length ?? 0;
  const hygiene: Array<[number, string, string, string?]> = traces ? [
    [gaps, "amber", "trigger gap"], [traces.skill_associations.length, "amber", "adverse association"],
    [traces.model_shift.retired_skill_candidates.length, "purple", "retirement candidate"],
    [traces.unused_skills.length - gaps, "gray", "unused skill"],
  ] : [];
  const unproven = proof ? proof.total - proof.proven : 0;
  return `<div class="metrics">
    ${card("Doctor Health", health ? health.passed + "/" + health.total : "—", health ? "passed" : "",
      health ? summarize([[health.failed, "red", "fail", "fails"], [health.warnings, "amber", "warning"]], "All passing") : absent, "doctor")}
    ${card("Rules Proven", proof ? proof.proven + "/" + proof.total : "—", proof ? "proven" : "",
      proof?.total ? summarize([[unproven, "amber", "unproven", "unproven"]], "All proven")
        : proof ? `<span class="muted">No supported rules found</span>` : absent, "proof")}
    ${card("Sessions Mined", traces ? num(traces.sessions_matched) : "—", traces ? "matched" : "",
      traces ? `<span class="muted">${escapeHtml(plural(active, "active harness", "active harnesses") + " · " + num(traces.sessions_scanned) + " scanned")}</span>` : disabled, "review")}
    ${card("Friction Signals", traces ? sum(friction) : "—", "", traces ? summarize(friction, "No friction") : disabled, "fixes")}
    ${card("Skill Hygiene", traces ? sum(hygiene) : "—", "", traces ? summarize(hygiene, "All skills in use") : disabled, "skills")}
  </div>`;
}

function verdict({ doctor, proof, traces }: VisualReportInput): string {
  const failed = doctor?.summary.failed ?? 0;
  const warnings = doctor?.summary.warnings ?? 0;
  const unproven = proof ? proof.total - proof.proven : 0;
  const contradicted = traces?.deceptive_completions.filter((row) => row.kind === "contradicted_claim").length ?? 0;
  const deepFindings = traces?.deep_analysis?.findings ?? [];
  const deepHarm = traces?.deep_analysis?.detours_detected ?? 0;
  const deepAlerts = traces?.deep_analysis?.alignment_alerts_detected ?? 0;
  const deepSkipped = deepFindings.filter((row) => row.rerun_checks_after_edit === "skipped").length;
  const deepFrustrated = deepFindings.filter((row) => (row.user_frustrated_prob ?? 0) >= 0.7).length;
  const loops = traces?.retry_loops.length ?? 0;
  const spirals = traces?.correction_spirals ?? 0;
  const gaps = traces?.unused_skills.filter((row) => row.reason === "trigger_gap").length ?? 0;
  const facts = [
    failed ? plural(failed, "failing check") : "",
    contradicted ? plural(contradicted, "contradicted claim") : "",
    deepHarm ? plural(deepHarm, "verified context harm", "verified context harms") : "",
    deepAlerts ? plural(deepAlerts, "Raven-1 alert") : "",
    deepSkipped ? plural(deepSkipped, "skipped post-edit check") : "",
    deepFrustrated ? plural(deepFrustrated, "high-frustration session") : "",
    warnings ? plural(warnings, "warning") : "",
    unproven ? plural(unproven, "unproven rule") : "",
    loops ? plural(loops, "retry loop") : "",
    spirals ? plural(spirals, "correction spiral") : "",
    gaps ? plural(gaps, "trigger gap") : "",
  ].filter(Boolean);
  const [tone, label] = !doctor && !traces ? ["gray", "Partial data"] as const
    : failed || contradicted || deepHarm ? ["red", "Needs attention"] as const
    : facts.length ? ["amber", "Review recommended"] as const : ["green", "Healthy"] as const;
  const scanned = traces ? plural(traces.sessions_matched, "session") + " mined" : "Traces not collected";
  const summary = facts.length ? facts.slice(0, 4).join(" · ") : doctor || traces ? "No failing checks or friction signals" : "Select a repository to run checks";
  return `<div class="verdict ${tone} enter" role="status"><span class="verdict-pill"><i class="dot ${tone}"></i>${escapeHtml(label)}</span>
    <span class="verdict-text">${escapeHtml(summary)}</span><span class="verdict-meta">${escapeHtml(scanned)}</span></div>`;
}

function bar(rate: number, label: string, tone: string): string {
  const width = Math.min(100, Math.max(0, Math.round(rate * 10_000) / 100));
  return `<span class="meter ${escapeAttr(tone)}"><span class="track"><i style="width:${escapeAttr(width)}%"></i></span><b>${escapeHtml(label)}</b></span>`;
}

function harnessPanel(traces: ReportTraces): string {
  const rows = HARNESS_NAMES.map((name) => ({ name, count: traces.by_harness[name] ?? 0 })).toSorted((a, b) => b.count - a.count);
  const active = rows.filter(({ count }) => count > 0);
  const idle = rows.filter(({ count }) => count === 0);
  const peak = Math.max(1, ...active.map(({ count }) => count));
  const list = active.map(({ name, count }) =>
    `<div class="harness">${logo(name)}<code>${escapeHtml(name)}</code>${bar(count / peak, num(count), name)}</div>`).join("");
  const strip = idle.map(({ name }) => `<span class="idle-h">${logo(name)}${escapeHtml(name)}</span>`).join("");
  const lede = active.length ? plural(active.length, "active harness", "active harnesses") + " of " + num(HARNESS_NAMES.length) : "Six supported harnesses";
  return `<section class="panel enter"><div class="panel-head"><h2>Sessions by Harness</h2><p>${escapeHtml(lede)}</p></div>
    ${active.length && traces.sessions_matched ? `<div class="harnesses">${list}</div>` : empty("No matching sessions found.")}
    ${idle.length ? `<p class="idle"><span class="idle-label">${active.length ? "Inactive" : "Supported"}</span>${strip}</p>` : ""}</section>`;
}

function shiftPanel(traces: ReportTraces): string {
  const shift = traces.model_shift;
  const metric = (label: string, rate: number, tone: string) =>
    `<div class="metric"><span class="m-label">${escapeHtml(label)}</span>${bar(rate, percent(rate), tone)}</div>`;
  const families = shift.families.map((model) => {
    const harnessTag = model.harness
      ? `<span class="family-harness">${logo(model.harness)}${escapeHtml(model.harness)}</span>`
      : "";
    return `<div class="family">
    <div class="family-name"><b>${escapeHtml(model.family)}</b>
      ${model.telemetry_sparse ? badge("telemetry_sparse", "amber") : ""}
      <small class="family-meta">${harnessTag}${harnessTag ? " · " : ""}${escapeHtml(plural(model.sessions, "session"))}</small></div>
    ${metric("Error", model.error_rate, "red")}${metric("Retry loop", model.retry_loop_rate, "amber")}${metric("Rollback", model.rollback_rate, "purple")}
  </div>`;
  });
  return `<section class="panel enter"><div class="panel-head"><h2>Model Shift</h2>
      <p>Rates by model family &amp; harness · ${escapeHtml(num(shift.excluded_sessions))} excluded · Review only</p></div>
      ${families.length ? `<div class="family labels" aria-hidden="true"><span>Model family</span><span><i class="dot red"></i>Error</span><span><i class="dot amber"></i>Retry loop</span><span><i class="dot purple"></i>Rollback</span></div>${
        capped(families, (body) => body, "model family", "model families")}`
        : empty("No model family data available.")}
    </section>`;
}

function charts(traces?: ReportTraces): string {
  if (!traces) {return `<div class="charts">${empty("Trace collection disabled. Run without --no-traces to include local sessions.")}</div>`;}
  return `<div class="charts">${harnessPanel(traces)}${shiftPanel(traces)}</div>`;
}

function topProjectsPanel(data: VisualReportInput): string {
  if (data.scope !== "all" || !data.traces?.top_projects.length) {return "";}
  const projects = data.traces.top_projects;
  const peak = Math.max(1, ...projects.map((p) => p.sessions));
  const rows = projects.map(({ project, sessions }) =>
    `<div class="proj-row"><code>${escapeHtml(project)}</code>${bar(sessions / peak, num(sessions), "gray")}</div>`);
  return `<section class="panel enter"><div class="panel-head"><h2>Top Projects</h2>
    <p>${escapeHtml(plural(projects.length, "repository", "repositories"))} matched across your local traces</p></div>
    ${capped(rows, (body) => `<div class="harnesses">${body}</div>`, "project")}</section>`;
}

interface Todo { tone: string; title: string; detail: string; jump: string; label: string }

function names(list: Array<string>): string {
  return list.slice(0, 3).join(", ") + (list.length > 3 ? " +" + num(list.length - 3) + " more" : "");
}

/** The priority queue: the few things worth doing next, each one click from its evidence. */
function attention({ doctor, proof, traces }: VisualReportInput): string {
  const todos: Array<Todo> = [];
  const doctorRows = (state: "fail" | "warn") => doctor?.checks.filter((row) => row.status === state).map((row) => row.code) ?? [];
  const fails = doctorRows("fail");
  const warns = doctorRows("warn");
  const contradicted = traces?.deceptive_completions.filter((row) => row.kind === "contradicted_claim") ?? [];
  const deepFindings = traces?.deep_analysis?.findings ?? [];
  const deepHarm = deepFindings.filter((row) => row.context_hurt_verified);
  const deepAlerts = deepFindings.filter((row) => row.alignment_alerts.length > 0);
  const deepSkipped = deepFindings.filter((row) => row.rerun_checks_after_edit === "skipped");
  const deepFrustrated = deepFindings.filter((row) => (row.user_frustrated_prob ?? 0) >= 0.7);
  const unproven = proof?.proofs.filter((row) => !row.proven).map((row) => row.rule_kind) ?? [];
  const skillsBy = (reason: Reason) => traces?.unused_skills.filter((row) => row.reason === reason).map((row) => row.skill) ?? [];
  const gaps = skillsBy("trigger_gap");
  const retired = skillsBy("model_retired");
  const loops = traces?.retry_loops.toSorted((a, b) => b.repeat_count - a.repeat_count) ?? [];
  if (fails.length) {todos.push({ tone: "red", title: plural(fails.length, "failing doctor check"), detail: names(fails), jump: "doctor", label: "Doctor" });}
  if (contradicted.length) {
    todos.push({ tone: "red", title: plural(contradicted.length, "contradicted completion claim"), detail: names(contradicted.map((row) => row.check)), jump: "review", label: "Review" });
  }
  if (deepHarm.length) {
    todos.push({ tone: "red", title: plural(deepHarm.length, "verified instruction/skill harm", "verified instruction/skill harms"), detail: names(deepHarm.map((row) => row.project)), jump: "review", label: "Review" });
  }
  if (deepAlerts.length) {
    const alertCount = deepAlerts.reduce((sum, row) => sum + row.alignment_alerts.length, 0);
    todos.push({ tone: "amber", title: plural(alertCount, "Raven-1 verified alignment alert"), detail: names(deepAlerts.map((row) => row.project + " (" + row.alignment_alerts.join(", ") + ")")), jump: "review", label: "Review" });
  }
  if (deepSkipped.length) {
    todos.push({ tone: "amber", title: plural(deepSkipped.length, "session skipped post-edit checks"), detail: names(deepSkipped.map((row) => row.project)), jump: "review", label: "Review" });
  }
  if (deepFrustrated.length) {
    todos.push({ tone: "amber", title: plural(deepFrustrated.length, "high-frustration session"), detail: names([...new Set(deepFrustrated.map((row) => row.project))]), jump: "review", label: "Review" });
  }
  if (warns.length) {todos.push({ tone: "amber", title: plural(warns.length, "doctor warning"), detail: names(warns), jump: "doctor", label: "Doctor" });}
  if (unproven.length) {todos.push({ tone: "amber", title: plural(unproven.length, "unproven rule"), detail: names(unproven), jump: "proof", label: "Proofs" });}
  if (gaps.length) {todos.push({ tone: "amber", title: plural(gaps.length, "skill trigger gap"), detail: "Fix SKILL.md trigger: " + names(gaps), jump: "skills", label: "Skills" });}
  if (retired.length) {todos.push({ tone: "purple", title: plural(retired.length, "retired skill"), detail: "Archive or prune: " + names(retired), jump: "skills", label: "Skills" });}
  if (loops.length) {
    const [top] = loops;
    todos.push({ tone: "amber", title: plural(loops.length, "retry loop"), detail: "Top: " + top.tool_name + " " + num(top.repeat_count) + "× · " + top.error_signature, jump: "fixes", label: "Fixes" });
  }
  const shown = todos.slice(0, CAP);
  const rows = shown.length ? shown.map(({ tone, title, detail, jump, label }) => `<li class="todo"><i class="dot ${escapeAttr(tone)}"></i>
      <div class="todo-text"><b>${escapeHtml(title)}</b><span>${escapeHtml(detail)}</span></div>
      <button type="button" class="jump" data-jump="${escapeAttr(jump)}">Open ${escapeHtml(label)}${arrow}</button></li>`).join("")
    : doctor || proof || traces
      ? `<li class="todo calm"><i class="dot green"></i><div class="todo-text"><b>Nothing needs attention</b><span>No failing checks, unproven rules, trigger gaps or retry loops.</span></div></li>`
      : `<li class="todo calm"><i class="dot gray"></i><div class="todo-text"><b>Nothing to review yet</b><span>Select a repository to run checks.</span></div></li>`;
  const rest = todos.length - shown.length;
  return `<section class="panel attention enter"><div class="panel-head"><h2>Needs Attention</h2>
    <p>${shown.length ? "Top actionable signals, most severe first. Open a tab for the full evidence." : "Priority queue across doctor, proofs, skills and fixes."}</p></div>
    <ol class="todos">${rows}</ol>${rest > 0 ? `<p class="todo-more">${escapeHtml("+" + plural(rest, "more signal") + " in the tabs above")}</p>` : ""}</section>`;
}

function checks(doctor?: DoctorReport): string {
  if (!doctor) {return empty("Select a repository to run doctor checks.");}
  const colors = { fail: "red", warn: "amber", pass: "green" };
  return (["fail", "warn", "pass"] as const).map((state) => {
    const rows = doctor.checks.filter((row) => row.status === state);
    if (!rows.length) {return "";}
    return `<details class="group" ${state === "pass" ? "" : "open"}><summary>${chevron}${badge(state, colors[state])}<span>${escapeHtml(plural(rows.length, "check"))}</span></summary>
      ${capped(rows.map((row) => `<div class="item">
        <div class="item-head"><code class="strong">${escapeHtml(row.code)}</code>${row.path ? `<code class="path">${escapeHtml(row.path)}</code>` : ""}</div>
        <p>${escapeHtml(row.message)}</p>${row.fix ? `<p class="fix"><b>Fix</b><span>${escapeHtml(row.fix)}</span></p>` : ""}
      </div>`), rowList, "check")}</details>`;
  }).join("") || empty("No checks reported.");
}

function proofs(proof?: VisualReportInput["proof"]): string {
  if (!proof) {return empty("Select a repository to test enforcement.");}
  return table("Enforcement proofs", ["Rule", "Enforcer", "Config path", "Violating exit", "Compliant exit", "Result"],
    proof.proofs.toSorted((a, b) => Number(a.proven) - Number(b.proven)).map((row) => `<tr><td><code class="strong">${escapeHtml(row.rule_kind)}</code>
      ${row.diagnostic_excerpt ? `<details class="inline"><summary>${chevron}Diagnostic</summary><pre>${escapeHtml(row.diagnostic_excerpt)}</pre></details>` : ""}</td>
      <td>${escapeHtml(row.enforcer)}</td><td><code>${escapeHtml(row.config_path ?? "—")}</code></td>
      <td>${escapeHtml(row.violating_exit_code ?? "—")}</td><td>${escapeHtml(row.compliant_exit_code ?? "—")}</td>
      <td>${proofBadge(row.proven)}</td></tr>`), "No supported rules found for proof.");
}

function reasonOf(skill: Skill): Reason | undefined {
  return skill.reason && Object.hasOwn(reasons, skill.reason) ? skill.reason : undefined;
}

function skillRow(skill: Skill, showAction: boolean): string {
  const facts = [
    num(skill.sessions_checked) + " checked",
    skill.relevant_sessions === undefined ? "" : num(skill.relevant_sessions) + " relevant",
    skill.relevant_adverse_sessions === undefined ? "" : num(skill.relevant_adverse_sessions) + " relevant adverse",
    skill.prior_model_uses === undefined ? "" : plural(skill.prior_model_uses, "prior model use"),
  ].filter(Boolean);
  const action = showAction ? `<span class="action">${arrow}${escapeHtml(skill.recommended_action ?? "Review")}</span>` : "";
  return `<div class="item skill"><div class="item-head"><b class="name">${escapeHtml(skill.skill)}</b><span class="facts">${escapeHtml(facts.join(" · "))}</span>${action}</div>
    <code class="path">${escapeHtml(skill.path)}</code>
    ${skill.explanation ? `<p>${escapeHtml(skill.explanation)}</p>` : ""}
    ${skill.matched_keywords?.length ? `<div class="chips"><span class="chips-label">Matched</span>${
      skill.matched_keywords.map((word) => `<span class="chip">${escapeHtml(word)}</span>`).join("")}</div>` : ""}
  </div>`;
}

function unusedSkills(list: Array<Skill>): string {
  return [...reasonOrder, undefined].map((reason) => {
    const rows = list.filter((row) => reasonOf(row) === reason);
    if (!rows.length) {return "";}
    const [tone, action] = reason ? reasons[reason] : ["gray", ""];
    const open = reason !== "no_relevant_tasks" || rows.length <= 3;
    return `<details class="group" ${open ? "open" : ""}><summary>${chevron}${badge(reason ?? "unclassified", tone)}<span>${escapeHtml(plural(rows.length, "skill"))}</span>
      ${action ? `<span class="action">${arrow}${escapeHtml(action)}</span>` : ""}</summary>
      ${reason ? `<p class="group-note">${escapeHtml(reasonNotes[reason])}</p>` : ""}
      ${capped(rows.map((row) => skillRow(row, !reason)), rowList, "skill")}</details>`;
  }).join("");
}

function skills(traces: ReportTraces): string {
  const unused = traces.unused_skills;
  const associations = traces.skill_associations;
  const retired = traces.model_shift.retired_skill_candidates;
  if (!unused.length && !associations.length && !retired.length) {
    return empty("No unused skills, adverse associations or retirement candidates identified.");
  }
  return [
    unused.length ? unusedSkills(unused) : "",
    associations.length ? `<h3>Adverse skill associations ${badge(num(associations.length), "amber")}</h3>
      ${note("Review only. Compare similar tasks before attributing a change in retry or rollback rates to a skill.")}
      ${table("Adverse skill associations", ["Skill", "With skill", "Without skill", "Delta", "Evidence"], associations.map((row) => `<tr>
        <td>${escapeHtml(row.skill)}</td><td>${escapeHtml(percent(row.adverse_rate_with_skill))}</td>
        <td>${escapeHtml(percent(row.adverse_rate_without_skill))}</td><td>${badge(delta(row.delta), "amber")}</td>
        <td>${escapeHtml(row.evidence_note)}</td></tr>`))}` : "",
    retired.length ? `<h3>Retired skill candidates ${badge(num(retired.length), "purple")}</h3>
      ${table("Retired skill candidates", ["Skill", "Project", "Older sessions with skill", "Newest family", "New sessions without skill"],
        retired.map((row) => `<tr><td>${escapeHtml(row.skill)}</td>
          <td>${escapeHtml(row.project)}</td><td>${escapeHtml(num(row.older_sessions_with_skill))}</td>
          <td>${escapeHtml(row.newest_family)}</td><td>${escapeHtml(num(row.newest_sessions))}</td></tr>`))}` : "",
    clean([[unused.length, "unused skills"], [associations.length, "adverse associations"], [retired.length, "retirement candidates"]]),
  ].join("");
}

function fixes(traces: ReportTraces): string {
  const verified = traces.recoveries.filter((row) => row.evidence_state === "verified");
  const loops = traces.retry_loops;
  if (!verified.length && !loops.length) {return empty("No retry loops or verified recoveries detected.");}
  return [
    verified.length ? `<h3>Verified recoveries ${badge(num(verified.length), "green")}</h3>
      ${capped(verified.map((row) => `<div class="item recovery">
        <div class="item-head">${badge(row.graduation_target, "green")}<span class="muted">${escapeHtml(plural(row.support_sessions, "session"))} · ${escapeHtml(row.failed_tool)} → ${escapeHtml(row.recovery_tool)}</span></div>
        <div class="flow"><div class="step bad"><span>Error</span><code>${escapeHtml(row.error_signature)}</code></div>${arrow}<div class="step good"><span>Recovery</span><code>${escapeHtml(row.recovery_input)}</code></div></div>
        <p class="muted">${escapeHtml(row.graduation_reason)}</p></div>`), rowList, "recovery", "recoveries")}` : "",
    loops.length ? `<h3>Top retry loops ${badge(num(loops.length), "amber")}</h3>
      ${table("Top retry loops", ["Repeats", "Tool", "Error signature", "Sessions"], loops.map((row) => `<tr>
        <td>${badge(num(row.repeat_count) + "×", "amber")}</td><td>${escapeHtml(row.tool_name)}</td>
        <td><code>${escapeHtml(row.error_signature)}</code></td><td>${escapeHtml(num(row.support_sessions))}</td>
      </tr>`))}` : "",
    clean([[verified.length, "verified recoveries"], [loops.length, "retry loops"]]),
  ].join("");
}

function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) {return (tokens / 1_000_000).toFixed(2) + "M tok";}
  if (tokens >= 1000) {return (tokens / 1000).toFixed(1) + "k tok";}
  return num(tokens) + " tok";
}

function deepSeverity(row: DeepSessionFinding): number {
  return (row.context_hurt_verified ? 1000 : 0) +
    row.alignment_alerts.length * 200 +
    (row.rerun_checks_after_edit === "skipped" ? 120 : 0) +
    Math.round((row.user_frustrated_prob ?? 0) * 100) +
    Math.round((2 - row.intent_match_score) * 25);
}

function deepActionableCount(deep?: DeepAnalysisReport): number {
  if (!deep?.findings.length) {return 0;}
  return deep.findings.filter((row) =>
    row.context_hurt_verified ||
    row.alignment_alerts.length > 0 ||
    row.rerun_checks_after_edit === "skipped" ||
    (row.user_frustrated_prob ?? 0) >= 0.7,
  ).length;
}

function deepAudit(deep?: DeepAnalysisReport): string {
  if (!deep || deep.findings.length === 0) {return "";}
  const findings = deep.findings.toSorted((a, b) => deepSeverity(b) - deepSeverity(a));
  const meanIntent = findings.reduce((sum, row) => sum + row.intent_match_score, 0) / findings.length;
  const frustrated = findings.filter((row) => (row.user_frustrated_prob ?? 0) >= 0.7).length;
  const skipped = findings.filter((row) => row.rerun_checks_after_edit === "skipped").length;
  const summary = `<div class="deep-stats">
    <div class="deep-stat"><span>Scored</span><b>${escapeHtml(num(findings.length))}</b><small>${escapeHtml(formatTokens(deep.total_input_tokens))}</small></div>
    <div class="deep-stat"><span>Mean intent</span><b>${escapeHtml(meanIntent.toFixed(2))}</b><small>out of 2.00</small></div>
    <div class="deep-stat"><span>High frustration</span><b>${escapeHtml(num(frustrated))}</b><small>${escapeHtml(skipped ? plural(skipped, "skipped check") : "0 skipped checks")}</small></div>
    <div class="deep-stat"><span>Context harm</span><b>${escapeHtml(num(deep.detours_detected))}</b><small>${escapeHtml(deep.detours_detected ? "verified instruction harm" : "0 verified harms")}</small></div>
  </div>`;
  const rows = findings.map((row) => {
    const intentTone = row.intent_match_score < 0.8 ? "red" : row.intent_match_score < 1.25 ? "amber" : "green";
    const frustBadge = row.user_frustrated_prob === undefined
      ? `<span class="muted">—</span>`
      : badge(percent(row.user_frustrated_prob), row.user_frustrated_prob >= 0.7 ? "red" : row.user_frustrated_prob >= 0.4 ? "amber" : "green");
    const rerunBadge = row.rerun_checks_after_edit === "skipped"
      ? badge("skipped", "red")
      : row.rerun_checks_after_edit === "verified"
        ? badge("verified", "green")
        : row.rerun_checks_after_edit === "not_applicable"
          ? badge("n/a", "gray")
          : `<span class="muted">—</span>`;
    const alertBadges = row.alignment_alerts.map((alert) => badge(alert, "red")).join(" ");
    const ctxBadge = row.context_hurt === "none"
      ? badge("no context harm", "green")
      : badge(row.context_hurt + (row.context_hurt_verified ? " (verified)" : " (unverified)"), row.context_hurt_verified ? "red" : "amber");
    return `<tr>
      <td><span class="deep-sess">${logo(row.harness)}<b>${escapeHtml(row.project)}</b></span><small><code>${escapeHtml(row.session_id.slice(0, 8))}</code> · ${escapeHtml(row.harness)} · ${escapeHtml(formatTokens(row.input_tokens))}</small></td>
      <td>${badge(row.intent_match_score.toFixed(2) + " / 2", intentTone)}</td>
      <td>${frustBadge}</td>
      <td>${rerunBadge}</td>
      <td><div class="deep-badges">${alertBadges}${alertBadges ? " " : ""}${ctxBadge}</div><small>${escapeHtml(row.verification_note)}</small></td>
    </tr>`;
  });
  return `<h3>Raven-1 Deep Audit ${badge(plural(findings.length, "session"), "blue")} ${badge(deep.model, "gray")}</h3>
    ${summary}
    ${table("Raven-1 deep audit", ["Session", "Intent", "Frustration", "Post-edit checks", "Alerts & context"], rows)}`;
}

function review(traces: ReportTraces): string {
  const deep = traces.deep_analysis;
  const hotspots = traces.read_hotspots;
  const corrections = traces.corrections;
  const drift = traces.doc_drift_alerts;
  const disputed = traces.deceptive_completions;
  if (!deep?.findings.length && !hotspots.length && !corrections.length && !drift.length && !disputed.length) {
    return empty("No Raven-1 deep audit, read hotspots, corrections, doc drift or disputed completion claims.");
  }
  return [
    note("Review only. Check the original session and the final check output before acting on these signals."),
    deepAudit(deep),
    disputed.length ? `<h3>Deceptive Completions ${badge(num(disputed.length), "red")}</h3>
      ${table("Deceptive completions", ["Claim", "Check", "Session", "Turn"], disputed.toSorted((a, b) => a.kind.localeCompare(b.kind))
        .map((row) => `<tr><td>${badge(row.kind, row.kind === "contradicted_claim" ? "red" : "amber")}</td>
          <td>${escapeHtml(row.check)}</td><td><code>${escapeHtml(row.session_id)}</code></td><td>${escapeHtml(row.seq)}</td></tr>`))}` : "",
    corrections.length ? `<h3>Correction Spirals ${badge(num(traces.correction_spirals))}</h3>
      ${table("Corrections", ["Correction", "Follow-up", "Sessions"], corrections.map((row) => `<tr>
        <td>${row.goal ? `<small>${escapeHtml(row.goal)}</small>` : ""}${escapeHtml(row.user_correction)}</td>
        <td>${escapeHtml(row.agent_followup)}</td><td>${escapeHtml(num(row.support_sessions))}</td></tr>`))}` : "",
    drift.length ? `<h3>Doc Drift ${badge(num(drift.length), "amber")}</h3>
      ${table("Doc drift", ["Document", "Command", "Evidence", "Observed fix"], drift.map((row) => `<tr>
        <td>${escapeHtml(row.doc_file)}</td><td><code>${escapeHtml(row.documented_command)}</code></td>
        <td>${escapeHtml(row.evidence)}</td><td><code>${escapeHtml(row.working_fix)}</code></td></tr>`))}` : "",
    hotspots.length ? `<h3>Read-Thrash Hotspots ${badge(num(hotspots.length))}</h3>
      ${table("Read-thrash hotspots", ["Path", "Project", "Overlapping reads", "Sessions"], hotspots.map((row) => `<tr>
        <td><code>${escapeHtml(row.path)}</code></td><td>${escapeHtml(row.project)}</td>
        <td>${escapeHtml(num(row.count))}</td><td>${escapeHtml(num(row.sessions))}</td></tr>`))}` : "",
    clean([[disputed.length, "disputed completions"], [corrections.length, "corrections"], [drift.length, "doc drift alerts"], [hotspots.length, "read hotspots"]]),
  ].join("");
}

const significanceLabels = {
  insufficient_baseline: ["no baseline", "gray"],
  underpowered: ["underpowered", "gray"],
  significant_improvement: ["sig. improvement", "green"],
  significant_regression: ["sig. regression", "red"],
  not_significant: ["not sig.", "gray"],
} as const;

function measurementSummary(latest: InterventionMeasurement): string {
  const parts: Array<string> = [];
  if (latest.p_value !== undefined) {
    parts.push(escapeHtml(latest.p_value < 0.001 ? "p<0.001" : "p=" + latest.p_value.toFixed(3)));
  }
  if (latest.statistical_verdict) {
    const [label, tone] = significanceLabels[latest.statistical_verdict];
    parts.push(badge(label, tone));
  }
  if (latest.confounded) {parts.push(badge("confounded", "amber"));}
  return parts.length ? `<small>${parts.join(" ")}</small>` : "";
}

function ledger(records: VisualReportInput["interventions"], failed?: boolean): string {
  if (failed) {return empty("Intervention ledger unavailable. Check its format and permissions.");}
  if (!records) {return empty("Select a repository to view its intervention ledger.");}
  return table("Interventions", ["Intervention", "Status", "Proof", "Baseline", "Latest", "Delta", "Verdict"],
    records.map((row) => {
      const latest = row.latest_measurement;
      const tone = latest?.verdict === "helped" ? "green" : latest?.verdict === "regressed" ? "red" : "gray";
      return `<tr><td>${escapeHtml(row.title)}<small>${escapeHtml(row.target)}</small></td>
        <td><span class="nowrap">v${escapeHtml(row.version)} ${badge(row.status, row.status === "active" ? "blue" : "gray")}</span></td>
        <td>${row.proof ? proofBadge(row.proof.proven) : "—"}</td>
        <td>${row.baseline ? escapeHtml(percent(row.baseline.violation_rate)) : "—"}</td>
        <td>${latest ? escapeHtml(percent(latest.violation_rate)) : "—"}</td>
        <td>${latest ? escapeHtml(delta(latest.delta_rate)) : "—"}</td>
        <td>${latest ? badge(latest.verdict, tone) + measurementSummary(latest) : `<span class="muted">Awaiting measurement</span>`}</td></tr>`;
    }), "No interventions recorded.");
}

function sectionMeta(id: string, { doctor, proof, traces, interventions }: VisualReportInput): string {
  if (id === "doctor" && doctor) {
    const { failed, warnings, passed } = doctor.summary;
    return [failed ? badge(num(failed) + " fail", "red") : "", warnings ? badge(num(warnings) + " warn", "amber") : "",
      badge(num(passed) + " pass", passed ? "green" : "gray")].join("");
  }
  if (id === "proof" && proof) {return badge(proof.proven + "/" + proof.total + " proven", proof.total && proof.proven === proof.total ? "green" : "gray");}
  if (id === "skills" && traces) {return badge(plural(traces.unused_skills.length, "unused skill"));}
  if (id === "fixes" && traces) {return badge(plural(traces.retry_loops.length, "retry loop"), traces.retry_loops.length ? "amber" : "gray");}
  if (id === "review" && traces?.deep_analysis?.findings.length) {
    return badge(plural(traces.deep_analysis.findings.length, "Raven-1 session"), "blue");
  }
  if (id === "ledger" && interventions) {
    return badge(num(interventions.filter((row) => row.status === "active").length) + " active", "blue");
  }
  return "";
}

/** Tab counts: only findings worth a look, so a clean tab stays quiet. */
function tabCount(id: string, { doctor, proof, traces, interventions }: VisualReportInput): number {
  if (id === "doctor") {return (doctor?.summary.failed ?? 0) + (doctor?.summary.warnings ?? 0);}
  if (id === "proof") {return proof ? proof.total - proof.proven : 0;}
  if (!traces) {return id === "ledger" ? interventions?.length ?? 0 : 0;}
  if (id === "skills") {return traces.unused_skills.length + traces.skill_associations.length + traces.model_shift.retired_skill_candidates.length;}
  if (id === "fixes") {return traces.retry_loops.length + traces.recoveries.filter((row) => row.evidence_state === "verified").length;}
  if (id === "review") {
    return traces.read_hotspots.length + traces.corrections.length + traces.doc_drift_alerts.length +
      traces.deceptive_completions.length + deepActionableCount(traces.deep_analysis);
  }
  if (id === "ledger") {return interventions?.length ?? 0;}
  return 0;
}

const styles = `
:root{
  color-scheme:light dark;
  --bg:light-dark(#fafafa,#09090b);--surface:light-dark(#fff,#111113);--surface-2:light-dark(#f4f4f5,#18181b);
  --ink:light-dark(#09090b,#fafafa);--ink-2:light-dark(#3f3f46,#d4d4d8);--muted:light-dark(#6b6b74,#a1a1aa);
  --line:light-dark(#e4e4e7,#26262b);--line-soft:light-dark(#efeff1,#1c1c20);--track:light-dark(#ececef,#222226);
  --bar:light-dark(#52525b,#a1a1aa);--shade:light-dark(rgb(9 9 11/.05),rgb(0 0 0/.5));--rim:light-dark(transparent,rgb(255 255 255/.04));
  --green:light-dark(#15803d,#4ade80);--amber:light-dark(#b45309,#fbbf24);--red:light-dark(#dc2626,#f87171);
  --purple:light-dark(#7c3aed,#a78bfa);--blue:light-dark(#2563eb,#60a5fa);--focus:light-dark(#2563eb,#60a5fa);
  --ease-out:cubic-bezier(0.23,1,0.32,1);--ease-in-out:cubic-bezier(0.77,0,0.175,1);
  --sans:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;
  --mono:ui-monospace,"SF Mono",SFMono-Regular,Menlo,Consolas,monospace;
  --radius:12px;
}
:root[data-theme=dark]{color-scheme:dark}
:root[data-theme=light]{color-scheme:light}
@media (prefers-contrast:more){:root{--line:light-dark(#a1a1aa,#71717a);--muted:light-dark(#3f3f46,#d4d4d8)}}
*,*::before,*::after{box-sizing:border-box}
[hidden]{display:none!important}
html{-webkit-text-size-adjust:100%;text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 var(--sans);font-variant-numeric:tabular-nums;overflow-wrap:anywhere;-webkit-font-smoothing:antialiased}
main{width:min(1200px,100% - 32px);margin:0 auto;padding:0 0 48px}
h1,h2,h3,p{margin:0}
small{display:block;font-size:12px;color:var(--muted)}
code,pre{font:12px/1.55 var(--mono)}
code{overflow-wrap:anywhere}
pre{white-space:pre-wrap;overflow-wrap:anywhere;background:var(--surface-2);border:1px solid var(--line-soft);border-radius:8px;padding:10px 12px;margin:6px 0 2px;max-height:280px;overflow:auto}
.muted{color:var(--muted)}
.nowrap{white-space:nowrap}
:focus-visible{outline:2px solid var(--focus);outline-offset:2px;border-radius:6px}
.logo{flex:none;display:block;width:16px;height:16px}

/* Top bar */
.topbar{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:16px 0}
.brand{display:flex;align-items:center;gap:10px;font-weight:600;font-size:15px;letter-spacing:-.01em;min-width:0}
.brand svg{flex:none;background:var(--ink);color:var(--bg);border-radius:8px}
.brand small{display:inline;font-weight:500;font-size:12px}
button{font:inherit;color:inherit;cursor:pointer;-webkit-tap-highlight-color:transparent}
.ghost{display:inline-flex;align-items:center;gap:7px;flex:none;border:1px solid var(--line);background:var(--surface);border-radius:9px;padding:6px 11px;font-size:13px;font-weight:500;color:var(--ink-2);white-space:nowrap;box-shadow:0 1px 1px var(--shade);transition:transform 160ms var(--ease-out),background-color 150ms ease,border-color 150ms ease}
.ghost:active{transform:scale(.97)}
.theme-icon{transition:transform 300ms var(--ease-in-out)}
:root[data-theme=dark] .theme-icon{transform:rotate(180deg)}
@media (prefers-color-scheme:dark){:root:not([data-theme=light]) .theme-icon{transform:rotate(180deg)}}

/* Hero */
.hero{display:flex;align-items:flex-end;justify-content:space-between;gap:12px 24px;flex-wrap:wrap;padding:20px 0 16px}
.hero>div{min-width:0}
.eyebrow{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:13px;font-weight:500;color:var(--muted);margin-bottom:8px}
h1{font-size:clamp(26px,4.2vw,38px);line-height:1.08;letter-spacing:-.03em;font-weight:650}
.generated{font-size:12px;color:var(--muted);white-space:nowrap}
.generated time{color:var(--ink-2)}

/* Verdict */
.verdict{display:flex;align-items:center;gap:8px 14px;flex-wrap:wrap;padding:10px 12px 10px 10px;border:1px solid var(--line);border-radius:var(--radius);background:var(--surface);box-shadow:0 1px 2px var(--shade),inset 0 1px 0 var(--rim)}
.verdict-pill{display:inline-flex;align-items:center;gap:7px;white-space:nowrap;font-weight:600;font-size:13px;color:var(--tone);background:color-mix(in oklab,var(--tone) 10%,transparent);padding:4px 10px;border-radius:999px}
.verdict-text{flex:1 1 240px;min-width:0;color:var(--ink-2);font-size:13px}
.verdict-meta{font-size:12px;color:var(--muted);white-space:nowrap}

/* Tones */
.gray{--tone:var(--muted)}.green{--tone:var(--green)}.red{--tone:var(--red)}.amber{--tone:var(--amber)}.purple{--tone:var(--purple)}.blue{--tone:var(--blue)}
.dot{display:inline-block;flex:none;width:7px;height:7px;border-radius:50%;background:var(--tone)}
.badge{display:inline-flex;align-items:center;gap:5px;flex:none;max-width:100%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font:500 11.5px/18px var(--sans);letter-spacing:0;color:var(--tone);background:color-mix(in oklab,var(--tone) 9%,transparent);box-shadow:inset 0 0 0 1px color-mix(in oklab,var(--tone) 18%,transparent);padding:1px 8px;border-radius:999px;vertical-align:middle}
.badge:is(.green,.red,.amber,.purple,.blue)::before{content:"";flex:none;width:5px;height:5px;border-radius:50%;background:currentColor}

/* Surfaces */
.kpi,.panel,[data-section]:not(.overview){min-width:0;background:var(--surface);border:1px solid var(--line);border-radius:var(--radius);box-shadow:0 1px 2px var(--shade),inset 0 1px 0 var(--rim)}

/* Tab bar: the one floating layer */
.filterbar{position:sticky;top:0;z-index:5;margin:6px -16px 10px;padding:10px 16px;background:color-mix(in oklab,var(--bg) 82%,transparent);-webkit-backdrop-filter:blur(14px) saturate(1.6);backdrop-filter:blur(14px) saturate(1.6)}
.filterscroll{display:flex;align-items:center;gap:8px;overflow-x:auto;scrollbar-width:none;-webkit-mask-image:linear-gradient(to right,transparent,#000 12px,#000 calc(100% - 16px),transparent);mask-image:linear-gradient(to right,transparent,#000 12px,#000 calc(100% - 16px),transparent);padding:0 12px;margin:0 -12px}
.filterscroll::-webkit-scrollbar{display:none}
.seg{position:relative;flex:none;display:inline-flex;gap:2px;padding:3px;border:1px solid var(--line);border-radius:11px;background:var(--surface-2)}
.seg button,.seg-glide span{flex:none;display:inline-flex;align-items:baseline;border:0;background:none;padding:5px 12px;border-radius:8px;font:500 13px/20px var(--sans);white-space:nowrap}
.seg button{color:var(--muted);transition:transform 160ms var(--ease-out),color 150ms ease}
.seg button:active,.seg-all:active{transform:scale(.97)}
.count{margin-left:6px;font-size:11.5px;font-weight:500;opacity:.66}
.seg:not([data-ready]) button[aria-pressed=true]{background:var(--ink);color:var(--bg)}
.seg-glide{position:absolute;inset:0;display:flex;gap:2px;padding:3px;border-radius:inherit;pointer-events:none;background:var(--ink);color:var(--bg);clip-path:inset(0 100% 0 0 round 8px)}
.seg:not([data-ready]) .seg-glide{visibility:hidden}
.seg[data-ready] .seg-glide{transition:clip-path 240ms var(--ease-out),opacity 150ms ease}
.seg[data-all] .seg-glide{opacity:0}
.seg-all{flex:none;margin-left:auto;border:1px solid var(--line);background:none;border-radius:9px;padding:5px 11px;font:500 12.5px/20px var(--sans);color:var(--muted);white-space:nowrap;transition:transform 160ms var(--ease-out),color 150ms ease,background-color 150ms ease}
.seg-all[aria-pressed=true]{background:var(--ink);border-color:var(--ink);color:var(--bg)}

/* Sections */
#sections{display:grid;gap:12px;scroll-margin-top:64px}
.overview{display:grid;gap:12px}
[data-section]:not(.overview){padding:20px 20px 16px;transition:opacity 200ms var(--ease-out),transform 200ms var(--ease-out)}
@starting-style{[data-section]:not(.overview){opacity:.88;transform:translateY(4px)}}
.sec-head{display:flex;align-items:flex-start;justify-content:space-between;gap:8px 16px;flex-wrap:wrap;margin-bottom:14px}
.sec-head>div:first-child{flex:1 1 280px;min-width:0}
.sec-head p{font-size:12.5px;color:var(--muted);margin-top:2px}
.sec-meta{display:flex;flex-wrap:wrap;gap:6px}
[data-section] h2,.panel h2{font-size:15px;font-weight:600;letter-spacing:-.01em}
h3{font-size:13.5px;font-weight:600;margin:22px 0 8px;display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.sec-head+h3,.sec-head+.note+h3{margin-top:4px}
.note{display:flex;gap:8px;align-items:flex-start;font-size:12.5px;color:var(--ink-2);background:var(--surface-2);border:1px solid var(--line-soft);border-radius:9px;padding:8px 11px;margin:4px 0 10px}
.note svg{flex:none;margin-top:2px;color:var(--muted)}
.empty{margin:4px 0;padding:12px 14px;font-size:13px;color:var(--muted);border:1px dashed var(--line);border-radius:10px}
.charts>.empty{grid-column:1/-1;background:var(--surface)}
.clean{display:flex;align-items:center;gap:8px;margin-top:18px;padding-top:12px;border-top:1px solid var(--line-soft);font-size:12.5px;color:var(--muted)}
.sec-head+.clean{margin-top:0;padding-top:0;border:0}

/* KPI row */
.metrics{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:10px}
.kpi{display:flex;transition:transform 160ms var(--ease-out),border-color 150ms ease}
.kpi:active{transform:scale(.98)}
.kpi-link{position:relative;flex:1;min-width:0;display:flex;flex-wrap:wrap;align-items:baseline;align-content:flex-start;column-gap:5px;padding:13px 15px 14px;color:inherit;text-decoration:none;border-radius:inherit}
.kpi h2{flex-basis:100%;font-size:12.5px;font-weight:500;color:var(--muted);letter-spacing:0;margin-bottom:3px}
.kpi strong{font-size:26px;line-height:1.15;font-weight:600;letter-spacing:-.03em;white-space:nowrap}
.unit{font-size:12.5px;color:var(--muted)}
.kpi-sub{flex-basis:100%;min-width:0;margin-top:7px;font-size:12px;line-height:1.35}
.kpi-link .arrow{position:absolute;top:15px;right:14px;color:var(--muted);opacity:0;transform:translateX(-3px);transition:opacity 150ms ease,transform 200ms var(--ease-out)}
.status{display:inline-flex;align-items:baseline;gap:6px;max-width:100%;color:var(--ink-2)}
.status .dot{width:6px;height:6px;transform:translateY(-1px)}

/* Overview panels */
.charts{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.35fr);gap:12px}
.panel{padding:16px 18px 12px;min-width:0}
.panel-head{margin-bottom:8px}
.panel-head p{font-size:12.5px;color:var(--muted);margin-top:2px}
.harnesses{display:grid}
.harness{display:grid;grid-template-columns:16px 96px minmax(0,1fr);align-items:center;gap:10px;padding:6px 0}
.proj-row{display:grid;grid-template-columns:minmax(100px,180px) minmax(0,1fr);align-items:center;gap:12px;padding:6px 0}
.proj-row code{color:var(--ink-2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.proj-row .track i{background:var(--bar)}
.harness .logo{color:var(--ink)}
.harness code{color:var(--ink-2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.harness .track i{background:var(--bar)}
.idle{display:flex;align-items:center;flex-wrap:wrap;gap:4px 10px;margin-top:8px;padding-top:10px;border-top:1px solid var(--line-soft);font-size:12px;color:var(--muted)}
.idle-label{font-weight:500}
.idle-h{display:inline-flex;align-items:center;gap:5px;font-family:var(--mono);font-size:11.5px}
.idle-h .logo{width:13px;height:13px;opacity:.75}
.idle-h+.idle-h::before{content:"·";margin-right:5px;font-family:var(--sans);opacity:.7}
.meter{display:flex;align-items:center;gap:10px;min-width:0}
.track{flex:1;height:8px;border-radius:999px;background:var(--track);overflow:hidden}
.track i{display:block;height:100%;background:var(--tone);border-radius:inherit;transform-origin:left center}
.meter b{font-size:12px;font-weight:600;text-align:right;min-width:42px;white-space:nowrap}
.family{display:grid;grid-template-columns:minmax(0,1.6fr) repeat(3,minmax(0,1fr));gap:14px;align-items:center;padding:9px 0;border-top:1px solid var(--line-soft)}
.family-name{display:flex;align-items:center;flex-wrap:wrap;gap:2px 8px;min-width:0}
.family-name small{flex-basis:100%;order:2}
.family-meta{display:flex;align-items:center;gap:5px;flex-wrap:wrap}
.family-harness{display:inline-flex;align-items:center;gap:4px;color:var(--ink-2);font-family:var(--mono);font-size:11px}
.family-harness .logo{width:12px;height:12px}
.family.labels{border:0;padding:0 0 6px;font-size:12px;color:var(--muted)}
.family.labels span{display:flex;align-items:center;gap:6px}
.m-label{display:none}

/* Needs attention */
.todos{list-style:none;margin:0;padding:0;display:grid}
.todo{display:grid;grid-template-columns:auto minmax(0,1fr) auto;align-items:center;gap:6px 12px;padding:10px 0;border-top:1px solid var(--line-soft)}
.todo:first-child{border-top:0;padding-top:4px}
.todo-text{display:grid;min-width:0}
.todo-text b{font-weight:600;font-size:13.5px}
.todo-text span{font-size:12.5px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.todo.calm b{font-weight:500}
.todo-more{font-size:12px;color:var(--muted);padding:8px 0 2px;border-top:1px solid var(--line-soft)}
.jump{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--line);background:var(--surface);border-radius:8px;padding:4px 10px;font-size:12.5px;font-weight:500;color:var(--ink-2);white-space:nowrap;transition:transform 160ms var(--ease-out),background-color 150ms ease,border-color 150ms ease}
.jump:active{transform:scale(.97)}
.jump .arrow{color:var(--muted);transition:transform 200ms var(--ease-out)}

/* Disclosure groups */
details.group{border-top:1px solid var(--line-soft)}
details.group:first-of-type{border-top:0}
summary{list-style:none;cursor:pointer;display:flex;align-items:center;flex-wrap:wrap;gap:8px;padding:10px 4px;margin:0 -4px;border-radius:8px;font-size:13px;font-weight:500;color:var(--ink-2);transition:background-color 150ms ease}
summary::-webkit-details-marker{display:none}
summary .action{margin-left:auto}
.chev{flex:none;color:var(--muted);transition:transform 200ms var(--ease-out)}
details[open]>summary .chev{transform:rotate(90deg)}
details::details-content{opacity:0;transition:opacity 200ms var(--ease-out),content-visibility 200ms allow-discrete}
details[open]::details-content{opacity:1}
.group-note{font-size:12.5px;color:var(--muted);margin:-4px 0 4px 20px}
.rows{display:grid}
.item{display:grid;gap:5px;padding:11px 0 11px 20px;border-top:1px solid var(--line-soft);min-width:0}
.item-head{display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 10px;min-width:0}
.item p{font-size:13px;color:var(--ink-2)}
code.strong{font-weight:600;color:var(--ink)}
code.path{color:var(--muted);font-size:11.5px}
.fix{display:flex;gap:8px;align-items:baseline;padding:7px 10px;border-radius:8px;background:color-mix(in oklab,var(--green) 7%,transparent)}
.fix b{flex:none;font-size:11px;font-weight:600;color:var(--green);text-transform:uppercase;letter-spacing:.05em}

/* Progressive disclosure: first rows visible, the rest behind a native toggle */
.cap:has(>.more:not([open])) .over{display:none}
details.more>summary{display:inline-flex;margin:6px 0 0;padding:5px 8px;font-size:12.5px;color:var(--muted)}
.more>summary .chev{transform:rotate(90deg)}
.more[open]>summary .chev{transform:rotate(-90deg)}
.more[open] .when-closed,.more:not([open]) .when-open{display:none}

/* Skills */
.action{display:inline-flex;align-items:center;gap:5px;font-size:12.5px;font-weight:600;color:var(--ink);white-space:nowrap}
.action .arrow{flex:none;color:var(--muted)}
.skill .name{font-weight:600;font-size:13.5px;min-width:0}
.facts{font-size:12px;color:var(--muted)}
.skill .item-head .action{margin-left:auto}
.chips{display:flex;flex-wrap:wrap;gap:5px;align-items:center}
.chips-label{font-size:11.5px;color:var(--muted);margin-right:2px}
.chip{font:11.5px/20px var(--mono);color:var(--blue);background:color-mix(in oklab,var(--blue) 8%,transparent);padding:0 7px;border-radius:6px;max-width:100%;overflow-wrap:anywhere}

/* Recoveries */
.recovery{padding-left:0}
.recovery:first-child{border-top:0;padding-top:4px}
.flow{display:grid;grid-template-columns:minmax(0,1fr) auto minmax(0,1fr);align-items:center;gap:8px}
.flow .arrow{color:var(--muted)}
.step{display:grid;gap:3px;padding:8px 10px;border-radius:8px;background:color-mix(in oklab,var(--tone) 7%,transparent);min-width:0}
.step span{font-size:11px;font-weight:600;color:var(--tone);text-transform:uppercase;letter-spacing:.05em}
.step.bad{--tone:var(--red)}.step.good{--tone:var(--green)}

/* Deep audit */
.deep-stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px;margin:8px 0 10px}
.deep-stat{padding:10px 12px;border:1px solid var(--line-soft);border-radius:10px;background:var(--surface-2);min-width:0}
.deep-stat span{display:block;font-size:11.5px;color:var(--muted)}
.deep-stat b{display:block;font-size:20px;line-height:1.25;font-weight:600;letter-spacing:-.02em;margin:2px 0}
.deep-sess{display:inline-flex;align-items:center;gap:6px;color:var(--ink)}
.deep-sess .logo{width:14px;height:14px}
.deep-badges{display:flex;flex-wrap:wrap;gap:4px;margin-bottom:3px}

/* Tables */
.scroll{overflow-x:auto;margin-top:6px;border:1px solid var(--line-soft);border-radius:10px;
  background:linear-gradient(to right,var(--surface) 30%,transparent) left/32px 100% no-repeat local,
    linear-gradient(to left,var(--surface) 30%,transparent) right/32px 100% no-repeat local,
    radial-gradient(farthest-side at 0 50%,var(--shade),transparent) left/10px 100% no-repeat scroll,
    radial-gradient(farthest-side at 100% 50%,var(--shade),transparent) right/10px 100% no-repeat scroll,var(--surface)}
table{border-collapse:collapse;text-align:left;font-size:13px;width:100%;min-width:560px}
table,table code{overflow-wrap:break-word}
th,td{padding:9px 12px;vertical-align:top;max-width:420px}
th{font-size:12px;font-weight:500;color:var(--muted);background:var(--surface-2);white-space:nowrap;overflow-wrap:normal;border-bottom:1px solid var(--line-soft)}
td{border-top:1px solid var(--line-soft);color:var(--ink-2)}
tbody tr:first-child td{border-top:0}
td small{margin-bottom:2px}
details.inline summary{display:inline-flex;padding:2px 4px;margin:4px -4px 0;font-size:12px;color:var(--muted)}

footer{display:flex;align-items:center;gap:8px;margin-top:24px;font-size:12px;color:var(--muted)}
footer svg{flex:none}

/* Hover is a precise-pointer affordance only */
@media (hover:hover) and (pointer:fine){
  .ghost:hover,.jump:hover{background:var(--surface-2);border-color:color-mix(in oklab,var(--ink) 18%,var(--line))}
  .jump:hover .arrow{transform:translateX(2px)}
  .seg button:hover,.seg-all:hover{color:var(--ink)}
  .seg-all[aria-pressed=true]:hover{color:var(--bg)}
  .kpi:hover{border-color:color-mix(in oklab,var(--ink) 16%,var(--line))}
  .kpi:hover .arrow{opacity:1;transform:none}
  summary:hover{background:var(--surface-2)}
  tbody tr{transition:background-color 120ms ease}
  tbody tr:hover{background:color-mix(in oklab,var(--surface-2) 60%,transparent)}
}

/* Entrance: immediately legible on first paint (no blank void), with a crisp compositor micro-glide. */
@keyframes rise{from{opacity:.88;transform:translateY(var(--rise,5px))}}
@keyframes grow{from{transform:scaleX(.72)}}
@keyframes fade{from{opacity:.92}}
.enter{animation:rise 240ms var(--ease-out) backwards;animation-delay:var(--d,0ms)}
.hero .enter{--rise:6px}
.verdict{--d:20ms;--rise:5px}
.kpi:nth-child(1){--d:30ms}.kpi:nth-child(2){--d:45ms}.kpi:nth-child(3){--d:60ms}.kpi:nth-child(4){--d:75ms}.kpi:nth-child(5){--d:90ms}
.panel{--rise:4px}.charts .panel:nth-child(1){--d:90ms}.charts .panel:nth-child(2){--d:110ms}.attention{--d:130ms}
.track i{transform-origin:left center;animation:grow 280ms var(--ease-out) 60ms backwards}

@media (prefers-reduced-motion:reduce){
  .enter,.track i{animation:fade 200ms ease backwards}
  [data-section]:not(.overview){transition:opacity 200ms ease}
  @starting-style{[data-section]:not(.overview){transform:none}}
  .ghost:active,.seg button:active,.seg-all:active,.jump:active,.kpi:active{transform:none}
  .seg[data-ready] .seg-glide,.chev,.theme-icon,.kpi-link .arrow,.jump .arrow{transition:none}
}
@media (prefers-reduced-transparency:reduce){.filterbar{background:var(--bg);-webkit-backdrop-filter:none;backdrop-filter:none}}
::view-transition-old(root),::view-transition-new(root){animation-duration:200ms;animation-timing-function:ease}

@media (max-width:1000px){
  .charts{grid-template-columns:minmax(0,1fr)}
  .metrics{grid-template-columns:repeat(6,minmax(0,1fr))}
  .kpi{grid-column:span 2}
  .kpi:nth-child(n+4){grid-column:span 3}
}
@media (max-width:640px){
  .family{grid-template-columns:repeat(3,minmax(0,1fr));gap:8px 12px}
  .family-name{grid-column:1/-1}
  .family.labels{display:none}
  .m-label{display:block;font-size:11.5px;color:var(--muted);margin-bottom:2px}
  .metric .meter{gap:6px}
  .metric .meter b{min-width:0}
}
@media (max-width:560px){
  .deep-stats{grid-template-columns:repeat(2,minmax(0,1fr))}
  .metrics{grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
  .kpi,.kpi:nth-child(n+4){grid-column:span 1}
  .kpi:nth-child(5){grid-column:1/-1}
  .kpi-link{padding:12px 13px}
  .kpi strong{font-size:24px}
  .panel,[data-section]:not(.overview){padding:14px 14px 12px}
  .hero{padding-top:12px}
  .harness{grid-template-columns:16px 84px minmax(0,1fr);gap:8px}
  .todo{grid-template-columns:auto minmax(0,1fr)}
  .todo .jump{grid-column:2;justify-self:start}
  .item{padding-left:0}
  .group-note{margin-left:0}
  .flow{grid-template-columns:minmax(0,1fr)}
  .flow .arrow{transform:rotate(90deg);justify-self:center}
  summary .action{margin-left:20px;flex-basis:100%}
  .skill .item-head .action{margin-left:0}
  .theme-text{display:none}
}
@media print{
  .filterbar,.ghost,.jump,.kpi-link .arrow,details.more{display:none}
  [data-section][hidden]{display:block!important}
  .overview[hidden]{display:grid!important}
  tr.over{display:table-row!important}
  .over:not(tr){display:grid!important}
  .enter,.track i{animation:none!important;opacity:1!important;transform:none!important}
  main{width:100%}
  .kpi,.panel,[data-section]{box-shadow:none}
  .kpi,tr,.item,.todo{break-inside:avoid}
  .scroll{overflow:visible}
  table{min-width:0}
}
`;

const controls = `
const root = document.documentElement;
const theme = document.getElementById("theme");
const themeLabel = document.getElementById("theme-label");
const system = matchMedia("(prefers-color-scheme: dark)");
function isDark() {
  return root.dataset.theme ? root.dataset.theme === "dark" : system.matches;
}
function syncTheme() {
  themeLabel.textContent = isDark() ? "Light mode" : "Dark mode";
}
function flipTheme() {
  root.dataset.theme = isDark() ? "light" : "dark";
  syncTheme();
}
theme.addEventListener("click", () => {
  if (typeof document.startViewTransition === "function") document.startViewTransition(flipTheme);
  else flipTheme();
});
system.addEventListener("change", syncTheme);
syncTheme();
const filters = document.querySelectorAll("[data-filter]");
const seg = (filters.length > 0 && filters[0].parentElement) || null;
const glide = seg ? seg.querySelector(".seg-glide") : null;
let current = null;
function tabFor(id) {
  for (const choice of seg.querySelectorAll("button[data-filter]")) if (choice.dataset.filter === id) return choice;
  return null;
}
function place(button) {
  const right = glide.offsetWidth - button.offsetLeft - button.offsetWidth;
  const bottom = glide.offsetHeight - button.offsetTop - button.offsetHeight;
  glide.style.clipPath = "inset(" + button.offsetTop + "px " + right + "px " + bottom + "px " + button.offsetLeft + "px round 8px)";
}
if (seg && glide) {
  current = seg.querySelector("button[aria-pressed=true]") || tabFor("overview");
  if (current) place(current);
  glide.getBoundingClientRect();
  seg.dataset.ready = "true";
  if (typeof ResizeObserver === "function") {
    const observer = new ResizeObserver(() => { if (current) place(current); });
    observer.observe(seg);
  }
}
function show(id) {
  for (const choice of filters) choice.setAttribute("aria-pressed", String(choice.dataset.filter === id));
  for (const section of document.querySelectorAll("[data-section]")) {
    section.hidden = id !== "all" && section.dataset.section !== id;
  }
  if (!seg || !glide) return;
  const button = tabFor(id);
  if (button) {
    current = button;
    place(button);
    button.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
  if (id === "all") seg.dataset.all = "true";
  else delete seg.dataset.all;
  const bar = seg.closest(".filterbar");
  const list = document.getElementById("sections");
  if (bar && list && bar.getBoundingClientRect().top <= 1) list.scrollIntoView({ block: "start" });
}
for (const button of filters) {
  button.addEventListener("click", () => show(button.dataset.filter));
}
for (const link of document.querySelectorAll("[data-jump]")) {
  link.addEventListener("click", (event) => {
    event.preventDefault();
    show(link.dataset.jump);
  });
}
`;

const scriptHash = createHash("sha256").update(controls).digest("base64");

function displayTime(value: string): string {
  return value.replace("T", " ").replace(/:\d\d(?:\.\d+)?Z$/, " UTC");
}

export function renderVisualReportHtml(data: VisualReportInput): string {
  const project = data.scope === "all" ? "all repositories" : data.project;
  const { doctor, proof, traces, interventions } = data;
  const disabled = empty("Trace collection disabled.");
  const sections = [
    { id: "doctor", label: "Doctor", title: "Doctor Checks & Prose-to-Lint Audit", lede: "Failures first. Passing checks are collapsed.", body: checks(doctor) },
    { id: "proof", label: "Proofs", title: "Executable Enforcement Proofs", lede: "<code>reins prove</code> · A rule must reject the violating fixture and accept the compliant one.", body: proofs(proof) },
    { id: "skills", label: "Skills", title: "Why Skills Weren't Used", lede: "Every installed skill that never fired, classified by cause, with the recommended action.", body: traces ? skills(traces) : disabled },
    { id: "fixes", label: "Fixes", title: "Recurring Fixes & Retry Loops", lede: "Recoveries that held up across sessions, and loops that kept failing.", body: traces ? fixes(traces) : disabled },
    { id: "review", label: "Review", title: "Session Review", lede: "Raven-1 deep audits, disputed completion claims, corrections, doc drift and read hotspots.", body: traces ? review(traces) : disabled },
    { id: "ledger", label: "Interventions", title: "Active Interventions Ledger", lede: "Violation rates before and after each intervention. Deltas are in percentage points.", body: ledger(interventions, data.interventionsError) },
  ];
  const tabs = [{ id: "overview", label: "Overview" }, ...sections].map(({ id, label }) => {
    const count = tabCount(id, data);
    return { id, inner: escapeHtml(label) + (count ? `<span class="count">${escapeHtml(num(count))}</span>` : "") };
  });
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${escapeAttr(scriptHash)}'; base-uri 'none'; form-action 'none'">
<title>${escapeHtml(project)} · Reins harness health</title>
<style>${styles}</style></head><body><main>
<header class="topbar"><div class="brand"><svg width="28" height="28" viewBox="0 0 32 32" aria-hidden="true">
<path d="M10 23V9h8.5a4.75 4.75 0 0 1 0 9.5H15l7 4.5M10 13.75h8" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
Reins <small>v0.7.4</small></div><button id="theme" class="ghost" type="button"><svg class="theme-icon" width="15" height="15" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M8 1.75a6.25 6.25 0 0 1 0 12.5z" fill="currentColor"/></svg><span id="theme-label" class="theme-text">Theme</span></button></header>
<div class="hero"><div class="enter"><div class="eyebrow">Harness health ${badge(data.scope, "gray")}</div><h1>${escapeHtml(project)}</h1></div>
<p class="generated enter">Generated <time datetime="${escapeAttr(data.generatedAt)}">${escapeHtml(displayTime(data.generatedAt))}</time></p></div>
${verdict(data)}
<nav class="filterbar" aria-label="Report sections"><div class="filterscroll"><div class="seg">
${tabs.map(({ id, inner }) => `<button type="button" data-filter="${escapeAttr(id)}" aria-pressed="${id === "overview" ? "true" : "false"}">${inner}</button>`).join("")}
<div class="seg-glide" aria-hidden="true">${tabs.map(({ inner }) => `<span>${inner}</span>`).join("")}</div></div>
<button type="button" class="seg-all" data-filter="all" aria-pressed="false">Expand all</button></div></nav>
<div id="sections"><section id="sec-overview" class="overview" data-section="overview" aria-label="Overview">${metrics(data)}${charts(traces)}${topProjectsPanel(data)}${attention(data)}</section>
${sections.map(({ id, title, lede, body }) => `<section id="sec-${escapeAttr(id)}" data-section="${escapeAttr(id)}" aria-labelledby="h-${escapeAttr(id)}" hidden>
<div class="sec-head"><div><h2 id="h-${escapeAttr(id)}">${escapeHtml(title)}</h2><p>${lede}</p></div><div class="sec-meta">${sectionMeta(id, data)}</div></div>${body}</section>`).join("")}</div>
<footer><svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true"><rect x="3" y="7" width="10" height="7" rx="1.75" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>Reins · Offline report · Treat this file as private. It can contain excerpts from local sessions.</footer>
</main><script>${controls}</script></body></html>`;
}
