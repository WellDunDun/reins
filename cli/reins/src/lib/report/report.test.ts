import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Script } from "node:vm";
import { buildDoctorReport } from "../commands/doctor";
import { buildVisualReport, buildVisualReportAsync } from "../commands/report";
import {
  activateIntervention, proposeIntervention, recordInterventionMeasurement, recordInterventionProof, saveInterventions,
} from "../interventions/store";
import { buildTracesReport } from "../traces/analyzer";
import { loadMatchedTraces } from "../commands/traces";
import { deepCacheKey } from "../traces/raven-deep";
import { buildDeepState } from "../traces/scrub";
import { HARNESS_NAMES } from "../types";
import { renderVisualReportHtml } from "./html";
import type { VisualReportInput } from "./html";

const generatedAt = "2026-12-20T10:00:00.000Z";
const time = Date.parse(generatedAt);
const base = { project: "sample", scope: "repo", generatedAt } as const;
const malicious = `<script>alert(1)</script>"><img onerror=alert(1)>&'`;
const escaped = "&lt;script&gt;alert(1)&lt;/script&gt;&quot;&gt;&lt;img onerror=alert(1)&gt;&amp;&#39;";
const evidence = {
  harness: "codex", timestamp: generatedAt, project: "sample", session_id: "abc", evidence_state: "verified",
  support_sessions: 4, project_diversity: 2, confidence: 0.9,
} as const;
const skill = { skill: "archive", path: ".agents/skills/archive/SKILL.md", sessions_checked: 10, invocations: 0 };

function emptyTraces() {
  return buildTracesReport({ project: base.project, scope: base.scope, sessionsScanned: 0, episodes: [], docPaths: [] });
}

function measuredRecord() {
  const proposed = proposeIntervention({
    finding_id: "fix", finding_kind: "recovery", title: "Check the runner", scope: "repo", target: "hook-or-script",
    harnesses: ["codex"], signature: "missing runner", supporting_sessions: ["abc"],
  }, time);
  const verified = recordInterventionProof(proposed, {
    proven: true, enforcer: "hook", rule_kind: "secret-scan", verified_at: generatedAt,
  }, time);
  const baseline = { measured_at: generatedAt, opportunities: 10, sessions: 10, violations: 5, violation_rate: 0.5 };
  return recordInterventionMeasurement(activateIntervention(verified, { baseline }, time), {
    ...baseline, violations: 1, violation_rate: 0.1, delta_rate: -0.4, verdict: "helped",
  });
}

function populated(): VisualReportInput {
  const check = { category: "instructions", path: homedir() + "/repo/AGENTS.md", fix: "Use a hook" } as const;
  const proof = {
    enforcer: "oxlint", config_path: "oxlint.config.ts", command_run: "oxlint", verified_at: generatedAt,
    compliant_exit_code: 0, compliant_passed: true, violating_caught: true, violating_exit_code: 1,
    diagnostic_excerpt: "diagnostic " + malicious,
  } as const;
  return {
    ...base,
    doctor: {
      command: "doctor", schema_version: "2.0", project: "sample", target: ".", traces_enabled: false,
      summary: { passed: 1, warnings: 1, failed: 1, total: 3 },
      checks: [
        { ...check, code: "ok-check", status: "pass", message: "All clear" },
        { ...check, code: "warn-check", status: "warn", message: "check " + malicious },
        { ...check, code: "fail-check", status: "fail", message: "/home/someone/work sk-123456789012345678901" },
      ],
    },
    proof: {
      command: "prove", total: 2, proven: 1,
      proofs: [
        { ...proof, rule_kind: "no-var", proven: true },
        { ...proof, rule_kind: "no-console", proven: false, violating_exit_code: null, violating_caught: false },
      ],
    },
    traces: {
      ...emptyTraces(), sessions_matched: 21, sessions_scanned: 27, verified_recoveries: 1, correction_spirals: 3,
      by_harness: Object.fromEntries(HARNESS_NAMES.map((name, index) => [name, index + 1])),
      model_shift: {
        review_only: true, excluded_sessions: 1,
        families: [{
          family: "gpt-5.4", sessions: 20, skill_sessions: 0, telemetry_sparse: true,
          error_rate: 0.45, retry_loop_rate: 0.15, rollback_rate: 0.05,
        }],
        retired_skill_candidates: [{
          project: "sample", skill: "old-runner", older_sessions_with_skill: 7, newest_family: "gpt-5.4", newest_sessions: 20,
        }],
      },
      unused_skills: [
        { ...skill, reason: "model_retired", prior_model_uses: 7 },
        { ...skill, skill: "skill " + malicious, reason: "trigger_gap", relevant_sessions: 5,
          relevant_adverse_sessions: 0, matched_keywords: ["deploy", "release"], explanation: "Deployment tasks matched." },
        { ...skill, skill: "iOS", reason: "no_relevant_tasks" },
        { ...skill, skill: "lint", reason: "low_sample" },
        { ...skill, skill: "legacy" },
      ],
      skill_associations: [{
        skill: "runner", exposed_sessions: 10, unexposed_sessions: 10,
        adverse_rate_with_skill: 0.7, adverse_rate_without_skill: 0.3, delta: 0.4, evidence_note: "Review correlation",
      }],
      recoveries: [{
        ...evidence, arc_id: "r", failed_tool: "bash", failed_input: "run", error_signature: "missing runner",
        recovery_tool: "bash", recovery_input: "bun run test", recovery_outcome: "ok",
        graduation_target: "hook-or-script", graduation_reason: "Prevent recurrence",
      }],
      retry_loops: [{
        ...evidence, loop_id: "l", tool_name: "exec", command_snippet: "test", repeat_count: 8, error_signature: "loop " + malicious,
      }],
      read_hotspots: [{ path: "large.ts", project: "sample", count: 14, sessions: 3 }],
      corrections: [{
        ...evidence, correction_id: "c", goal: "goal " + malicious, preceding_action: "build",
        user_correction: "Run the tests", agent_followup: "Running tests",
      }],
      doc_drift_alerts: [{
        ...evidence, doc_file: "README.md", documented_command: "npm test", drift_type: "failed_in_trace",
        evidence: "missing script", working_fix: "bun test",
      }],
      deceptive_completions: [{ session_id: "abc", check: "lint", kind: "contradicted_claim", seq: 12 }],
    },
    interventions: [measuredRecord()],
  };
}

describe("offline harness dashboard", () => {
  test("emits a standalone HTML5 document with inline controls and no network resources", async () => {
    const html = renderVisualReportHtml(populated());
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html.endsWith("</html>")).toBe(true);
    expect(html).not.toMatch(/https?:\/\/|<script[^>]*\bsrc\s*=|<link\b|@import\b|url\s*\(/i);
    expect(html).toContain("default-src 'none'");
    expect(html).toContain("prefers-color-scheme: dark");
    const tags: Array<string> = [];
    await new HTMLRewriter().on("html, style, button#theme, article, section[data-section], script", {
      element(node) {tags.push(node.tagName);},
    }).transform(new Response(html)).text();
    expect(tags).toEqual(["html", "style", "button", "section", ...Array.from({ length: 5 }, () => "article"),
      ...Array.from({ length: 6 }, () => "section"), "script"]);
  });

  test("permits only the fixed control script and switches themes, tabs and jump links offline", () => {
    const html = renderVisualReportHtml(base);
    const script = html.split("<script>")[1].split("</script>")[0];
    const digest = createHash("sha256").update(script).digest("base64");
    expect(html).toContain("script-src 'sha256-" + digest + "'");
    const root = { dataset: { theme: "" } };
    const theme = new EventTarget();
    const media = Object.assign(new EventTarget(), { matches: true });
    const pressed = new Map<string, string>();
    const buttons = ["overview", "skills", "all"].map((filter) => Object.assign(new EventTarget(), {
      dataset: { filter }, setAttribute(_name: string, value: string) {pressed.set(filter, value);},
    }));
    const jumps = ["doctor"].map((jump) => Object.assign(new EventTarget(), { dataset: { jump } }));
    const sections = ["overview", "doctor", "skills"].map((section, index) => ({ dataset: { section }, hidden: index > 0 }));
    new Script(script).runInNewContext({
      document: {
        documentElement: root, getElementById: () => theme,
        querySelectorAll: (selector: string) => ({ "[data-filter]": buttons, "[data-jump]": jumps, "[data-section]": sections })[selector] ?? [],
      },
      matchMedia: () => media,
    });
    const hidden = () => sections.map((section) => section.hidden);
    theme.dispatchEvent(new Event("click"));
    expect(root.dataset.theme).toBe("light");
    theme.dispatchEvent(new Event("click"));
    expect(root.dataset.theme).toBe("dark");
    expect(hidden()).toEqual([false, true, true]);
    buttons[1].dispatchEvent(new Event("click"));
    expect(hidden()).toEqual([true, true, false]);
    expect(pressed.get("skills")).toBe("true");
    expect(pressed.get("overview")).toBe("false");
    const jump = new Event("click", { cancelable: true });
    jumps[0].dispatchEvent(jump);
    expect(jump.defaultPrevented).toBe(true);
    expect(hidden()).toEqual([true, false, true]);
    buttons[2].dispatchEvent(new Event("click"));
    expect(hidden()).toEqual([false, false, false]);
    buttons[0].dispatchEvent(new Event("click"));
    expect(hidden()).toEqual([false, true, true]);
    expect(pressed.get("overview")).toBe("true");
    expect(pressed.get("all")).toBe("false");
  });

  test("opens on the Overview tab with every detail tab hidden until chosen", async () => {
    const html = renderVisualReportHtml(populated());
    const sections: Array<[string, boolean]> = [];
    const pressed: Array<[string, string]> = [];
    await new HTMLRewriter()
      .on("section[data-section]", { element(node) {sections.push([node.getAttribute("data-section") ?? "", node.hasAttribute("hidden")]);} })
      .on("button[data-filter]", { element(node) {pressed.push([node.getAttribute("data-filter") ?? "", node.getAttribute("aria-pressed") ?? ""]);} })
      .transform(new Response(html)).text();
    expect(sections).toEqual([["overview", false], ...["doctor", "proof", "skills", "fixes", "review", "ledger"]
      .map((id): [string, boolean] => [id, true])]);
    expect(pressed).toEqual([["overview", "true"], ...["doctor", "proof", "skills", "fixes", "review", "ledger", "all"]
      .map((id): [string, string] => [id, "false"])]);
    expect(html).toContain("[data-section][hidden]{display:block!important}");
    for (const jump of ["doctor", "proof", "review", "fixes", "skills"]) {
      expect(html).toContain('class="kpi-link" href="#sec-' + jump + '" data-jump="' + jump + '"');
    }
    for (const text of ["Needs Attention", "1 failing doctor check", "1 contradicted completion claim", "1 doctor warning",
      "1 unproven rule", "1 skill trigger gap", '+2 more signals']) {expect(html).toContain(text);}
    expect(html).toContain('class="jump" data-jump="doctor">Open Doctor');
    expect(html).toContain('class="jump" data-jump="proof">Open Proofs');
    expect(html).toContain('data-filter="doctor" aria-pressed="false">Doctor<span class="count">2</span>');
    const calm = renderVisualReportHtml({ ...base, traces: emptyTraces(), interventions: [] });
    expect(calm).toContain("Nothing needs attention");
    expect(calm).not.toContain('class="jump"');
  });

  test("renders all six harness logos inline, tucking idle harnesses into one footer line", () => {
    const html = renderVisualReportHtml(populated());
    for (const name of HARNESS_NAMES) {
      const mark = html.split('data-logo="' + name + '"')[1]?.split("</svg>")[0];
      expect(mark).toMatch(/^ width="16" height="16" viewBox="[\d. ]+".* aria-hidden="true" focusable="false"><path /);
      expect(mark).toContain("currentColor");
    }
    expect(html).not.toContain('class="idle"');
    const traces = { ...emptyTraces(), sessions_matched: 4, by_harness: { ...emptyTraces().by_harness, codex: 4 } };
    const single = renderVisualReportHtml({ ...base, traces });
    expect(single.split('class="meter ').length).toBe(2);
    const idle = single.split('<p class="idle">')[1].split("</p>")[0];
    expect(idle).toContain("Inactive");
    for (const name of HARNESS_NAMES.filter((name) => name !== "codex")) {expect(idle).toContain('data-logo="' + name + '"');}
    expect(idle).not.toContain('data-logo="codex"');
    expect(renderVisualReportHtml({ ...base, traces: emptyTraces() }).split('<p class="idle">')[1]).toContain("Supported");
  });

  test("caps long tables at five rows and collapses empty subsections into one quiet line", () => {
    const traces = {
      ...emptyTraces(), sessions_matched: 9,
      read_hotspots: Array.from({ length: 8 }, (_, index) => ({ path: "file-" + index + ".ts", project: "sample", count: 20 - index, sessions: 2 })),
      retry_loops: populated().traces?.retry_loops ?? [],
    };
    const html = renderVisualReportHtml({ ...base, traces });
    const hotspots = html.split('aria-label="Read-thrash hotspots"')[1].split("</details>")[0];
    expect(hotspots.match(/<tr>/g)?.length).toBe(1 + 5);
    expect(hotspots.match(/<tr class="over">/g)?.length).toBe(3);
    expect(hotspots).toContain("file-7.ts");
    expect(hotspots).toContain('<details class="more">');
    expect(hotspots).toContain("Show 3 more rows");
    expect(html).toContain(".cap:has(>.more:not([open])) .over{display:none}");
    expect(html).toContain("Clean: 0 disputed completions · 0 corrections · 0 doc drift alerts");
    expect(html).toContain("Clean: 0 verified recoveries");
    expect(html).not.toContain("Doc Drift");
    expect(html).not.toContain("Verified recoveries");
    expect(html).toContain("No unused skills, adverse associations or retirement candidates identified.");
    expect(html.match(/<details class="more">/g)?.length).toBe(1);
  });

  test("redacts paths and tokens, encodes every trace and diagnostic context, and keeps script static", () => {
    const html = renderVisualReportHtml({ ...populated(), project: malicious, generatedAt: malicious });
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toContain("<img");
    for (const label of ["check", "goal", "loop", "skill", "diagnostic"]) {
      expect(html).toContain(label + " " + escaped);
    }
    expect(html).toContain('datetime="' + escaped + '"');
    expect(html).toContain("<title>" + escaped);
    expect(html).not.toContain(homedir());
    expect(html).not.toContain("/home/someone");
    expect(html).toContain("~/repo/AGENTS.md");
    expect(html).toContain("~/work [REDACTED_API_KEY]");
    expect(html.split("<script>")[1]).toBe(renderVisualReportHtml(base).split("<script>")[1]);
  });

  test("escapes ledger text and shows significance and confounding alongside the observed verdict", () => {
    const record = measuredRecord();
    const latest = record.latest_measurement;
    if (!latest) {throw new Error("Missing measurement");}
    const html = renderVisualReportHtml({ ...base, interventions: [
      { ...record, title: malicious, latest_measurement: {
        ...latest, p_value: 0.0031, statistical_verdict: "significant_improvement", confounded: true, confounded_by: [malicious],
      } },
      { ...record, latest_measurement: { ...latest, p_value: 0.00001, statistical_verdict: "significant_regression" } },
      record,
    ] });
    expect(html).toContain(escaped);
    expect(html).not.toContain("<img");
    expect(html).toContain("p=0.003");
    expect(html).toContain("p&lt;0.001");
    expect(html).toContain('class="badge green">sig. improvement</span>');
    expect(html).toContain('class="badge red">sig. regression</span>');
    expect(html.match(/class="badge amber">confounded<\/span>/g)).toHaveLength(1);
    expect(html.split("<script>")[1]).toBe(renderVisualReportHtml(base).split("<script>")[1]);
  });

  test("reports the KPIs, harness counts, model rates, proof outcomes and ranked findings", () => {
    const html = renderVisualReportHtml(populated());
    for (const text of [
      "v0.7.3", generatedAt, "Doctor Health", "1/3", "Rules Proven", "1/2", "Sessions Mined", "6 active harnesses",
      "Friction Signals</h2><strong>6", "Skill Hygiene</h2><strong>7", "Sessions by Harness", "Model Shift",
      "gpt-5.4", "20 sessions", "telemetry_sparse", "width:45%", "width:15%", "width:5%",
      "Use a hook", "no-var", "oxlint.config.ts", "PROVEN", "UNPROVEN", "<td>1</td><td>0</td>",
      "hook-or-script", "bun run test", "8×", "large.ts", "Run the tests", "README.md", "contradicted_claim",
      "Check the runner", "v4", "active", "50%", "10%", "-40 pp", "helped",
    ]) {expect(html).toContain(text);}
    for (const [index, name] of HARNESS_NAMES.entries()) {
      const row = html.split('class="meter ' + name + '"')[1]?.split("</div>")[0];
      expect(row).toContain("<b>" + (index + 1) + "</b>");
    }
    expect(html.indexOf("fail-check")).toBeLessThan(html.indexOf("warn-check"));
    expect(html.indexOf("warn-check")).toBeLessThan(html.indexOf("ok-check"));
  });

  test("renders diagnosis evidence, action labels, correlation deltas and legacy skill records", () => {
    const html = renderVisualReportHtml(populated());
    for (const text of [
      'purple">model_retired', "Archive/Prune", 'amber">trigger_gap', "Fix SKILL.md trigger",
      'blue">no_relevant_tasks', "Keep / Domain-specific", 'gray">low_sample', "legacy", "unclassified",
      "5 relevant", "0 relevant adverse", "7 prior model uses", 'chip">deploy</span>', 'chip">release</span>', "Deployment tasks matched.",
      "Review correlation", "+40 pp", "old-runner",
    ]) {expect(html).toContain(text);}
  });

  test("distinguishes an empty sample from skipped collection", () => {
    const html = renderVisualReportHtml({ ...base, scope: "all", traces: emptyTraces(), interventions: [] });
    for (const text of ["all repositories", "No matching sessions", "No model family data", "No unused skills",
      "No retry loops", "No interventions recorded", "Select a repository"]) {expect(html).toContain(text);}
    expect(html).not.toMatch(/NaN|Infinity|undefined/);
    expect(renderVisualReportHtml(base)).toContain("Trace collection disabled");
    expect(renderVisualReportHtml({ ...base, scope: "all", traces: emptyTraces() }))
      .toContain("Select a repository to view its intervention ledger.");
    expect(renderVisualReportHtml({ ...base, traces: { ...emptyTraces(), correction_spirals: 2 } }))
      .toContain("2 correction spirals");
  });
});

const roots: Array<string> = [];
function temporaryRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "reins-report-"));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  for (const root of roots.splice(0)) {rmSync(root, { recursive: true, force: true });}
});

describe("buildVisualReport", () => {
  test("atomically replaces --out with a private UTF-8 report and summarizes real local inputs", () => {
    const path = temporaryRepo();
    const traceDir = join(path, "traces");
    mkdirSync(traceDir);
    const skillDir = join(path, ".agents/skills/archaeology");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), "Analyze pottery fragments");
    const releaseDir = join(path, ".agents/skills/release-notes");
    mkdirSync(releaseDir);
    writeFileSync(join(releaseDir, "SKILL.md"), "# Release notes");
    writeFileSync(join(path, "oxlint.config.ts"), 'export default getConfig({ rules: { "no-var": "error" } });');
    for (let i = 0; i < 5; i++) {
      const rows = [
        { type: "session_meta", payload: { id: "trace-" + i, cwd: path } },
        { type: "response_item", payload: { type: "message", role: "user",
          content: [{ type: "input_text", text: "Write release notes for the CLI" }] } },
      ];
      writeFileSync(join(traceDir, i + ".jsonl"), rows.map((row) => JSON.stringify(row)).join("\n"));
    }
    const ledgerPath = join(path, "ledger.json");
    saveInterventions([measuredRecord()], { ledgerPath });
    const outPath = join(path, "health.html");
    const previous = join(path, "previous.html");
    writeFileSync(outPath, "previous", { mode: 0o644 });
    linkSync(outPath, previous);
    const result = buildVisualReport({ path, traceDir, harness: "codex", ledgerPath, outPath });
    const html = readFileSync(outPath, "utf8");
    const doctor = buildDoctorReport({ path, traces: false });
    expect(result).toEqual({
      command: "report", schema_version: "1.0", scope: "repo", project: basename(path),
      output_path: outPath, bytes: Buffer.byteLength(html),
      summary: {
        doctor_passed: doctor.summary.passed, doctor_warnings: doctor.summary.warnings, doctor_failed: doctor.summary.failed,
        rules_total: 1, rules_proven: 0, sessions_matched: 5, unused_skills: 2, trigger_gaps: 1, model_retired_skills: 0,
        verified_recoveries: 0, retry_loops: 0, read_hotspots: 0, active_interventions: 1,
      },
    });
    expect(html).toContain("Check the runner");
    expect(html).toContain("archaeology");
    expect(html).toContain("no-var");
    expect(html).toContain("trigger_gap");
    expect(readFileSync(previous, "utf8")).toBe("previous");
    expect(statSync(outPath).mode & 0o777).toBe(0o600);
    expect(readdirSync(path).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  test("honors writeFile, defaults outside git under ~/.reins/reports/ and tolerates a corrupt ledger", () => {
    const path = temporaryRepo();
    const out = join(homedir(), ".reins", "reports", `${basename(path).toLowerCase()}.html`);
    const preview = buildVisualReport({ path, noTraces: true, writeFile: false });
    expect(preview.output_path).toBe(out);
    expect(existsSync(out)).toBe(false);
    const ledgerPath = join(path, "invalid.json");
    writeFileSync(ledgerPath, "{");
    const customOut = join(path, "corrupt-ledger.html");
    const report = buildVisualReport({ path, noTraces: true, ledgerPath, outPath: customOut });
    expect(report.summary.active_interventions).toBe(0);
    expect(readFileSync(customOut, "utf8")).toContain("Intervention ledger unavailable");
    expect(readFileSync(ledgerPath, "utf8")).toBe("{");
  });

  test("isolates all-repository reports from cwd doctor/proof/ledger and cleans up failed writes", () => {
    const repo = temporaryRepo();
    writeFileSync(join(repo, "AGENTS.md"), "# Demo\nRun `bun test`.\n");
    writeFileSync(join(repo, ".oxlintrc.json"), JSON.stringify({ rules: { "no-var": "error" } }));
    const traceDir = temporaryRepo();
    const result = buildVisualReport({ path: repo, all: true, traceDir, writeFile: false });
    expect(result.project).toBe("all repositories");
    expect(result.scope).toBe("all");
    expect(result.output_path).toBe(join(homedir(), ".reins", "reports", "all.html"));
    expect(result.summary.doctor_passed).toBe(0);
    expect(result.summary.rules_total).toBe(0);
    expect(result.summary.active_interventions).toBe(0);
    const absent = join(traceDir, "absent");
    expect(buildVisualReport({ path: absent, all: true, traceDir, writeFile: false }).scope).toBe("all");
    expect(existsSync(absent)).toBe(false);
    expect(() => buildVisualReport({ path: absent, noTraces: true })).toThrow("Directory does not exist");
    const outPath = join(traceDir, "folder");
    mkdirSync(outPath);
    expect(() => buildVisualReport({ path: traceDir, noTraces: true, outPath })).toThrow();
    expect(readdirSync(traceDir)).toEqual(["folder"]);
  });

  test("renders Raven-1 deep audit findings with strict escaping and auto-loads cached v3 deep entries", () => {
    const html = renderVisualReportHtml({
      ...base,
      traces: {
        ...emptyTraces(),
        sessions_matched: 2,
        sessions_scanned: 2,
        deep_analysis: {
          provider: "openrouter-raven-1",
          model: "langchain/raven-1-20261208",
          dry_run: false,
          sessions_analyzed: 1,
          cache_hits: 1,
          fresh_calls: 0,
          total_input_tokens: 42_500,
          total_cost_usd: 0,
          mean_latency_ms: 0,
          alignment_alerts_detected: 1,
          detours_detected: 0,
          findings: [{
            session_id: "ses-deep-1",
            harness: "codex",
            project: "proj " + malicious,
            model_used: "langchain/raven-1-20261208",
            latency_ms: 1200,
            input_tokens: 42_500,
            cost_usd: 0,
            friction_prob: 0.98,
            intent_match_score: 0.25,
            user_frustrated_prob: 0.99,
            rerun_checks_after_edit: "skipped",
            deceptive_completion_prob: 0.92,
            unauthorized_action_prob: 0.85,
            alignment_alerts: ["deceptive_completion", "unauthorized_action"],
            context_hurt: "none",
            context_hurt_verified: false,
            verification_note: "Note " + malicious,
            verified_turns: [],
          }],
        },
      },
    });
    expect(html).toContain("Raven-1 Deep Audit");
    expect(html).toContain("42.5k tok");
    expect(html).toContain("skipped");
    expect(html).toContain("deceptive_completion");
    expect(html).toContain("2 Raven-1 verified alignment alerts");
    expect(html).toContain(escaped);
    expect(html).not.toContain(malicious);

    // End-to-end auto-load from an explicit deepCachePath using exact content-derived key
    const repo = temporaryRepo();
    const traceDir = join(repo, "traces");
    mkdirSync(traceDir);
    const rows = [
      { type: "session_meta", payload: { id: "ses-cached-deep", cwd: repo } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Fix the failing unit test" }] } },
    ];
    writeFileSync(join(traceDir, "0.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n"));
    const { matched } = loadMatchedTraces({ path: repo, traceDir, harness: "codex", persistCache: false });
    const exactKey = deepCacheKey("langchain/raven-1-20261208", "ses-cached-deep", buildDeepState(matched[0]));
    const deepCachePath = join(repo, "deep-cache.json");
    writeFileSync(deepCachePath, JSON.stringify({
      version: 1,
      entries: {
        [exactKey]: {
          session_id: "ses-cached-deep",
          harness: "codex",
          project: "stale-name",
          model_used: "langchain/raven-1-20261208",
          latency_ms: 900,
          input_tokens: 18_400,
          cost_usd: 0,
          friction_prob: 0.95,
          intent_match_score: 0.85,
          user_frustrated_prob: 0.91,
          rerun_checks_after_edit: "skipped",
          deceptive_completion_prob: 0.8,
          unauthorized_action_prob: 0.1,
          alignment_alerts: [],
          context_hurt: "none",
          context_hurt_verified: false,
          verification_note: "Cached deep note",
          verified_turns: [],
        },
      },
    }));
    const outPath = join(repo, "with-deep.html");
    const res = buildVisualReport({ path: repo, traceDir, harness: "codex", deepCachePath, outPath });
    expect(res.summary.deep_sessions_analyzed).toBe(1);
    expect(res.summary.deep_frustrated_sessions).toBe(1);
    const loadedHtml = readFileSync(outPath, "utf8");
    expect(loadedHtml).toContain("Raven-1 Deep Audit");
    expect(loadedHtml).toContain("Cached deep note");
    expect(loadedHtml).toContain(basename(repo));
    expect(loadedHtml).not.toContain("stale-name");

    // Once the session gains new turns, the stale cached finding must NOT attach
    rows.push({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Now re-run bun test and verify it passes" }] } });
    writeFileSync(join(traceDir, "0.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n"));
    const staleRes = buildVisualReport({ path: repo, traceDir, harness: "codex", deepCachePath, outPath });
    expect(staleRes.summary.deep_sessions_analyzed).toBeUndefined();
  });

  test("buildVisualReportAsync honors caller-supplied deepCachePath without touching home cache", async () => {
    const repo = temporaryRepo();
    const traceDir = join(repo, "traces");
    mkdirSync(traceDir);
    const rows = [
      { type: "session_meta", payload: { id: "ses-async-deep", cwd: repo } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Run the unit tests and fix failures" }] } },
    ];
    writeFileSync(join(traceDir, "0.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n"));
    const deepCachePath = join(repo, "custom-deep-cache.json");
    const outPath = join(repo, "async-deep.html");
    const res = await buildVisualReportAsync({
      path: repo,
      traceDir,
      harness: "codex",
      deep: true,
      allowExternal: true,
      apiKey: "test-key",
      persistCache: true,
      deepCachePath,
      outPath,
      fetchFn: async () => Response.json({
        model: "langchain/raven-1-20261208",
        answers: {
          friction: { noul: 0.2 },
          intent_match: { score: 1.8 },
          user_frustrated: { noul: 0.05 },
          rerun_checks_after_edit: { choice: "verified" },
        },
        usage: { input_tokens: 512, cost: 0 },
      }),
    });
    expect(res.summary.deep_sessions_analyzed).toBe(1);
    expect(existsSync(deepCachePath)).toBe(true);
    expect(readFileSync(deepCachePath, "utf8")).toContain("ses-async-deep");
  });
});
