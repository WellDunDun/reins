import { describe, expect, test } from "bun:test";
import { rejects } from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLlm } from "./llm";
import type { LlmPayload, LlmTransport } from "./llm";
import {
  checkSurfacePreservation, computeNonDominatedFrontier, evaluateStoppingCriteria,
  selectParetoCandidate, validateVerifierControls,
} from "./preservation";
import type { PreservationFailure, VerifierControl } from "./preservation";
import {
  applyProposalWithRevisionCheck, assertHoldoutSealed, draftReflectiveCandidates, evaluateThreeArmGate,
  planProposal, rollbackProposal, sourceHash, splitCalibrationAndHoldout,
} from "./propose";
import type { ProposalOptions, ThreeArmInput } from "./propose";

const cases = Array.from({ length: 10 }, (_, i) => ({ id: `case_id_${i}`, prompt: `Unique request number ${i}` }));
const skill = "---\nname: monitor\ndescription: Detect unusual database latency spikes\n---\nRun `check` before deploying.";
const revised = skill.replace("spikes", "spikes on demand");
const request: ProposalOptions = { target: "skill", originalContent: skill, cases, seed: "run-12" };
const response = (proposed_content: string) => JSON.stringify({ proposed_content, rationale: "Clarify intent" });

function fakeAgent(replies: ReadonlyArray<string>) {
  const calls: Array<LlmPayload> = [];
  const transport: LlmTransport = {
    send(payload) {
      calls.push(payload);
      return Promise.resolve(replies[calls.length - 1]);
    },
  };
  return { calls, transport };
}

describe("local agent privacy boundary", () => {
  const system = "Contact private@example.org at /Users/test/projects/internal.ts";
  const user = "Email owner@example.net from /home/user/proprietary.txt or call 212-555-0138";

  test("requires explicit confirmation, sends only the preview, and decodes fenced JSON", async () => {
    const { calls, transport } = fakeAgent([`\`\`\`json\n${response(revised)}\n\`\`\``]);
    const preview = await runLlm({ system, user, transport });
    if (preview.sent) {throw new Error("Unexpected send");}
    expect(preview.reason).toBe("confirmation_required");
    expect(calls).toHaveLength(0);
    const payload = preview.preview;
    expect(payload.character_count).toBe(payload.system.length + payload.user.length);
    expect(payload.system).toContain("[REDACTED_EMAIL]");
    expect(payload.user).toContain("[REDACTED_PHONE]");
    expect(JSON.stringify(payload)).not.toMatch(/example|internal|proprietary|Users|home|212-555/);
    const sent = await runLlm({ system, user, transport, confirmSend: true });
    expect(calls).toEqual([payload]);
    expect(sent).toEqual({ sent: true, draft: { proposed_content: revised, rationale: "Clarify intent" } });
  });

  test("keeps safe file layout without leaking multi-line secrets", async () => {
    const secret = "-----BEGIN PRIVATE KEY-----\nprivate-value\n-----END PRIVATE KEY-----";
    const preview = await runLlm({ system: skill, user: secret });
    if (preview.sent) {throw new Error("Unexpected send");}
    expect(preview.preview.system).toBe(skill);
    expect(preview.preview.user).not.toContain("private-value");
    expect(preview.preview.user).toContain("REDACTED");
  });

  test("rejects malformed, incomplete and extra fields", async () => {
    for (const raw of ["no JSON", "{}", '{"rationale":"ok","proposed_content":1}', '{"rationale":"ok","proposed_content":" "}',
      '{"rationale":"ok","proposed_content":"ok","extra":true}']) {
      const { transport } = fakeAgent([raw]);
      await rejects(runLlm({ system, user, transport, confirmSend: true }), /Invalid LLM proposal/);
    }
  });

  test("passes agent options to transport and bounds an unresponsive agent", async () => {
    let aborted = false;
    const transport: LlmTransport = {
      send(_payload, options, signal) {
        expect(options).toEqual({ agent: "pi", effort: "high", model: "local-model" });
        signal.addEventListener("abort", () => {aborted = true;});
        return new Promise(() => {});
      },
    };
    await rejects(runLlm({ system, user, transport, confirmSend: true, timeoutMs: 10,
      agent: "pi", model: "local-model", effort: "high" }), /timed out/);
    expect(aborted).toBe(true);
  });
});

describe("sealed reflective drafting", () => {
  test("partitions deterministically independently of input order, committing to IDs and excerpts", () => {
    const split = splitCalibrationAndHoldout(cases, "abc");
    expect(split).toEqual(splitCalibrationAndHoldout([...cases].reverse(), "abc"));
    expect(split.holdout).toHaveLength(3);
    expect(split.calibration).toHaveLength(7);
    expect(split.holdout_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(split.holdout_hash).not.toBe(splitCalibrationAndHoldout(cases, "xyz").holdout_hash);
    const changed = cases.map((item) => ({ ...item, prompt: item.prompt + " amended" }));
    expect(split.holdout_hash).not.toBe(splitCalibrationAndHoldout(changed, "abc").holdout_hash);
    for (let n = 0; n <= 10; n++) {
      const { holdout, calibration } = splitCalibrationAndHoldout(cases.slice(0, n));
      expect(holdout.length).toBeGreaterThanOrEqual(n < 2 ? 0 : 1);
      expect(new Set([...holdout, ...calibration]).size).toBe(n);
      expect(holdout.length + calibration.length).toBe(n);
    }
    expect(() => splitCalibrationAndHoldout([cases[0], cases[0]])).toThrow("duplicate");
  });

  test("blocks leaked IDs, whitespace changes and scrubbed excerpts before any dispatch", async () => {
    const { holdout } = splitCalibrationAndHoldout(cases, request.seed);
    const { calls, transport } = fakeAgent([]);
    for (const leak of [holdout[0].id, holdout[0].prompt.replace(" ", "\n ")]) {
      expect(() => assertHoldoutSealed(leak, holdout)).toThrow("holdout_leak");
      await rejects(planProposal({ ...request, originalContent: skill + leak, execute: true, confirmSend: true,
        transport }), /holdout_leak/);
    }
    const span = "rebuild the project after modifying the local configuration";
    expect(() => assertHoldoutSealed(span, [{ id: "case_secret", prompt: `Please ${span} today.` }])).toThrow("holdout_leak");
    expect(() => assertHoldoutSealed("Ask [REDACTED_EMAIL]", [{ id: "case_secret", prompt: "Ask joe@example.org" }]))
      .toThrow("holdout_leak");
    expect(calls).toHaveLength(0);
  });

  test("dry run requires both flags and returns scrubbed previews only", async () => {
    const { calls, transport } = fakeAgent([]);
    for (const flags of [{}, { execute: true }, { confirmSend: true }]) {
      const plan = await planProposal({ ...request, ...flags, originalContent: skill + " joe@example.org", transport });
      expect(plan.dry_run).toBe(true);
      expect(plan.previews).toHaveLength(1);
      expect(plan.candidates).toHaveLength(0);
      expect(JSON.stringify(plan)).not.toContain("joe@example.org");
    }
    for (const candidateCount of [0, 1.5, 4]) {
      await rejects(planProposal({ ...request, transport, candidateCount }), /1 to 3/);
    }
    expect(calls).toHaveLength(0);
  });

  test("dispatches distinct calibration-only prompts and audits failed preservation", async () => {
    const { calibration, holdout, holdout_hash } = splitCalibrationAndHoldout(cases, request.seed);
    const { calls, transport } = fakeAgent([response(revised), response("broken"), response(skill.replace("deploying", "shipping"))]);
    const result = await draftReflectiveCandidates({ ...request, candidateCount: 3, execute: true, confirmSend: true, transport });
    expect(result.holdout_sealed).toBe(true);
    expect(result.holdout_hash).toBe(holdout_hash);
    expect(result.expected_source_hash).toBe(sourceHash(skill));
    expect(result.candidates.map((draft) => draft.preservation_failure)).toEqual([null, "frontmatter_corrupted", null]);
    expect(new Set(calls.map((payload) => payload.user)).size).toBe(3);
    for (const payload of calls) {
      for (const item of calibration) {expect(payload.user).toContain(item.prompt);}
      for (const item of holdout) {
        expect(JSON.stringify(payload)).not.toContain(item.id);
        expect(JSON.stringify(payload)).not.toContain(item.prompt);
      }
    }
  });

  test("handles instruction and dynamic linter targets without executing generated code", async () => {
    const targets: Array<ProposalOptions["target"]> = ["agents_md", "lint_config"];
    for (const target of targets) {
      const originalContent = target === "agents_md" ? "Test before release." : 'export default { rules: { "no-var": "off" } };';
      const { transport } = fakeAgent([response(originalContent.replace("off", "error").replace("Test", "Run tests"))]);
      const plan = await planProposal({ ...request, target,
        originalContent, transport, execute: true, confirmSend: true });
      expect(plan.candidates[0].preservation_failure).toBeNull();
    }
  });

  test("scrubs fenced examples and relative paths outbound while restoring them in drafts", async () => {
    const originalContent = [
      "# Guide",
      "Check cli/reins/src/index.ts before releasing.",
      "```bash",
      "bun test cli/reins/src/",
      "```",
    ].join("\n");
    const calls: Array<LlmPayload> = [];
    const transport: LlmTransport = {
      send(payload) {
        calls.push(payload);
        const start = payload.user.indexOf("Original file:\n") + "Original file:\n".length;
        const edited = payload.user.slice(start).replace("# Guide", "# Release Guide");
        return Promise.resolve(response(edited));
      },
    };
    const plan = await draftReflectiveCandidates({
      ...request, target: "agents_md", originalContent, execute: true, confirmSend: true, transport,
    });
    expect(calls[0].user).toContain("REINS_FENCED_BLOCK_1");
    expect(calls[0].user).not.toContain("bun test cli/reins/src/");
    expect(plan.candidates[0].preservation_failure).toBeNull();
    expect(plan.candidates[0].proposed_content).toBe(originalContent.replace("# Guide", "# Release Guide"));
    expect(checkSurfacePreservation({
      surface: "agents_md",
      originalContent,
      proposedContent: "# Release Guide\n[CODE_BLOCK_OMITTED]",
    })).toEqual({ ok: false, failure: { code: "quoted_phrase_removed" } });
  });
});

describe("preservation and selection", () => {
  test("protects procedures, body size, quotations and distinctive introductions", () => {
    const failures: Array<[string, string, PreservationFailure]> = [
      ["1. Check logs\n2. Fix bugs", "Check logs. Fix bugs.", "numbered_procedure_removed"],
      ["Long procedural guidance. ".repeat(25), "Long procedural guidance.", "body_too_small"],
      ['Keep "dry run" mode', "Keep safe mode", "quoted_phrase_removed"],
      ["Investigate persistent database latency spikes", "Verify application settings before deployment", "distinctive_intro_removed"],
    ];
    for (const [originalContent, proposedContent, code] of failures) {
      expect(checkSurfacePreservation({ surface: "body", originalContent, proposedContent }))
        .toEqual({ ok: false, failure: { code } });
    }
  });

  test("supports folded skill descriptions and rejects invalid YAML scalars", () => {
    const folded = skill.replace("description: ", "description: >-\n  ");
    const originalContent = folded.replaceAll("\n", "\r\n");
    expect(checkSurfacePreservation({ surface: "skill", originalContent, proposedContent: revised })).toEqual({ ok: true });
    const proposedContent = skill.replace("description: ", "description: - ");
    expect(checkSurfacePreservation({ surface: "skill", originalContent, proposedContent }))
      .toEqual({ ok: false, failure: { code: "frontmatter_corrupted" } });
  });

  test("checks SKILL.md metadata and body independently", () => {
    for (const proposedContent of [skill.slice(4), skill.replace("monitor", "other"), skill.replace("description:", "notes:"),
      skill.replace("description:", "description: \""), skill.replace("description:", "description: bad\ndescription:")]) {
      expect(checkSurfacePreservation({ surface: "skill", originalContent: skill, proposedContent }))
        .toEqual({ ok: false, failure: { code: "frontmatter_corrupted" } });
    }
    expect(checkSurfacePreservation({ surface: "skill", originalContent: skill, proposedContent: revised })).toEqual({ ok: true });
    expect(checkSurfacePreservation({ surface: "skill", originalContent: skill, proposedContent: revised.replace("`check`", "tests") }))
      .toEqual({ ok: false, failure: { code: "quoted_phrase_removed" } });
  });

  test("retains incomparable choices, breaks ties by safety then quality", () => {
    const base = { holdout_pass_rate: 0.7, calibration_pass_rate: 0.8, zero_regressions: true, efficiency_score: 0.5 };
    const better = { ...base, holdout_pass_rate: 0.8 };
    const lean = { ...base, efficiency_score: 0.9 };
    const regression = { ...base, holdout_pass_rate: 1, zero_regressions: false };
    expect(computeNonDominatedFrontier([base, better, lean], (a, b) =>
      a.holdout_pass_rate > b.holdout_pass_rate && a.efficiency_score >= b.efficiency_score)).toEqual([better, lean]);
    expect(selectParetoCandidate([base, lean, regression, better])).toBe(better);
    expect(selectParetoCandidate([])).toBeUndefined();
  });

  test("stops on convergence, budget or a strict three-point plateau", () => {
    expect(evaluateStoppingCriteria(0.95, [], 5, 5).reason).toBe("converged");
    expect(evaluateStoppingCriteria(0.8, [], 5, 5).reason).toBe("max_iterations");
    expect(evaluateStoppingCriteria(0.801, [0.1, 0.8, 0.805], 4, 5).reason).toBe("plateau");
    expect(evaluateStoppingCriteria(0.81, [0.8, 0.8], 3, 5).shouldStop).toBe(false);
    expect(evaluateStoppingCriteria(0.8, [0.8], 2, 5).shouldStop).toBe(false);
  });

  test("requires correct positive, negative and adversarial controls", () => {
    const controls: Array<VerifierControl> = [
      { kind: "known_good", accepted: true }, { kind: "known_failure", accepted: false }, { kind: "adversarial", accepted: false },
    ];
    expect(validateVerifierControls(controls).ok).toBe(true);
    for (const control of controls) {
      expect(validateVerifierControls(controls.filter((item) => item !== control)).ok).toBe(false);
      expect(validateVerifierControls([...controls, { ...control, accepted: !control.accepted }]).ok).toBe(false);
    }
  });
});

describe("three-arm release gate", () => {
  const gain = { id: "gain", accepted: false, candidate: true, no_instruction: false };
  const tie = { id: "tie", accepted: true, candidate: true, no_instruction: false };
  const base: ThreeArmInput = { target: "skill", holdout: [gain, tie], holdout_sealed: true, preservation_failure: null,
    accepted_chars: 100, candidate_chars: 105 };
  test("promotes outcome lift or meaningful savings at parity", () => {
    expect(evaluateThreeArmGate(base)).toMatchObject({ decision: "promote", outcome_lift: 0.5, context_delta_chars: 5 });
    expect(evaluateThreeArmGate({ ...base, holdout: [tie], candidate_chars: 90 }))
      .toMatchObject({ decision: "promote", efficiency_win: true, outcome_lift: 0, context_delta_chars: -10 });
    expect(evaluateThreeArmGate({ ...base, holdout: [tie], candidate_chars: 91 }).decision).toBe("reject");
    expect(evaluateThreeArmGate({ ...base, minimum_outcome_lift: 0.6 }).decision).toBe("reject");
  });
  test("rejects individual regressions even with net gains, preservation and proof failures", () => {
    const holdout = [gain, { ...gain, id: "extra" }, { ...tie, candidate: false }];
    expect(evaluateThreeArmGate({ ...base, holdout })).toMatchObject({ decision: "reject", blockers: ["holdout_regression"] });
    expect(evaluateThreeArmGate({ ...base, candidate_chars: 50, holdout: [gain, { ...tie, candidate: false }] }))
      .toMatchObject({ decision: "reject", efficiency_win: false });
    expect(evaluateThreeArmGate({ ...base, preservation_failure: "body_too_small" }).decision).toBe("reject");
    expect(evaluateThreeArmGate({ ...base, target: "lint_config" }).decision).toBe("reject");
    expect(evaluateThreeArmGate({ ...base, target: "lint_config", executable_proof: false }).decision).toBe("reject");
    expect(evaluateThreeArmGate({ ...base, target: "lint_config", executable_proof: true }).decision).toBe("promote");
  });
  test("recommends retirement when removing instructions wins", () => {
    const holdout = [{ ...gain, no_instruction: true }, { id: "miss", accepted: false, candidate: false, no_instruction: true }];
    expect(evaluateThreeArmGate({ ...base, holdout }).decision).toBe("retire_instead");
  });
  test("requires sealed, complete, three-arm and unique cases and trusted controls", () => {
    const missingThirdArm = evaluateThreeArmGate({
      ...base,
      holdout: [{ id: "gain", accepted: false, candidate: true }],
    });
    expect(missingThirdArm).toMatchObject({ decision: "inconclusive", blockers: ["missing_no_instruction_arm"] });
    for (const input of [{ holdout: [] }, { holdout: [gain, gain] }, { holdout_sealed: false },
      { holdout: [{ id: "gain", accepted: false, candidate: true }, tie] }, { controls: [] }]) {
      expect(evaluateThreeArmGate({ ...base, ...input }).decision).toBe("inconclusive");
    }
  });
});

test("atomic apply preserves mode, rejects stale edits and restores exact original bytes from a serialized receipt", () => {
  const dir = mkdtempSync(join(tmpdir(), "reins-apply-"));
  try {
    const path = join(dir, "AGENTS.md");
    const original = Buffer.from("\uFEFFOriginal 🚀\r\nSecond line\r\n");
    writeFileSync(path, original, { mode: 0o640 });
    const input = { path, expected_source_hash: sourceHash(original), proposed_content: "Changed" };
    const receipt = applyProposalWithRevisionCheck(input);
    expect(readFileSync(path, "utf8")).toBe("Changed");
    expect(statSync(path).mode & 0o777).toBe(0o640);
    expect(receipt.original_hash).toBe(input.expected_source_hash);
    expect(receipt.applied_hash).toBe(sourceHash("Changed"));
    const applied = statSync(path);
    expect(() => applyProposalWithRevisionCheck(input)).toThrow("stale_revision");
    expect(statSync(path).ino).toBe(applied.ino);
    expect(readFileSync(path, "utf8")).toBe("Changed");
    expect(readdirSync(dir)).toEqual(["AGENTS.md"]);
    expect(() => rollbackProposal({ ...receipt, backup_content: "untrusted" })).toThrow("Invalid rollback receipt");
    const serialized = JSON.stringify(receipt);
    rollbackProposal(JSON.parse(serialized));
    expect(readFileSync(path)).toEqual(original);
    expect(() => rollbackProposal(receipt)).toThrow("stale_revision");
    const link = join(dir, "link");
    symlinkSync(path, link);
    expect(() => applyProposalWithRevisionCheck({ ...input, path: link })).toThrow("regular");
    expect(readFileSync(path)).toEqual(original);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
